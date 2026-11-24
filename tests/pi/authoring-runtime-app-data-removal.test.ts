import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { OperationId } from "../../src/api/types.ts";
import { AppDataConflictError, parseAppDataMutation } from "../../src/domain/app-data.ts";
import type { AppDataRemovalReceipt } from "../../src/domain/app-data.ts";
import { AppDataRemovalCancelledError, registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import type {
	AppDataRemovalDecision,
	AppDataRemovalPresentation,
	AppDataRemovalRequest,
} from "../../src/pi/authoring-runtime.ts";
import { presentRemovalApproval } from "../../src/server/removal-approval.ts";
import type { RemovalApprovalListener } from "../../src/server/removal-approval.ts";
import { AppDataAuthorityError } from "../../src/service/app-data-service.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import {
	AppDataRemovalBusyError,
	AppDataRemovalUncertainError,
	AppDataStore,
} from "../../src/storage/app-data-store.ts";
import type { AppDataStoreOptions } from "../../src/storage/app-data-store.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { CheckedJsonRecordReader } from "../../src/storage/checked-json-record.ts";
import { errorCause, LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLock, KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type RuntimeFixtureOptions = NonNullable<Parameters<typeof authoringRuntimeFixture>[0]>;

const fixtures: Awaited<ReturnType<typeof authoringRuntimeFixture>>[] = [];
const releases: (() => void)[] = [];
const commands: Promise<readonly PromiseSettledResult<void>[]>[] = [];

function barrier() {
	const gate = Promise.withResolvers<void>();
	releases.push(gate.resolve);
	return gate;
}

function pauseOperationsRelease(afterDataRelease?: () => void) {
	const native = new KernelLocks();
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	let afterRelease: false | (() => void) = false;
	let running = false;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return {
				...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity }),
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (!path.endsWith("/operations.lock")) {
							return use(scope);
						}
						running = true;
						try {
							return await use(scope);
						} finally {
							running = false;
						}
					}, signal),
				close: async () => {
					await lock.close();
					if (path.includes("/app-data-")) {
						afterDataRelease?.();
					}
					if (path.endsWith("/operations.lock") && afterRelease !== false) {
						const complete = afterRelease;
						afterRelease = false;
						entered.resolve();
						await release.promise;
						complete();
					}
				},
			};
		},
	};
	return {
		locks,
		isRunning: () => running,
		entered: entered.promise,
		resume: release.resolve,
		arm: (complete: () => void = () => {}) => {
			afterRelease = complete;
		},
	};
}

function pausePreviewDataRelease(failure: Readonly<Error>) {
	const native = new KernelLocks();
	const closing = Promise.withResolvers<string>();
	const release = barrier();
	let armed = false;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (!armed || !path.includes("/app-data-")) {
				return lock;
			}
			armed = false;
			return {
				...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity }),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					closing.resolve(path);
					await release.promise;
					await lock.close();
					throw errorCause(failure);
				},
			};
		},
	};
	return {
		locks,
		closing: closing.promise,
		release: release.resolve,
		arm: () => {
			armed = true;
		},
	};
}

function pauseRemovalLockAcquisition(acquire: (native: () => Promise<KernelLock>) => Promise<KernelLock>) {
	const native = new KernelLocks();
	const entered = Promise.withResolvers<void>();
	const resume = barrier();
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			if (options?.waitMs !== 0) {
				return native.acquire(path, options);
			}
			entered.resolve();
			await resume.promise;
			return acquire(() => native.acquire(path, options));
		},
	};
	return { locks, entered: entered.promise, resume: resume.resolve };
}

function failingRemovalStage() {
	const failure = new Error("Could not write private staged data");
	let renames = 0;
	const store: AppDataStoreOptions = {
		io: {
			...nodeAtomicFileIo,
			open: async (path, flags, mode) => {
				const handle = await nodeAtomicFileIo.open(path, flags, mode);
				return path.endsWith(".stage") ? { ...handle, write: () => Promise.reject(failure) } : handle;
			},
		},
		rename: (temporary, destination) => {
			renames += 1;
			nodeAtomicMetadataIo.rename(temporary, destination);
		},
	};
	return { failure, store, renames: () => renames };
}

function pauseFailingRemovalProjection() {
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	const failure = new StorageIoError("private binding record", new Error("Could not read the record"));
	return {
		entered: entered.promise,
		resume: release.resolve,
		failure,
		register: ((pi, options) => {
			const { composition } = options;
			const createProjector = composition?.createProjector;
			assert.ok(createProjector);
			return registerPiAuthoringLifecycle(pi, {
				...options,
				composition: {
					...composition,
					createProjector: (root) => {
						const projector = createProjector(root);
						return {
							project: async (branch, scope, selection) => {
								if (selection === undefined) {
									return projector.project(branch, scope);
								}
								entered.resolve();
								await release.promise;
								throw failure;
							},
						};
					},
				},
			});
		}) satisfies NonNullable<RuntimeFixtureOptions["register"]>,
	};
}

function uncertainRemovalIo() {
	const renameFailure = new Error("Rename reported failure after installation");
	const proofFailure = new Error("Reading installed bytes failed");
	const dataReleaseFailure = new Error("Data fence failed after unlocking");
	const state: { installedPath?: string; failRelease?: true } = {};
	const store: AppDataStoreOptions = {
		io: {
			...nodeAtomicFileIo,
			open: (path, flags, mode) =>
				path === state.installedPath ? Promise.reject(proofFailure) : nodeAtomicFileIo.open(path, flags, mode),
		},
		rename: (temporary, destination) => {
			nodeAtomicMetadataIo.rename(temporary, destination);
			state.installedPath = destination;
			state.failRelease = true;
			throw renameFailure;
		},
	};
	const fence = pauseOperationsRelease(() => {
		if (state.failRelease === true) {
			delete state.failRelease;
			throw dataReleaseFailure;
		}
	});
	return { store, fence, renameFailure, proofFailure, dataReleaseFailure };
}

function unavailableRemovalAuthorityScan() {
	const entered = Promise.withResolvers<void>();
	const release = barrier();
	const failure = new Error("Could not read private operation records");
	let armed = false;
	return {
		entered: entered.promise,
		resume: release.resolve,
		failure,
		arm: () => {
			armed = true;
		},
		register: ((pi, options) =>
			registerPiAuthoringLifecycle(pi, {
				...options,
				composition: {
					...options.composition,
					appDataInspection: {
						directoryIo: {
							...nodeManagedDirectoryIo,
							opendir: async (path, directoryOptions) => {
								if (armed && path.endsWith("/operations")) {
									armed = false;
									entered.resolve();
									await release.promise;
									throw failure;
								}
								return nodeManagedDirectoryIo.opendir(path, directoryOptions);
							},
						},
					},
				},
			})) satisfies NonNullable<RuntimeFixtureOptions["register"]>,
	};
}

function files(versionDescription: string) {
	return {
		versionDescription,
		source: {
			kind: "files",
			files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Published document</h1>" } }],
		},
	};
}

async function fixture(options: RuntimeFixtureOptions = {}) {
	const operationId = newOperationId();
	const host = await authoringRuntimeFixture({
		...options,
		composition: { appDataRemoval: { newOperationId: () => operationId }, ...options.composition },
	});
	fixtures.push(host);
	host.runtime.session.sessionManager.appendCustomEntry("Removal anchor", {});
	const runtime = host.active();
	const client = runtime.connect("artefact-tool");
	const { binding: draft } = await client.create(
		{ format: "html", title: "Local tracker", description: "Private data", feedback: "pi" },
		{ operationId: newOperationId() },
	);
	const { binding, version } = await client.publish(
		{ bindingId: draft.id, expectedBindingGeneration: draft.generation, ...files("First") },
		{ operationId: newOperationId() },
	);
	const [root] = host.roots;
	assert.ok(root);
	const selection = { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref };
	const { artefactId } = version.ref;
	const store = new AppDataStore(root);
	const path = join(root.paths.appData, `${artefactId}.json`);
	return {
		host,
		runtime,
		client,
		root,
		version,
		selection,
		operationId,
		store,
		artefactId,
		path,
		seed: (key = "private-key") =>
			store.mutate(
				artefactId,
				"offline-fixture",
				parseAppDataMutation("create", { key, value: "private-value", operationId: newOperationId() }),
				() => {},
			),
		remove: (presentation: AppDataRemovalPresentation, input: unknown = selection) => {
			const done = runtime.removeAppData(host.context(), input, presentation);
			commands.push(Promise.allSettled([done]));
			return done;
		},
	};
}

function controlledPresentation() {
	const entered = Promise.withResolvers<AppDataRemovalRequest>();
	const decision = Promise.withResolvers<AppDataRemovalDecision>();
	releases.push(() => {
		decision.resolve("cancelled");
	});
	const received: (Readonly<Error> | "missing" | "expired" | "removed" | "replayed")[] = [];
	const receipts: AppDataRemovalReceipt[] = [];
	let current = true;
	const presentation: AppDataRemovalPresentation = {
		isCurrentUi: () => current,
		confirm: (form) => {
			entered.resolve(form);
			return decision.promise;
		},
		success: (outcome) => {
			if (typeof outcome === "string") {
				received.push(outcome);
			} else {
				received.push(outcome.status);
				receipts.push(outcome.receipt);
			}
		},
		failure: (error) => {
			received.push(error);
		},
	};
	return {
		presentation,
		entered: (done: Promise<void>) => Promise.race([entered.promise, endedEarly(done, "Confirmation did not start")]),
		decision,
		received,
		receipts,
		replaceUi: () => {
			current = false;
		},
	};
}

const neutralRetryNotice = {
	message:
		"Application data removal could not be verified. Retry the same selection, reusing the operation ID if available.",
	cause: undefined,
	details: ["name"],
};

function removalNotices(received: Readonly<ReturnType<typeof controlledPresentation>["received"]>) {
	return received.map((notice) =>
		typeof notice === "string"
			? notice
			: { message: notice.message, cause: notice.cause, details: Object.keys(notice) },
	);
}

function admitForm(form: AppDataRemovalRequest, admit: () => void = () => {}) {
	return form.admitForm(admit, form.signal);
}

function withoutForm(presentation: AppDataRemovalPresentation): AppDataRemovalPresentation {
	return { ...presentation, confirm: () => assert.fail("An approval form was not needed") };
}

async function removeThenRecreate(
	value: ReadonlyDeep<Pick<Awaited<ReturnType<typeof fixture>>, "seed" | "remove" | "selection">>,
	operationId: OperationId,
): Promise<void> {
	await value.seed();
	const initial = controlledPresentation();
	const removal = value.remove(initial.presentation, { ...value.selection, operationId });
	await admitForm(await initial.entered(removal));
	initial.decision.resolve("approved");
	await removal;
	expect(initial.received).toStrictEqual(["removed"]);
	await value.seed();
}

async function expectFencesFree(value: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "root" | "artefactId">>) {
	const fences = ["operations.lock", `app-data-${value.artefactId}.lock`];
	await expect(
		Promise.all(fences.map((name) => value.root.locks.probe(join(value.root.paths.locks, name)))),
	).resolves.toStrictEqual(["free", "free"]);
}

async function endedEarly(done: Promise<void>, message: string): Promise<never> {
	await done;
	assert.fail(message);
}

function cancelApprovalForm(cancel: () => void, closing: Promise<void>, done: Promise<void>): Promise<void> {
	cancel();
	return Promise.race([closing, endedEarly(done, "Removal did not drain the approval listener")]);
}

async function secondRuntime(
	storageRoot: string,
	sessionManager: Readonly<Pick<SessionManager, "appendMessage" | "getSessionFile">>,
) {
	sessionManager.appendMessage({ role: "user", content: "Persist the removal branch", timestamp: 0 });
	const sessionFile = sessionManager.getSessionFile();
	assert.ok(sessionFile !== undefined);
	const other = await authoringRuntimeFixture({
		storageRoot,
		initialManager: (cwd, sessionDir) => SessionManager.open(sessionFile, sessionDir, cwd),
	});
	fixtures.push(other);
	other.controls.persistentAppendFailure = new Error("Leave the other runtime's operation unrecorded");
	return other.active().connect("artefact-tool");
}

describe("authoring runtime removeAppData", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		await Promise.all(commands.splice(0));
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("checks and drains the exact form admission without holding either fence while consent is pending", async () => {
		const fence = pauseOperationsRelease();
		const value = await fixture({ store: { locks: fence.locks } });
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const presenter = controlledPresentation();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		expect({
			display: form.display,
			frozen: [form, form.display, form.display.selection, form.display.selection.ref].map((entry) =>
				Object.isFrozen(entry),
			),
		}).toStrictEqual({
			display: { selection: value.selection, operationId: value.operationId },
			frozen: [true, true, true, true],
		});
		form.requireCurrent();
		await expectFencesFree(value);
		fence.arm();
		let admitted = false;
		const admission = (async () => {
			await admitForm(form, () => {
				assert.ok(fence.isRunning());
			});
			admitted = true;
		})();
		await Promise.race([fence.entered, endedEarly(admission, "Form admission did not own a fence")]);
		expect({ admitted, received: presenter.received, state: await readFile(value.path, "utf8") }).toStrictEqual({
			admitted: false,
			received: [],
			state: before,
		});
		fence.resume();
		await admission;
		await expectFencesFree(value);
		const pending = await readFile(value.path, "utf8");
		presenter.decision.resolve("cancelled");
		await done;
		expect({
			admitted,
			pending,
			after: await readFile(value.path, "utf8"),
			received: presenter.received,
		}).toStrictEqual({
			admitted: true,
			pending: before,
			after: before,
			received: [],
		});
		assert.ok(form.signal.aborted);
		await expect(admitForm(form)).rejects.toBeInstanceOf(AuthoringAdmissionError);
	});

	it("does not accept a positive result before the form fence has drained", async () => {
		const fence = pauseOperationsRelease();
		const value = await fixture({ store: { locks: fence.locks } });
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const presenter = controlledPresentation();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		fence.arm();
		const pendingAdmission = admitForm(form);
		const admission = Promise.allSettled([pendingAdmission]);
		await Promise.race([fence.entered, endedEarly(pendingAdmission, "Form admission drained early")]);
		const revoked = Promise.withResolvers<void>();
		form.signal.addEventListener(
			"abort",
			() => {
				revoked.resolve();
			},
			{ once: true },
		);
		presenter.decision.resolve("approved");
		await revoked.promise;
		await expect(readFile(value.path, "utf8")).resolves.toBe(before);
		fence.resume();
		await expect(admission).resolves.toStrictEqual([
			{ status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") },
		]);
		await done;
		expect(presenter.received).toStrictEqual([new AppDataAuthorityError()]);
		await expect(readFile(value.path, "utf8")).resolves.toBe(before);
	});

	it("removes live data after approval, preserves the publication and replays only a receipt after recreation", async () => {
		const value = await fixture();
		const presenter = controlledPresentation();
		await value.remove(withoutForm(presenter.presentation));
		expect(presenter.received).toStrictEqual(["missing"]);
		const { incarnation, revision } = await value.seed();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		await admitForm(form);
		presenter.decision.resolve("approved");
		await done;
		const removed = await value.store.read(
			value.artefactId,
			() => {},
			(state) => state,
		);
		await value.seed();
		const recreated = await readFile(value.path, "utf8");
		await value.remove(withoutForm(presenter.presentation), {
			...value.selection,
			operationId: form.display.operationId,
		});
		const receipt = { incarnation, revision, operationId: form.display.operationId, documentCount: 1 };
		expect({
			removed,
			replayedState: await readFile(value.path, "utf8"),
			received: presenter.received,
			receipts: presenter.receipts,
		}).toStrictEqual({
			removed: undefined,
			replayedState: recreated,
			received: ["missing", "removed", "replayed"],
			receipts: [receipt, receipt],
		});
		await expect(value.client.versions({ artefactId: value.artefactId })).resolves.toStrictEqual({
			items: [value.version],
		});
	});

	it("diagnoses selector rejection after the browser decision returns and before form drainage completes", async () => {
		const fence = pauseOperationsRelease();
		const value = await fixture({ store: { locks: fence.locks } });
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const cancellation = new AbortController();
		const presenter = controlledPresentation();
		const done = value.remove({ ...presenter.presentation, cancellation: cancellation.signal });
		const form = await presenter.entered(done);
		fence.arm();
		const formCheck = Promise.allSettled([admitForm(form)]);
		await Promise.race([fence.entered, endedEarly(done, "Form check did not drain its fence")]);
		const closing = Promise.withResolvers<void>();
		form.signal.addEventListener(
			"abort",
			() => {
				closing.resolve();
			},
			{ once: true },
		);
		presenter.decision.resolve("cancelled");
		await Promise.race([closing.promise, endedEarly(done, "Removal did not drain the form check")]);
		const failure = new Error("Private selector failure after the browser decided");
		cancellation.abort(failure);
		fence.resume();
		await formCheck;
		await done;
		expect({
			received: presenter.received,
			diagnostics: value.host.diagnostics,
			state: await readFile(value.path, "utf8"),
		}).toStrictEqual({ received: [], diagnostics: [failure], state: before });
	});

	const previewReleaseFailure = new Error("Private data fence close failure");
	const redactedPreviewDiagnostic = ["internal removal diagnostic"];
	const failedPreviewDelivery = { received: [previewReleaseFailure], typed: [], redacted: [] };
	const replayPreviewDiagnostic = { typed: [previewReleaseFailure], redacted: redactedPreviewDiagnostic };

	it.each([
		{
			status: "replayed",
			prepare: removeThenRecreate,
			interrupt: () => {},
			expected: { received: ["replayed"], ...replayPreviewDiagnostic },
		},
		{
			status: "unconfirmed",
			prepare: (value: Readonly<Pick<Awaited<ReturnType<typeof fixture>>, "seed">>) => value.seed(),
			interrupt: () => {},
			expected: failedPreviewDelivery,
		},
		{
			status: "missing",
			prepare: () => {},
			interrupt: () => {},
			expected: failedPreviewDelivery,
		},
		{
			status: "replayed after UI replacement",
			prepare: removeThenRecreate,
			interrupt: (presenter: Readonly<Pick<ReturnType<typeof controlledPresentation>, "replaceUi">>) => {
				presenter.replaceUi();
			},
			expected: { received: [], ...replayPreviewDiagnostic },
		},
	])(
		"drains the preview data fence before delivering $status when its close fails",
		async ({ prepare, interrupt, expected }) => {
			const fence = pausePreviewDataRelease(previewReleaseFailure);
			const operationId = newOperationId();
			const redacted: string[] = [];
			const installed: string[] = [];
			const value = await fixture({
				store: { locks: fence.locks },
				composition: {
					appDataRemoval: {
						newOperationId: () => operationId,
						store: {
							rename: (temporary, destination) => {
								nodeAtomicMetadataIo.rename(temporary, destination);
								installed.push(destination);
							},
						},
						onDiagnostic: () => {
							redacted.push("internal removal diagnostic");
						},
					},
				},
			});
			await prepare(value, operationId);
			installed.length = 0;
			const readState = async () => {
				const entries = await readdir(value.root.paths.appData);
				return Promise.all(entries.map((name) => readFile(join(value.root.paths.appData, name), "utf8")));
			};
			const before = await readState();
			const presenter = controlledPresentation();
			fence.arm();
			const done = value.remove(withoutForm(presenter.presentation), { ...value.selection, operationId });
			const lockPath = await Promise.race([fence.closing, endedEarly(done, "Preview did not drain its fence")]);
			expect({ received: presenter.received, typed: value.host.diagnostics, redacted }).toStrictEqual({
				received: [],
				typed: [],
				redacted: [],
			});
			await expect(fence.locks.probe(lockPath)).resolves.toBe("held");
			interrupt(presenter);
			fence.release();
			await done;
			expect({
				received: presenter.received,
				typed: value.host.diagnostics,
				redacted,
				installed,
				state: await readState(),
			}).toStrictEqual({ ...expected, installed: [], state: before });
			await expectFencesFree(value);
		},
	);

	it("requires fresh consent for an uncommitted retry and keeps an equivalent-count write", async () => {
		const value = await fixture();
		const presenter = controlledPresentation();
		const { incarnation, key, revision } = await value.seed();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		await admitForm(form);
		await value.store.mutate(
			value.artefactId,
			"offline-fixture",
			parseAppDataMutation("update", { key, incarnation, revision, value: "changed", operationId: newOperationId() }),
			() => {},
		);
		const changed = await readFile(value.path, "utf8");
		presenter.decision.resolve("approved");
		await done;
		expect(presenter.received).toStrictEqual([new AppDataConflictError("state")]);
		await expect(readFile(value.path, "utf8")).resolves.toBe(changed);
		const retry = controlledPresentation();
		const retried = value.remove(retry.presentation, { ...value.selection, operationId: form.display.operationId });
		const retryForm = await retry.entered(retried);
		expect(retryForm.display.operationId).toBe(form.display.operationId);
		await admitForm(retryForm);
		retry.decision.resolve("approved");
		await retried;
		expect(retry.received).toStrictEqual(["removed"]);
	});

	it("reports a state conflict when another approval commits the same operation for different checked bytes", async () => {
		const value = await fixture();
		const { incarnation, key, revision } = await value.seed();
		const plan = { ...value.selection, operationId: value.operationId };
		const earlier = controlledPresentation();
		const pending = value.remove(earlier.presentation, plan);
		await admitForm(await earlier.entered(pending));
		await value.store.mutate(
			value.artefactId,
			"offline-fixture",
			parseAppDataMutation("update", { key, incarnation, revision, value: "changed", operationId: newOperationId() }),
			() => {},
		);
		const later = controlledPresentation();
		const committed = value.remove(later.presentation, plan);
		await admitForm(await later.entered(committed));
		later.decision.resolve("approved");
		await committed;
		earlier.decision.resolve("approved");
		await pending;
		expect({
			earlier: earlier.received,
			earlierReceipts: earlier.receipts,
			later: later.received,
			receipts: later.receipts,
		}).toStrictEqual({
			earlier: [new AppDataConflictError("state")],
			earlierReceipts: [],
			later: ["removed"],
			receipts: [{ incarnation, revision: revision + 1, operationId: value.operationId, documentCount: 1 }],
		});
	});

	const bindingAdvances = [
		{
			when: "before form admission",
			prepare: () => {},
			approve: async (form: AppDataRemovalRequest, decide: (result: Promise<AppDataRemovalDecision>) => void) => {
				const admission = admitForm(form);
				await expect(admission).rejects.toBeInstanceOf(AppDataAuthorityError);
				decide(
					(async (): Promise<AppDataRemovalDecision> => {
						await admission;
						return "approved";
					})(),
				);
			},
		},
		{
			when: "after form admission",
			prepare: (form: AppDataRemovalRequest) => admitForm(form),
			approve: (_form: AppDataRemovalRequest, decide: (result: Promise<AppDataRemovalDecision>) => void) => {
				decide(Promise.resolve("approved"));
			},
		},
	];

	const formReleaseFailure = new StorageIoError("operations.lock", new Error("Form fence close failed after release"));
	const failFormRelease = () => {
		throw formReleaseFailure;
	};

	it.each([
		{
			outcome: "diagnoses a failed release after Pi Cancel",
			interrupt: cancelApprovalForm,
			complete: failFormRelease,
			received: [],
			diagnostics: [formReleaseFailure],
		},
		{
			outcome: "keeps Pi Cancel silent after a successful release",
			interrupt: cancelApprovalForm,
			complete: () => {},
			received: [],
			diagnostics: [],
		},
		{
			outcome: "rejects the form when release fails without Pi Cancel",
			interrupt: () => Promise.resolve(),
			complete: failFormRelease,
			received: [formReleaseFailure],
			diagnostics: [],
		},
	])("$outcome while the approval form fence drains", async ({ interrupt, complete, received, diagnostics }) => {
		const fence = pauseOperationsRelease();
		const value = await fixture({ store: { locks: fence.locks } });
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const presenter = controlledPresentation();
		const cancellation = new AbortController();
		const cancel = () => {
			cancellation.abort(new AppDataRemovalCancelledError());
		};
		releases.push(cancel);
		const opened = Promise.withResolvers<string>();
		const listening = Promise.withResolvers<Parameters<RemovalApprovalListener>[0]>();
		const closing = Promise.withResolvers<void>();
		const responses: number[] = [];
		const origin = "http://127.0.0.1:12345";
		let exchange = Promise.resolve();
		let nextCapability = 0;
		const done = value.remove({
			...presenter.presentation,
			cancellation: cancellation.signal,
			confirm: async (request) => {
				const decision = await presentRemovalApproval(request, {
					capability: () => (++nextCapability).toString(16).padStart(64, "0"),
					listen: (handle) => {
						listening.resolve(handle);
						return Promise.resolve({
							origin,
							close: () => {
								closing.resolve();
								return exchange;
							},
						});
					},
					open: (url) => {
						opened.resolve(url);
						return Promise.resolve();
					},
					monotonicNow: () => 0,
					scheduleExpiry: () => () => {},
				});
				cancellation.signal.throwIfAborted();
				return decision;
			},
		});
		const url = new URL(await Promise.race([opened.promise, endedEarly(done, "Approval did not open")]));
		fence.arm(complete);
		const handle = await listening.promise;
		exchange = handle({
			method: "GET",
			target: url.pathname,
			rawHeaders: ["Host", url.host],
			disconnected: new AbortController().signal,
			readBody: () => assert.fail("Form admission must not read a body"),
			respond: ({ status }) => {
				responses.push(status);
				return Promise.resolve(true);
			},
		});
		await Promise.race([fence.entered, endedEarly(exchange, "Form request did not drain its authority fence")]);
		await interrupt(cancel, closing.promise, done);
		await expectFencesFree(value);
		expect({ responses, received: presenter.received, diagnostics: value.host.diagnostics }).toStrictEqual({
			responses: [],
			received: [],
			diagnostics: [],
		});
		fence.resume();
		await done;
		await expectFencesFree(value);
		expect({
			responses,
			received: presenter.received,
			diagnostics: value.host.diagnostics,
			state: await readFile(value.path, "utf8"),
		}).toStrictEqual({
			responses: [404],
			received,
			diagnostics,
			state: before,
		});
	});

	it("preserves a checked data conflict when Cancel overtakes operation release", async () => {
		const fence = pauseOperationsRelease();
		const value = await fixture({ store: { locks: fence.locks } });
		const { incarnation, key, revision } = await value.seed();
		const presenter = controlledPresentation();
		const cancellation = new AbortController();
		const done = value.remove({ ...presenter.presentation, cancellation: cancellation.signal });
		const form = await presenter.entered(done);
		await admitForm(form);
		await value.store.mutate(
			value.artefactId,
			"offline-fixture",
			parseAppDataMutation("update", { key, incarnation, revision, value: "changed", operationId: newOperationId() }),
			() => {},
		);
		const changed = await readFile(value.path, "utf8");
		const releaseFailure = new Error("Operations fence release failed");
		fence.arm(() => {
			throw releaseFailure;
		});
		presenter.decision.resolve("approved");
		await Promise.race([fence.entered, endedEarly(done, "Removal did not drain the writer fence")]);
		cancellation.abort(new AppDataRemovalCancelledError());
		fence.resume();
		await done;
		expect({
			received: presenter.received,
			diagnostics: value.host.diagnostics,
			state: await readFile(value.path, "utf8"),
		}).toStrictEqual({ received: [new AppDataConflictError("state")], diagnostics: [releaseFailure], state: changed });
	});

	const otherLockCancellation = new LockCancelledError("independent lock acquisition");

	it.each([
		{
			provenance: "caller",
			acquire: (native: () => Promise<KernelLock>) => native(),
			received: [],
		},
		{
			provenance: "independent",
			acquire: () => Promise.reject(otherLockCancellation),
			received: [otherLockCancellation],
		},
	])("distinguishes $provenance lock cancellation during Pi Cancel", async ({ acquire, received }) => {
		const { locks, entered, resume } = pauseRemovalLockAcquisition(acquire);
		const value = await fixture({ store: { locks } });
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const presenter = controlledPresentation();
		const cancellation = new AbortController();
		const done = value.remove({ ...presenter.presentation, cancellation: cancellation.signal });
		const form = await presenter.entered(done);
		await admitForm(form);
		presenter.decision.resolve("approved");
		await Promise.race([entered, endedEarly(done, "Removal did not attempt to acquire the data fence")]);
		cancellation.abort(new AppDataRemovalCancelledError());
		resume();
		await done;
		expect({
			received: presenter.received,
			state: await readFile(value.path, "utf8"),
			diagnostics: value.host.diagnostics,
		}).toStrictEqual({ received, state: before, diagnostics: [] });
	});

	it.each(bindingAdvances)(
		"denies removal when another runtime advances the binding $when",
		async ({ prepare, approve }) => {
			const value = await fixture({ persistent: true });
			const other = await secondRuntime(value.root.path, value.host.runtime.session.sessionManager);
			const presenter = controlledPresentation();
			await value.seed();
			const before = await readFile(value.path, "utf8");
			const done = value.remove(presenter.presentation);
			const form = await presenter.entered(done);
			await prepare(form);
			const { registry } = await other.checkout(value.selection, { operationId: newOperationId() });
			expect(registry).toStrictEqual({ status: "pending", recordId: registry.recordId, reason: "append-failed" });
			await approve(form, presenter.decision.resolve);
			await done;
			expect({ received: presenter.received, state: await readFile(value.path, "utf8") }).toStrictEqual({
				received: [new AppDataAuthorityError()],
				state: before,
			});
		},
	);

	const recipientChanges = [
		{
			change: "same-branch rebuild",
			revoke: (runtime: Pick<Awaited<ReturnType<typeof fixture>>["runtime"], "rebuild">) => runtime.rebuild(),
			aborted: true,
		},
		{
			change: "UI replacement",
			revoke: (_runtime: unknown, replaceUi: () => void) => {
				replaceUi();
			},
			aborted: false,
		},
	];

	it.each(recipientChanges)("never reroutes a pending approval after $change", async ({ revoke, aborted }) => {
		const value = await fixture();
		const presenter = controlledPresentation();
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		await admitForm(form);
		await revoke(value.runtime, presenter.replaceUi);
		expect(form.signal.aborted).toBe(aborted);
		expect(form.requireCurrent).toThrow(AuthoringAdmissionError);
		presenter.decision.resolve("approved");
		await expect(done).rejects.toBeInstanceOf(AuthoringAdmissionError);
		expect({
			received: presenter.received,
			diagnostics: value.host.diagnostics,
			state: await readFile(value.path, "utf8"),
		}).toStrictEqual({ received: [], diagnostics: [], state: before });
	});

	it("does not read application data or issue a form for a checked historical version", async () => {
		const reader = new CheckedJsonRecordReader({
			maximumBytes: 1024,
			failure: () => new Error("Invalid fixture state"),
		});
		const reads: string[] = [];
		const value = await fixture({
			composition: {
				appDataRemoval: {
					newOperationId,
					store: {
						reader: {
							read: (directory, name, options) => {
								reads.push(name);
								return reader.read(directory, name, options);
							},
						},
					},
				},
			},
		});
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const { bindingId, expectedBindingGeneration } = value.selection;
		const newer = await value.client.publish(
			{ bindingId, expectedBindingGeneration, base_version: value.version.ref.version, ...files("Second") },
			{ operationId: newOperationId() },
		);
		const { binding } = await value.client.checkout(
			{ ...value.selection, expectedBindingGeneration: newer.binding.generation },
			{ operationId: newOperationId() },
		);
		const presenter = controlledPresentation();
		await value.remove(withoutForm(presenter.presentation), {
			...value.selection,
			expectedBindingGeneration: binding.generation,
		});
		expect({ reads, received: presenter.received, state: await readFile(value.path, "utf8") }).toStrictEqual({
			reads: [],
			received: [new AppDataAuthorityError()],
			state: before,
		});
	});

	it("honours an interrupted form request even if its authority check has run", async () => {
		const fence = pauseOperationsRelease();
		const value = await fixture({ store: { locks: fence.locks } });
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const presenter = controlledPresentation();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		const disconnected = new AbortController();
		const reason = new Error("Form request disconnected");
		fence.arm();
		const admission = form.admitForm(() => {}, disconnected.signal);
		await Promise.race([fence.entered, endedEarly(admission, "Form admission did not drain its fence")]);
		disconnected.abort(reason);
		fence.resume();
		await expect(admission).rejects.toBe(reason);
		presenter.decision.resolve("expired");
		await done;
		expect({ received: presenter.received, state: await readFile(value.path, "utf8") }).toStrictEqual({
			received: ["expired"],
			state: before,
		});
	});

	it("does not reroute review expiry after the original UI is replaced during terminal drainage", async () => {
		const value = await fixture();
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const presenter = controlledPresentation();
		const draining = Promise.withResolvers<void>();
		const terminal = barrier();
		const done = value.remove({
			...presenter.presentation,
			drainTerminal: async () => {
				draining.resolve();
				await terminal.promise;
				return void 0;
			},
		});
		await presenter.entered(done);
		presenter.decision.resolve("expired");
		await Promise.race([draining.promise, endedEarly(done, "Removal did not drain the Pi selector")]);
		presenter.replaceUi();
		terminal.resolve();
		await done;
		expect({ received: presenter.received, state: await readFile(value.path, "utf8") }).toStrictEqual({
			received: [],
			state: before,
		});
	});

	it("diagnoses pre-rename I/O when the UI is replaced during fence drainage", async () => {
		const fence = pauseOperationsRelease();
		const { store, failure, renames } = failingRemovalStage();
		const operationId = newOperationId();
		const redacted: (readonly unknown[])[] = [];
		const value = await fixture({
			store: { locks: fence.locks },
			composition: {
				appDataRemoval: {
					newOperationId: () => operationId,
					store,
					onDiagnostic: (...args: readonly unknown[]) => {
						redacted.push(args);
					},
				},
			},
		});
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const entries = await readdir(value.root.paths.appData);
		const presenter = controlledPresentation();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		await admitForm(form);
		fence.arm();
		presenter.decision.resolve("approved");
		await Promise.race([fence.entered, endedEarly(done, "Removal did not drain its writer fence")]);
		presenter.replaceUi();
		fence.resume();
		await expect(done).rejects.toStrictEqual(new AuthoringAdmissionError("stale_runtime"));
		await expectFencesFree(value);
		expect({
			received: presenter.received,
			diagnostics: value.host.diagnostics,
			redacted,
			renames: renames(),
			entries: await readdir(value.root.paths.appData),
			state: await readFile(value.path, "utf8"),
		}).toStrictEqual({
			received: [],
			diagnostics: [new AtomicFileError("io", value.path, { cause: failure })],
			redacted: [[]],
			renames: 0,
			entries,
			state: before,
		});
	});

	it("diagnoses a failed selection projection before checked delivery when the UI is replaced", async () => {
		const projection = pauseFailingRemovalProjection();
		const value = await fixture({ register: projection.register });
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const presenter = controlledPresentation();
		const done = value.remove(withoutForm(presenter.presentation));
		await Promise.race([projection.entered, endedEarly(done, "Removal did not reach selection projection")]);
		presenter.replaceUi();
		projection.resume();
		await expect(done).rejects.toStrictEqual(new AuthoringAdmissionError("stale_runtime"));
		await expectFencesFree(value);
		expect({
			received: presenter.received,
			diagnostics: value.host.diagnostics,
			state: await readFile(value.path, "utf8"),
		}).toStrictEqual({ received: [], diagnostics: [projection.failure], state: before });
	});

	it("preserves the committed result after independent release failure without delivering to a replacement UI", async () => {
		const fence = pauseOperationsRelease();
		const value = await fixture({ store: { locks: fence.locks } });
		await value.seed();
		const presenter = controlledPresentation();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		await admitForm(form);
		const releaseFailure = new Error("Committed writer fence failed after unlocking");
		fence.arm(() => {
			throw releaseFailure;
		});
		presenter.decision.resolve("approved");
		await Promise.race([fence.entered, endedEarly(done, "Removal did not drain its writer fence")]);
		presenter.replaceUi();
		fence.resume();
		await done;
		expect(presenter.received).toStrictEqual([]);
		expect(value.host.diagnostics).toStrictEqual([releaseFailure]);
		await expect(
			value.store.read(
				value.artefactId,
				() => {},
				(state) => state,
			),
		).resolves.toBeUndefined();
		const retry = controlledPresentation();
		await value.remove(withoutForm(retry.presentation), { ...value.selection, operationId: form.display.operationId });
		expect(retry.received).toStrictEqual(["replayed"]);
	});

	it.each([
		{
			recipient: "current UI",
			transition: (_presenter: unknown, cancel: () => void) => {
				cancel();
			},
			outcome: { status: "fulfilled", value: undefined },
			observed: (error: Readonly<Error>) => ({ received: [error], masked: [] }),
		},
		{
			recipient: "replacement UI",
			transition: (presenter: Readonly<Pick<ReturnType<typeof controlledPresentation>, "replaceUi">>) => {
				presenter.replaceUi();
			},
			outcome: { status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") },
			observed: (error: Readonly<Error>) => ({ received: [], masked: [error] }),
		},
	])(
		"keeps typed uncertain removal evidence separate from both fence release failures for the $recipient",
		async ({ transition, outcome, observed }) => {
			const operationId = newOperationId();
			const { store, fence, renameFailure, proofFailure, dataReleaseFailure } = uncertainRemovalIo();
			const operationsReleaseFailure = new Error("Operations fence failed after unlocking");
			const value = await fixture({
				store: { locks: fence.locks },
				composition: { appDataRemoval: { newOperationId: () => operationId, store } },
			});
			await value.seed();
			const presenter = controlledPresentation();
			const cancellation = new AbortController();
			const done = value.remove({ ...presenter.presentation, cancellation: cancellation.signal });
			const form = await presenter.entered(done);
			await admitForm(form);
			fence.arm(() => {
				throw operationsReleaseFailure;
			});
			presenter.decision.resolve("approved");
			await Promise.race([fence.entered, endedEarly(done, "Removal did not drain the writer fence")]);
			transition(presenter, () => {
				cancellation.abort(new AppDataRemovalCancelledError());
			});
			fence.resume();
			const expected = new AppDataRemovalUncertainError(
				operationId,
				new AtomicFileError("io", value.path, { cause: renameFailure }),
				new AtomicFileError("io", value.path, { cause: proofFailure }),
			);
			const { received, masked } = observed(expected);
			expect({
				outcomes: await Promise.allSettled([done]),
				received: presenter.received,
				diagnostics: value.host.diagnostics,
			}).toStrictEqual({
				outcomes: [outcome],
				received,
				diagnostics: [dataReleaseFailure, operationsReleaseFailure, ...masked],
			});
			const retry = controlledPresentation();
			await value.remove(withoutForm(retry.presentation), { ...value.selection, operationId });
			expect(retry.received).toStrictEqual(["replayed"]);
		},
	);

	it("delivers the typed uncertain removal and its retry ID after an unrelated publication advances the head", async () => {
		const { store, fence, renameFailure, proofFailure, dataReleaseFailure } = uncertainRemovalIo();
		const value = await fixture({
			store: { locks: fence.locks },
			composition: { appDataRemoval: { newOperationId, store } },
		});
		const other = await authoringRuntimeFixture({ storageRoot: value.root.path });
		fixtures.push(other);
		const publisher = other.active().connect("artefact-tool");
		const { binding: attached } = await publisher.attach(
			{ mode: "reference", ref: value.version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		await value.seed();
		const presenter = controlledPresentation();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		const { operationId } = form.display;
		await admitForm(form);
		fence.arm();
		presenter.decision.resolve("approved");
		await Promise.race([fence.entered, endedEarly(done, "Removal did not drain the writer fence")]);
		const latest = await publisher.publish(
			{
				bindingId: attached.id,
				expectedBindingGeneration: attached.generation,
				base_version: value.version.ref.version,
				...files("Successor from another binding"),
			},
			{ operationId: newOperationId() },
		);
		expect(latest.version.ref).toStrictEqual({ ...value.version.ref, version: 2 });
		fence.resume();
		await done;
		expect({ received: presenter.received, diagnostics: value.host.diagnostics }).toStrictEqual({
			received: [
				new AppDataRemovalUncertainError(
					operationId,
					new AtomicFileError("io", value.path, { cause: renameFailure }),
					new AtomicFileError("io", value.path, { cause: proofFailure }),
				),
			],
			diagnostics: [dataReleaseFailure],
		});
		const [outcome] = presenter.received;
		assert.ok(outcome instanceof AppDataRemovalUncertainError);
		expect(outcome.operationId).toBe(operationId);
		await value.seed("recreated-key");
		const recreated = await readFile(value.path, "utf8");
		const retry = controlledPresentation();
		await value.remove(withoutForm(retry.presentation), { ...value.selection, operationId: outcome.operationId });
		const fresh = controlledPresentation();
		await value.remove(withoutForm(fresh.presentation));
		expect({
			retry: retry.received,
			fresh: fresh.received,
			state: await readFile(value.path, "utf8"),
		}).toStrictEqual({ retry: ["replayed"], fresh: [new AppDataAuthorityError()], state: recreated });
	});

	it.each([
		{
			recipient: "current UI",
			transition: () => {},
			outcome: { status: "fulfilled", value: undefined },
			notices: [neutralRetryNotice],
		},
		{
			recipient: "replacement UI",
			transition: (presenter: Readonly<Pick<ReturnType<typeof controlledPresentation>, "replaceUi">>) => {
				presenter.replaceUi();
			},
			outcome: { status: "rejected", reason: new AuthoringAdmissionError("stale_runtime") },
			notices: [],
		},
	])(
		"keeps typed uncertainty internal when the final removal scan fails for the $recipient",
		async ({ transition, outcome, notices }) => {
			const operationId = newOperationId();
			const { store, fence, renameFailure, proofFailure, dataReleaseFailure } = uncertainRemovalIo();
			const scan = unavailableRemovalAuthorityScan();
			const value = await fixture({
				register: scan.register,
				store: { locks: fence.locks },
				composition: { appDataRemoval: { newOperationId: () => operationId, store } },
			});
			await value.seed();
			const presenter = controlledPresentation();
			const done = value.remove(presenter.presentation);
			const form = await presenter.entered(done);
			await admitForm(form);
			fence.arm(scan.arm);
			fence.resume();
			presenter.decision.resolve("approved");
			await Promise.race([scan.entered, endedEarly(done, "The final authority scan did not run")]);
			transition(presenter);
			scan.resume();
			await expect(Promise.allSettled([done])).resolves.toStrictEqual([outcome]);
			expect(removalNotices(presenter.received)).toStrictEqual(notices);
			expect(value.host.diagnostics).toStrictEqual([
				dataReleaseFailure,
				new AppDataRemovalUncertainError(
					operationId,
					new AtomicFileError("io", value.path, { cause: renameFailure }),
					new AtomicFileError("io", value.path, { cause: proofFailure }),
				),
				new StorageIoError(value.root.paths.operations, scan.failure),
			]);
			const retry = controlledPresentation();
			await value.remove(withoutForm(retry.presentation), {
				...value.selection,
				operationId: form.display.operationId,
			});
			expect(retry.received).toStrictEqual(["replayed"]);
		},
	);

	it("does not disclose a committed removal when the final authority scan fails", async () => {
		const fence = pauseOperationsRelease();
		const scan = unavailableRemovalAuthorityScan();
		const value = await fixture({ register: scan.register, store: { locks: fence.locks } });
		await value.seed();
		const presenter = controlledPresentation();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		await admitForm(form);
		fence.arm(scan.arm);
		fence.resume();
		presenter.decision.resolve("approved");
		await Promise.race([scan.entered, endedEarly(done, "The final authority scan did not run")]);
		scan.resume();
		await done;
		expect(removalNotices(presenter.received)).toStrictEqual([neutralRetryNotice]);
		expect(value.host.diagnostics).toStrictEqual([new StorageIoError(value.root.paths.operations, scan.failure)]);
		const retry = controlledPresentation();
		await value.remove(withoutForm(retry.presentation), { ...value.selection, operationId: form.display.operationId });
		expect(retry.received).toStrictEqual(["replayed"]);
	});

	it("drains an admitted removal presenter in Pi shutdown without waiting for the desktop opener", async () => {
		const value = await fixture();
		await value.seed();
		const before = await readFile(value.path, "utf8");
		const presenter = controlledPresentation();
		const opening = Promise.withResolvers<Readonly<AbortSignal>>();
		const opener = barrier();
		const draining = Promise.withResolvers<void>();
		const cleanup = barrier();
		let expiryReleased = false;
		let openerFinished = false;
		const invalidations: boolean[] = [];
		value.host.runtime.setBeforeSessionInvalidate(() => {
			invalidations.push(expiryReleased);
		});
		let nextCapability = 0;
		const capability = () => (++nextCapability).toString(16).padStart(64, "0");
		const done = value.remove({
			...presenter.presentation,
			confirm: (request) =>
				presentRemovalApproval(request, {
					capability,
					listen: () =>
						Promise.resolve({
							origin: "http://127.0.0.1:12345",
							close: async () => {
								draining.resolve();
								await cleanup.promise;
							},
						}),
					open: async (_url, signal) => {
						opening.resolve(signal);
						await opener.promise;
						openerFinished = true;
					},
					monotonicNow: () => 0,
					scheduleExpiry: () => () => {
						expiryReleased = true;
					},
				}),
		});
		const signal = await Promise.race([opening.promise, endedEarly(done, "The removal presenter did not open")]);
		await expectFencesFree(value);
		const shutdown = value.host.runtime.dispose();
		commands.push(Promise.allSettled([shutdown]));
		await Promise.race([draining.promise, endedEarly(shutdown, "Pi shutdown did not start presenter cleanup")]);
		assert.ok(signal.aborted);
		const { leaseId, paths } = value.root;
		await expect(probeRuntimeLease(paths.leases, leaseId)).resolves.toBe("held");
		cleanup.resolve();
		await shutdown;
		await done;
		expect({
			expiryReleased,
			openerFinished,
			invalidations,
			received: presenter.received,
			state: await readFile(value.path, "utf8"),
		}).toStrictEqual({
			expiryReleased: true,
			openerFinished: false,
			invalidations: [true],
			received: [],
			state: before,
		});
		await expect(probeRuntimeLease(paths.leases, leaseId)).resolves.toBe("free");
		opener.resolve();
	});

	it("joins late terminal drainage before Pi shutdown invalidates the removal origin", async () => {
		const value = await fixture();
		await value.seed();
		const presenter = controlledPresentation();
		const dismissing = Promise.withResolvers<void>();
		const release = barrier();
		const failure = new Error("Private selector failure during terminal dismissal");
		const invalidations: (readonly Readonly<Error>[])[] = [];
		value.host.runtime.setBeforeSessionInvalidate(() => {
			invalidations.push([...value.host.diagnostics]);
		});
		const done = value.remove({
			...presenter.presentation,
			drainTerminal: async () => {
				dismissing.resolve();
				await release.promise;
				return failure;
			},
		});
		await presenter.entered(done);
		presenter.decision.resolve("expired");
		await Promise.race([dismissing.promise, endedEarly(done, "Removal did not join the terminal selector")]);
		const shutdown = value.host.runtime.dispose();
		commands.push(Promise.allSettled([shutdown]));
		const { leaseId, paths } = value.root;
		await expect(probeRuntimeLease(paths.leases, leaseId)).resolves.toBe("held");
		expect({ invalidations, received: presenter.received, diagnostics: value.host.diagnostics }).toStrictEqual({
			invalidations: [],
			received: [],
			diagnostics: [],
		});
		release.resolve();
		await Promise.all([done, shutdown]);
		expect({ invalidations, received: presenter.received, diagnostics: value.host.diagnostics }).toStrictEqual({
			invalidations: [[failure]],
			received: [],
			diagnostics: [failure],
		});
		await expect(probeRuntimeLease(paths.leases, leaseId)).resolves.toBe("free");
	});

	it("keeps a typed busy failure and diagnoses an independent writer fence release failure", async () => {
		const fence = pauseOperationsRelease();
		const value = await fixture({ store: { locks: fence.locks } });
		const presenter = controlledPresentation();
		await value.seed();
		const done = value.remove(presenter.presentation);
		const form = await presenter.entered(done);
		await admitForm(form);
		const data = await value.root.locks.acquire(join(value.root.paths.locks, `app-data-${value.artefactId}.lock`));
		const releaseFailure = new Error("Operations fence failed after unlocking");
		try {
			fence.arm(() => {
				throw releaseFailure;
			});
			presenter.decision.resolve("approved");
			await Promise.race([fence.entered, endedEarly(done, "Removal did not own the writer fence")]);
		} finally {
			fence.resume();
			await data.close();
		}
		await done;
		const [failure] = presenter.received;
		assert.ok(failure instanceof AppDataRemovalBusyError);
		expect(presenter.received).toStrictEqual([failure]);
		expect(value.host.diagnostics).toStrictEqual([releaseFailure]);
		await expect(readFile(value.path, "utf8")).resolves.toContain("private-value");
	});
});
