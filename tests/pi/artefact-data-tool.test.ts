import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
	DefaultResourceLoader,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import { registerArtefactDataTool } from "../../src/pi/artefact-data-tool.ts";
import { PiAuthoringRuntime } from "../../src/pi/authoring-runtime.ts";
import type { PiAuthoringProjector } from "../../src/pi/authoring-runtime.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { errorCause, LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const cancellation = { code: "cancelled", message: "Application data read was cancelled.", retryable: true };
const io = { code: "io", message: "Application data could not be read.", retryable: true };
const probe = () => Promise.resolve({ platform: "linux", filesystem: "tmpfs" });
const cancelledAtomic = (cause: unknown) => new AtomicFileError("cancelled", "record", { cause });
function abortReason(signal: Readonly<AbortSignal>): Error {
	const reason: unknown = signal.reason;
	assert.ok(Error.isError(reason));
	return reason;
}

function failure(error: Readonly<typeof io>) {
	const structuredContent = { schemaVersion: 1, ok: false, error };
	return {
		content: [{ type: "text", text: JSON.stringify(structuredContent, undefined, 2) }],
		structuredContent,
		details: {},
		isError: true,
	};
}

async function fixture(
	use: (
		fixture: Readonly<{
			readonly read: (caller?: Readonly<AbortSignal>) => ReturnType<ToolDefinition["execute"]>;
			readonly abortRun: (reason: unknown) => void;
			readonly project: (project: PiAuthoringProjector["project"]) => void;
			readonly revoke: () => Promise<void>;
		}>,
	) => Promise<void>,
	wrapLocks?: (locks: Readonly<KernelLockProvider>) => KernelLockProvider,
): Promise<void> {
	const path = await mkdtemp(join(tmpdir(), "artefacts-data-tool-"));
	try {
		const locks = new KernelLocks(probe, { tryLock: () => true });
		const root = await StoreRoot.open(join(path, "store"), { probe, locks: wrapLocks?.(locks) ?? locks });
		const sessionManager = SessionManager.inMemory(path);
		const run = new AbortController();
		let idle = true;
		let readProjection: PiAuthoringProjector["project"] | undefined = undefined;
		const runtime = new PiAuthoringRuntime(
			{
				appendEntry: (type, data) => {
					sessionManager.appendCustomEntry(type, data);
				},
				on: () => () => {},
			},
			{
				sessionManager,
				get signal() {
					return idle ? undefined : run.signal;
				},
				isIdle: () => idle,
			},
			Promise.resolve(root),
			"workspace",
			{},
			undefined,
			{
				createProjector: (store) => {
					const publications = new Publications(store, {
						eligible: () => false,
						validate: (): undefined => {},
						consume: () => {},
					});
					const projector = new PiActiveBranchBindingProjection(store, new BindingOperationReads(store, publications));
					return {
						project: (branch, scope, selection) =>
							(selection === undefined ? undefined : readProjection)?.(branch, scope, selection) ??
							projector.project(branch, scope, selection),
					};
				},
			},
		);
		try {
			await runtime.rebuild();
			const client = runtime.connect("artefact-tool");
			const { binding: draft } = await client.create(
				{ format: "html", title: "Tracker", description: "Local state", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			const { binding, version } = await client.publish(
				{
					bindingId: draft.id,
					expectedBindingGeneration: draft.generation,
					versionDescription: "First",
					appData: true,
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Tracker</h1>" } }],
					},
				},
				{ operationId: newOperationId() },
			);
			const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref };
			assert.ok(
				await runtime.grantAgentAppData({ sessionManager, signal: undefined, isIdle: () => true }, selection, {
					cancellation: new AbortController().signal,
					isCurrentUi: () => true,
					confirm: async (request) => {
						await request.admitForm(() => {}, request.signal);
						return "approved";
					},
				}),
			);
			const models = await ModelRuntime.create({
				authPath: join(path, "auth.json"),
				modelsPath: join(path, "models.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const resources = new DefaultResourceLoader({
				cwd: path,
				agentDir: path,
				settingsManager: SettingsManager.inMemory(),
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					(pi) => {
						registerArtefactDataTool(pi, () => runtime);
					},
				],
			});
			await resources.reload();
			const extensions = resources.getExtensions();
			const extension = { ...extensions.runtime, getThinkingLevel: () => "off" as const };
			const runner = new ExtensionRunner(
				extensions.extensions,
				extension,
				path,
				sessionManager,
				new ModelRegistry(models),
			);
			idle = false;
			const ctx = { ...runner.createToolContext("read", run.signal), signal: run.signal, isIdle: () => false };
			const tool = runner.getToolDefinition("artefact_data");
			assert.ok(tool);
			await use({
				read: (caller) => tool.execute("read", { action: "get", selection, key: "tracker" }, caller, undefined, ctx),
				abortRun: (reason) => {
					run.abort(reason);
				},
				project: (value) => {
					readProjection = value;
				},
				revoke: () => runtime.rebuild(true),
			});
		} finally {
			await runtime.close();
		}
	} finally {
		await rm(path, { recursive: true, force: true });
	}
}

function controlledProjection(thrown: (signal: Readonly<AbortSignal>) => Error, sibling: Readonly<Error> | undefined) {
	const entering = Promise.withResolvers<Readonly<AbortSignal>>();
	const drain = Promise.withResolvers<void>();
	const rejected = Promise.withResolvers<void>();
	const timeline: string[] = [];
	const project: PiAuthoringProjector["project"] = async (_branch, scope, selection) => {
		assert.ok(selection);
		void scope.track(async () => {
			await drain.promise;
			timeline.push("drained");
			if (sibling !== undefined) {
				throw errorCause(sibling);
			}
		});
		const aborted = Promise.withResolvers<void>();
		selection.signal.addEventListener(
			"abort",
			() => {
				aborted.resolve();
			},
			{ once: true },
		);
		entering.resolve(selection.signal);
		await aborted.promise;
		rejected.resolve();
		throw thrown(selection.signal);
	};
	return { entering, project, timeline, drain, rejected };
}

function pauseProjectionRelease(releaseFailure: Readonly<Error> | undefined) {
	const read = new AsyncLocalStorage<boolean>();
	const closing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const timeline: string[] = [];
	let paused = false;
	const wrapLocks = (locks: Readonly<KernelLockProvider>): KernelLockProvider => ({
		probe: (path) => locks.probe(path),
		acquire: async (path, options) => {
			const lock = await locks.acquire(path, options);
			if (paused || read.getStore() !== true || basename(path) !== "operations.lock") {
				return lock;
			}
			paused = true;
			return {
				...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity.bind(lock) }),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					closing.resolve();
					await release.promise;
					await lock.close();
					timeline.push("operations lock closed");
					if (releaseFailure !== undefined) {
						throw errorCause(releaseFailure);
					}
				},
			};
		},
	});
	return {
		closing: closing.promise,
		release: release.resolve,
		timeline,
		wrapLocks,
		invoke: <Value>(use: () => Value) => read.run(true, use),
	};
}

describe("artefact_data cancellation", () => {
	const reason = new Error("Stop the admitted read");
	const unrelated = new Error("Stop the admitted read");
	const native = new StorageIoError("record", reason);
	const rawReason = "Stop after the operation read";

	it.each([
		{ name: "without a release failure", releaseFailure: undefined, expected: cancellation },
		{
			name: "with a release failure",
			releaseFailure: new Error("Operations lock release failed", { cause: rawReason }),
			expected: io,
		},
	])("classifies a non-Error abort after a production projection read $name", async ({ releaseFailure, expected }) => {
		const projection = pauseProjectionRelease(releaseFailure);
		await fixture(async ({ read }) => {
			const caller = new AbortController();
			const result = Promise.resolve(projection.invoke(() => read(caller.signal))).then((value) => {
				projection.timeline.push("tool result");
				return value;
			});
			try {
				await Promise.race([
					projection.closing,
					result.then(() => assert.fail("Projection did not read an operation")),
				]);
				caller.abort(rawReason);
				expect(projection.timeline).toStrictEqual([]);
			} finally {
				projection.release();
				await result;
			}
			expect({ result: await result, timeline: projection.timeline }).toStrictEqual({
				result: failure(expected),
				timeline: ["operations lock closed", "tool result"],
			});
		}, projection.wrapLocks);
	});

	it.each<{
		readonly name: string;
		readonly source: "caller" | "run" | "branch";
		readonly thrown: (signal: Readonly<AbortSignal>) => Error;
		readonly sibling?: Error;
		readonly reason?: unknown;
		readonly expected: Readonly<typeof io>;
	}>([
		{ name: "caller reason", source: "caller", thrown: () => reason, expected: cancellation },
		{ name: "run atomic cancellation", source: "run", thrown: () => cancelledAtomic(reason), expected: cancellation },
		{
			name: "branch admission cancellation",
			source: "branch",
			thrown: abortReason,
			expected: cancellation,
		},
		{
			name: "matching lock cancellation",
			source: "run",
			thrown: (signal: Readonly<AbortSignal>) => new LockCancelledError("record", signal),
			expected: cancellation,
		},
		{
			name: "atomic cancellation with a non-Error reason",
			source: "caller",
			reason: "caller cancelled",
			thrown: (signal) => cancelledAtomic(signal.reason),
			expected: cancellation,
		},
		{
			name: "lock cancellation with a non-Error reason",
			source: "run",
			reason: "run cancelled",
			thrown: (signal) => new LockCancelledError("record", signal),
			expected: cancellation,
		},
		{ name: "wrong raw reason", source: "caller", thrown: () => unrelated, expected: io },
		{ name: "wrong atomic cause", source: "run", thrown: () => cancelledAtomic(unrelated), expected: io },
		{
			name: "atomic I/O failure with the same cause",
			source: "run",
			thrown: () => new AtomicFileError("io", "record", { cause: reason }),
			expected: io,
		},
		{
			name: "wrong lock reason",
			source: "run",
			thrown: () => new LockCancelledError("record", AbortSignal.abort(unrelated)),
			expected: io,
		},
		{ name: "independent native error with the same cause", source: "caller", thrown: () => native, expected: io },
		{
			name: "atomic cancellation with a release failure",
			source: "run",
			thrown: () =>
				new AtomicFileError("cancelled", "record", {
					cause: new AggregateError([reason, native], "Read and release failed", { cause: reason }),
				}),
			expected: io,
		},
		{
			name: "independent tracked sibling after cancellation",
			source: "run",
			thrown: abortReason,
			sibling: native,
			expected: io,
		},
		{
			name: "tracked sibling cancelled by the same run",
			source: "run",
			thrown: abortReason,
			sibling: cancelledAtomic(reason),
			expected: cancellation,
		},
	])(
		"classifies $name only after the owned projection drains",
		async ({ source, thrown, sibling, expected, reason: abortWith = reason }) => {
			await fixture(async ({ read, abortRun, project, revoke }) => {
				const caller = new AbortController();
				const waiting = controlledProjection(thrown, sibling);
				project(waiting.project);
				const abort = {
					caller: () => {
						caller.abort(abortWith);
						return Promise.resolve();
					},
					run: () => {
						abortRun(abortWith);
						return Promise.resolve();
					},
					branch: revoke,
				};
				const result = Promise.resolve(read(caller.signal)).then((value) => {
					waiting.timeline.push("tool result");
					return value;
				});
				let revoked = Promise.resolve();
				try {
					const admitted = await Promise.race([
						waiting.entering.promise,
						result.then(() => assert.fail("Read did not reach projection")),
					]);
					revoked = abort[source]();
					await waiting.rejected.promise;
					expect({ aborted: admitted.aborted, timeline: waiting.timeline }).toStrictEqual({
						aborted: true,
						timeline: [],
					});
				} finally {
					caller.abort(abortWith);
					waiting.drain.resolve();
					await Promise.all([result, revoked]);
				}
				expect({ result: await result, timeline: waiting.timeline }).toStrictEqual({
					result: failure(expected),
					timeline: ["drained", "tool result"],
				});
			});
		},
	);
});
