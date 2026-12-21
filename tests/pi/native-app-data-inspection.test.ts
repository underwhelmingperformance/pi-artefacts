import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmod } from "node:fs/promises";
import { basename, join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import { PUBLICATION_REFERENCE_TYPE } from "../../src/pi/registry-reference.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope, LockState } from "../../src/storage/kernel-lock.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { appDataEvidence } from "../storage/app-data-evidence.ts";
import { pauseVersionPage } from "./authoring-read-failure-fixture.ts";
import { pauseAppDataFence, seedInspectionData } from "./native-app-data-fixture.ts";
import {
	closeNativePiFixtures,
	fixture,
	lastRoot,
	observeTui,
	publishForInspection,
	publishGalleryDispatch,
} from "./native-authoring-fixture.ts";

function inspectionCommand(binding: BindingSnapshot) {
	const ref = binding.selectedVersion;
	assert.ok(ref);
	return `/artefacts data ${JSON.stringify({ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref })}`;
}

const inspectionDataStates = [
	{ data: "present", prepare: seedInspectionData },
	{
		data: "corrupt",
		prepare: async (root: StoreRoot, binding: BindingSnapshot) => {
			await seedInspectionData(root, binding);
			appDataEvidence(root, binding.artefactId).damage();
		},
	},
];

function observeAuthorityQueries(
	root: StoreRoot,
	hooks: {
		readonly projection?: (scope: LockScope, kinds: readonly string[]) => Promise<void> | void;
		readonly selected?: () => Promise<void> | void;
		readonly advances?: (scope: LockScope) => Promise<void> | void;
	},
) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const database = publications(scope);
		const projection = database.readBatch.bind(database);
		const selected = database.publishedReference.bind(database);
		const advances = database.committedPredecessors.bind(database);
		database.readBatch = async (...args) => {
			const result = await projection(...args);
			await hooks.projection?.(
				scope,
				result.map((record) => record.kind),
			);
			return result;
		};
		database.publishedReference = async (...args) => {
			const result = await selected(...args);
			await hooks.selected?.();
			return result;
		};
		database.committedPredecessors = async (...args) => {
			const result = await advances(...args);
			await hooks.advances?.(scope);
			return result;
		};
		return database;
	});
	onTestFinished(() => {
		spy.mockRestore();
	});
}

function pauseSelectionProof(root: StoreRoot, proof: "projection" | "pre-read scan") {
	const checking = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let scan = false;
	const proofs: string[] = [];
	observeAuthorityQueries(root, {
		advances: () => {
			scan = true;
		},
		selected: async () => {
			const phase = scan ? "pre-read scan" : "projection";
			proofs.push(phase);
			if (phase === proof) {
				checking.resolve();
				await resume.promise;
			}
		},
	});
	return { checking: checking.promise, proofs, resume: resume.resolve };
}

function pauseBindingDirectoryAdmission() {
	const inspection = new AsyncLocalStorage<boolean>();
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const reads: string[] = [];
	let drained = false;
	const artefactDirectoryIo = {
		...nodeManagedDirectoryIo,
		lstat: async (path: string) => {
			if (inspection.getStore() !== true) {
				return nodeManagedDirectoryIo.lstat(path);
			}
			reads.push(path);
			const first = reads.length === 1;
			const result = await nodeManagedDirectoryIo.lstat(path);
			if (first) {
				paused.resolve();
				await resume.promise;
				drained = true;
			}
			return result;
		},
	};
	return { inspection, paused, resume, reads, drained: () => drained, artefactDirectoryIo };
}

function pauseBindingRead(root: StoreRoot, kind: "projection" | "advances") {
	const inspection = new AsyncLocalStorage<boolean>();
	const reading = Promise.withResolvers<void>();
	const resumeRead = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<void>();
	const resumeClose = Promise.withResolvers<void>();
	type Query = "selected" | "advances" | readonly string[];
	const reads: Query[] = [];
	const drained: Query[] = [];
	const pause = async (scope: LockScope, query: Query) => {
		if (inspection.getStore() !== true) {
			return;
		}
		reads.push(query);
		reading.resolve();
		await resumeRead.promise;
		void root.track(scope, async () => {
			closing.resolve();
			await resumeClose.promise;
			drained.push(query);
		});
	};
	if (kind === "projection") {
		const record = (query: "selected" | "advances") => () => {
			if (inspection.getStore() === true) {
				reads.push(query);
			}
		};
		observeAuthorityQueries(root, {
			projection: pause,
			selected: record("selected"),
			advances: record("advances"),
		});
	} else {
		observeAuthorityQueries(root, { advances: (scope) => pause(scope, "advances") });
	}
	return { inspection, reading, resumeRead, closing, resumeClose, reads, drained };
}

function pauseFailingAuthorityScan() {
	const reading = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<Error>();
	let phase: "idle" | "app-data" | "final-scan" = "idle";
	const native = new KernelLocks();
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (phase !== "app-data" || !basename(path).startsWith("app-data-")) {
				return lock;
			}
			return {
				run: lock.run.bind(lock),
				...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity.bind(lock) }),
				close: async () => {
					await lock.close();
					phase = "final-scan";
				},
			};
		},
	};
	return {
		locks,
		watchInspection: (root: StoreRoot) => {
			phase = "app-data";
			observeAuthorityQueries(root, {
				advances: async () => {
					if (phase === "final-scan") {
						phase = "idle";
						reading.resolve();
						throw await resume.promise;
					}
				},
			});
		},
		reading: reading.promise,
		fail: resume.resolve,
	};
}

function bindingProjector(root: StoreRoot): PiActiveBranchBindingProjection {
	const publications = new Publications(root, {
		eligible: () => false,
		validate: (): undefined => {},
		consume: () => {},
	});
	return new PiActiveBranchBindingProjection(root, new BindingOperationReads(root, publications));
}

function pauseInspectionProjection() {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<Error | undefined>();
	const revoked = Promise.withResolvers<void>();
	const createProjector = (root: StoreRoot) => {
		const projector = bindingProjector(root);
		const pause: typeof projector.project = async (branch, scope, selection) => {
			const projection = await projector.project(branch, scope, selection);
			if (selection !== undefined) {
				selection.signal.addEventListener(
					"abort",
					() => {
						revoked.resolve();
					},
					{ once: true },
				);
				entered.resolve();
				const failure = await resume.promise;
				if (failure !== undefined) {
					throw failure;
				}
			}
			return projection;
		};
		return { project: pause };
	};
	return { createProjector, entered: entered.promise, revoked: revoked.promise, resume: resume.resolve };
}

describe("native Pi authoring", () => {
	afterEach(closeNativePiFixtures);

	it("offers only originals and separates an empty store from a failed inspection", async () => {
		const { host, ui, roots } = await fixture();
		const { session } = host.runtime;
		const choices: string[][] = [];
		const notices = await observeTui(session, ui, (_heading, rows) => {
			choices.push(rows);
			return Promise.resolve(rows[0]);
		});
		const { client, binding, version } = await publishForInspection(host);
		await client.attach({ mode: "reference", ref: version.ref, feedback: "pi" }, { operationId: newOperationId() });
		const root = lastRoot(roots);
		const before = structuredClone(session.sessionManager.getBranch());
		await session.prompt("/artefacts data");
		await seedInspectionData(root, binding);
		await session.prompt("/artefacts data");
		appDataEvidence(root, binding.artefactId).damage();
		await session.prompt("/artefacts data");
		const time = version.createdAt.slice(0, -1).replace("T", " ");
		const rows = [`1. Local tracker · v1 · ${time} UTC · Original`];
		expect({ choices, notices, branch: session.sessionManager.getBranch(), errors: host.errors }).toStrictEqual({
			choices: [rows, rows, rows],
			notices: [
				{ message: "Local tracker · v1\nNo local documents yet.", type: "info" },
				{ message: "Local tracker · v1\n1 local document.", type: "info" },
				{ message: "Application data could not be inspected.", type: "error" },
			],
			branch: before,
			errors: [],
		});
	});

	it("shows only app data metadata for the explicit checked binding in native UI", async () => {
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { client, binding, draft, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		const dataFile = appDataEvidence(root, binding.artefactId);
		await session.prompt(inspectionCommand(binding));
		expect(dataFile.read()).toBe("");
		await seedInspectionData(root, binding);
		const { binding: reference } = await client.attach(
			{ mode: "reference", ref: version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const before = {
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
			state: dataFile.read(),
		};
		await session.prompt(inspectionCommand(binding));
		await session.prompt(inspectionCommand({ ...binding, generation: draft.generation }));
		await session.prompt(inspectionCommand({ ...binding, selectedVersion: { ...version.ref, version: 2 } }));
		await session.prompt(inspectionCommand(reference));
		const denied = { message: "Application data is not authorised for the exact version and binding", type: "error" };
		expect(notifications).toStrictEqual([
			{ message: "Local tracker · v1\nNo local documents yet.", type: "info" },
			{
				message: "Local tracker · v1\n1 local document.",
				type: "info",
			},
			denied,
			denied,
			denied,
		]);
		expect({
			branch: session.sessionManager.getBranch(),
			appends: host.appendCalls,
			state: dataFile.read(),
			messages: value.messages,
			errors: host.errors,
		}).toStrictEqual({ ...before, messages: [], errors: [] });
		dataFile.damage();
		await session.prompt(inspectionCommand(binding));
		expect({ notification: notifications.at(-1), messages: value.messages }).toStrictEqual({
			notification: { message: "Application data could not be inspected.", type: "error" },
			messages: [],
		});
		value.unsubscribe();
	});

	it("does not call the shared bindings query for authorised or denied app data inspection", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, draft } = await publishForInspection(host);
		const bindings = vi.spyOn(host.service(), "bindings");
		try {
			await session.prompt(inspectionCommand(binding));
			await session.prompt(inspectionCommand({ ...binding, generation: draft.generation }));
			expect({ bindingsCalls: bindings.mock.calls.length, notifications }).toStrictEqual({
				bindingsCalls: 0,
				notifications: [
					{ message: "Local tracker · v1\nNo local documents yet.", type: "info" },
					{ message: "Application data is not authorised for the exact version and binding", type: "error" },
				],
			});
		} finally {
			bindings.mockRestore();
			value.unsubscribe();
		}
	});

	it.each([
		{ registry: "recorded", appendFailure: undefined },
		{ registry: "pending", appendFailure: new Error("Leave the unrelated publication unrecorded") },
	])(
		"inspects the selected binding without proving an unrelated $registry publication",
		async ({ registry, appendFailure }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const value = await fixture();
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui);
			const { client, binding } = await publishForInspection(host);
			const { binding: unrelated } = await client.create(
				{ format: "html", title: "Unrelated draft", description: "Independent publication", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			Object.assign(host.controls, { appendFailure });
			const publication = await publishGalleryDispatch(client, unrelated, "Unrelated version");
			expect(publication.registry.status).toBe(registry);
			const installed = join(lastRoot(roots).versionPath(publication.version.ref), "installed.json");
			await chmod(installed, 0o644);
			try {
				await session.prompt(inspectionCommand(binding));
				expect(notifications).toStrictEqual([{ message: "Local tracker · v1\nNo local documents yet.", type: "info" }]);
			} finally {
				await chmod(installed, 0o600);
				value.unsubscribe();
			}
		},
	);

	it.each([
		{
			origin: "current",
			change: () => {},
			diagnosticCount: 1,
			notices: [{ message: "Application data could not be inspected.", type: "error" }],
		},
		{
			origin: "revoked",
			change: (manager: Readonly<Pick<SessionManager, "branch">>, anchor: string) => {
				manager.branch(anchor);
			},
			diagnosticCount: 0,
			notices: [],
		},
	])(
		"keeps paired app data and final scan failures private ($origin origin)",
		async ({ change, diagnosticCount, notices }) => {
			const scanIoFailure = new Error("Private final scan failure");
			const { locks, watchInspection, reading, fail } = pauseFailingAuthorityScan();
			const value = await fixture({
				storeOptions: { locks },
			});
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui);
			const anchor = session.sessionManager.appendCustomEntry("Before application data authoring", {});
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			appDataEvidence(root, binding.artefactId).damage();
			const [failed] = await Promise.allSettled([new AppDataStore(root).inspect(binding.artefactId, () => {})]);
			assert.equal(failed.status, "rejected");
			assert.ok(failed.reason instanceof StorageRecordError);
			const readFailure: StorageRecordError = failed.reason;
			watchInspection(root);
			const running = session.prompt(inspectionCommand(binding));

			try {
				await Promise.race([reading, running.then(() => assert.fail("The final scan did not pause"))]);
				await expect(root.locks.probe(join(root.paths.locks, "operations.lock"))).resolves.toBe("held");
				change(session.sessionManager, anchor);
			} finally {
				fail(scanIoFailure);
				await running;
			}

			expect({
				notifications,
				messages: value.messages,
				errors: host.errors,
				diagnostics: host.diagnostics.map((error) => ({
					type: error.constructor,
					cause: error.cause,
					failures: Object.getOwnPropertyDescriptor(error, "errors")?.value as unknown,
				})),
			}).toStrictEqual({
				notifications: notices,
				messages: [],
				errors: [],
				diagnostics: Array.from({ length: diagnosticCount }, () => ({
					type: AggregateError,
					cause: readFailure,
					failures: [readFailure, scanIoFailure],
				})),
			});
			value.unsubscribe();
		},
	);

	it("rejects app data inspection of both generations while a committed checkout is unrecorded after reload", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host, roots } = value;
		const { client, binding, version } = await publishForInspection(host);
		await seedInspectionData(lastRoot(roots), binding);
		host.controls.appendFailure = new Error("Leave the committed checkout unrecorded");
		const checkout = await client.checkout(
			{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
			{ operationId: newOperationId() },
		);
		expect(checkout.registry).toStrictEqual({
			status: "pending",
			recordId: checkout.registry.recordId,
			reason: "append-failed",
		});
		await host.runtime.session.reload();
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const before = {
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
		};
		await session.prompt(inspectionCommand(binding));
		await session.prompt(inspectionCommand(checkout.binding));
		const denied = { message: "Application data is not authorised for the exact version and binding", type: "error" };
		expect({ notifications, branch: session.sessionManager.getBranch(), appends: host.appendCalls }).toStrictEqual({
			notifications: [denied, denied],
			...before,
		});
		await host.active().connect("artefact-tool").reconcile(checkout.operationId);
		await session.prompt(inspectionCommand(checkout.binding));
		expect(notifications).toStrictEqual([
			denied,
			denied,
			{
				message: "Local tracker · v1\n1 local document.",
				type: "info",
			},
		]);
		value.unsubscribe();
	});

	it.each(["projection", "pre-read scan"] as const)(
		"inspects the still-selected version during publication through a second binding (%s proof)",
		async (proof) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const fence = pauseAppDataFence("read");
			const value = await fixture({ storeOptions: { locks: fence.locks } });
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui);
			const { binding, version } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			const other = await fixture({ storageRoot: root.path });
			const client = other.host.active().connect("artefact-tool");
			const { binding: attached } = await client.attach(
				{ mode: "reference", ref: version.ref, feedback: "pi" },
				{ operationId: newOperationId() },
			);
			const branch = structuredClone(session.sessionManager.getBranch());
			const data = appDataEvidence(root, binding.artefactId);
			const before = data.read();
			const selection = pauseSelectionProof(root, proof);
			fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
			const running = session.prompt(inspectionCommand(binding));
			const work: { publishing?: ReturnType<typeof publishGalleryDispatch> } = {};
			const observed: { selectionFence?: LockState; appDataRead?: string } = {};
			try {
				await expect(
					Promise.race([
						selection.checking.then(() => "checking"),
						fence.paused.then(() => "app data reached before the selected version check"),
						running.then(() => "finished"),
					]),
				).resolves.toBe("checking");
				const selectionFence = await root.locks.probe(join(root.paths.locks, "operations.lock"));
				observed.selectionFence = selectionFence;
				const publishing = publishGalleryDispatch(client, attached, "Cooperative successor");
				work.publishing = publishing;
				void Promise.allSettled([publishing]);
				const beforeSelectionResume = { free: publishing, held: Promise.resolve() };
				await beforeSelectionResume[selectionFence];
				selection.resume();
				observed.appDataRead = await Promise.race([fence.paused.then(() => "paused"), running.then(() => "finished")]);
				const latest = await publishing;
				expect({ ref: latest.version.ref, registry: latest.registry.status }).toStrictEqual({
					ref: { ...version.ref, version: 2 },
					registry: "recorded",
				});
			} finally {
				selection.resume();
				fence.resume();
				await Promise.all([running, work.publishing]);
			}
			expect({
				...observed,
				notifications,
				branch: session.sessionManager.getBranch(),
				state: data.read(),
				messages: value.messages,
				errors: host.errors,
			}).toStrictEqual({
				selectionFence: "held",
				appDataRead: "paused",
				notifications: [
					{
						message: "Local tracker · v1\n1 local document.",
						type: "info",
					},
				],
				branch,
				state: before,
				messages: [],
				errors: [],
			});
			other.unsubscribe();
			value.unsubscribe();
		},
	);

	it.each(inspectionDataStates)("denies app data after second-runtime checkout ($data)", async ({ prepare }) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const fence = pauseAppDataFence("read");
		const value = await fixture({ storeOptions: { locks: fence.locks }, persistent: true });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, version } = await publishForInspection(host);
		// Pi flushes the file at the first conversation message.
		session.sessionManager.appendMessage({ role: "user", content: "Persist the inspection branch", timestamp: 0 });
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const root = lastRoot(roots);
		await prepare(root, binding);
		const other = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.open(path, sessionDir, cwd),
		});
		other.host.controls.persistentAppendFailure = new Error("Leave the second runtime's checkout unrecorded");
		const otherClient = other.host.active().connect("artefact-tool");
		const branch = structuredClone(session.sessionManager.getBranch());
		fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
		const running = session.prompt(inspectionCommand(binding));
		try {
			await expect(Promise.race([fence.paused.then(() => "paused"), running.then(() => "finished")])).resolves.toBe(
				"paused",
			);
			const checkout = await otherClient.checkout(
				{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
				{ operationId: newOperationId() },
			);
			expect(checkout.binding.generation).not.toBe(binding.generation);
			expect(checkout.registry).toStrictEqual({
				status: "pending",
				recordId: checkout.registry.recordId,
				reason: "append-failed",
			});
		} finally {
			fence.resume();
			await running;
		}
		expect({
			notifications,
			branch: session.sessionManager.getBranch(),
			messages: value.messages,
			errors: host.errors,
		}).toStrictEqual({
			notifications: [
				{ message: "Application data is not authorised for the exact version and binding", type: "error" },
			],
			branch,
			messages: [],
			errors: [],
		});
		other.unsubscribe();
		value.unsubscribe();
	});

	it.each([
		{ outcome: "resolved", failure: undefined },
		{ outcome: "rejected", failure: new Error("Late storage failure") },
	])("silently settles a $outcome app data projection after Pi reload", async ({ failure }) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { createProjector, entered, revoked, resume } = pauseInspectionProjection();
		const value = await fixture({ composition: { createProjector } });
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding } = await publishForInspection(host);
		const running = session.prompt(inspectionCommand(binding));
		let reload: Promise<unknown> = Promise.resolve();
		try {
			await expect(Promise.race([entered.then(() => "paused"), running.then(() => "finished")])).resolves.toBe(
				"paused",
			);
			reload = session.reload();
			await expect(Promise.race([revoked.then(() => "revoked"), reload.then(() => "reloaded")])).resolves.toBe(
				"revoked",
			);
		} finally {
			resume(failure);
			await Promise.all([running, reload]);
		}
		expect({ notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("drains artefact directory admission when app data inspection is revoked", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { inspection, artefactDirectoryIo, paused, resume, reads, drained } = pauseBindingDirectoryAdmission();
		const value = await fixture({ composition: { appDataInspection: { directoryIo: artefactDirectoryIo } } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const fence = join(root.paths.locks, "operations.lock");
		const running = inspection.run(true, () => session.prompt(inspectionCommand(binding)));
		let rebuilt = Promise.resolve();
		try {
			await expect(Promise.race([paused.promise.then(() => "paused"), running.then(() => "finished")])).resolves.toBe(
				"paused",
			);
			rebuilt = host.active().rebuild();
			expect(client.signal.aborted).toBe(false);
			expect(drained()).toBe(false);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
		} finally {
			resume.resolve();
			await Promise.all([running, rebuilt]);
		}
		await expect(root.locks.probe(fence)).resolves.toBe("free");
		expect({ reads, drained: drained(), notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			reads: [root.path, root.paths.artefacts],
			drained: true,
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("drains the binding advance query before releasing the fence on app data revocation", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { inspection, reading, resumeRead, closing, resumeClose, reads, drained } = pauseBindingRead(
			root,
			"advances",
		);
		const fence = join(root.paths.locks, "operations.lock");
		const running = inspection.run(true, () => session.prompt(inspectionCommand(binding)));
		let rebuilt = Promise.resolve();
		try {
			await expect(Promise.race([reading.promise.then(() => "reading"), running.then(() => "finished")])).resolves.toBe(
				"reading",
			);
			rebuilt = host.active().rebuild(true);
			expect(client.signal.aborted).toBe(true);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
			resumeRead.resolve();
			await expect(Promise.race([closing.promise.then(() => "closing"), running.then(() => "finished")])).resolves.toBe(
				"closing",
			);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
		} finally {
			resumeRead.resolve();
			resumeClose.resolve();
			await Promise.all([running, rebuilt]);
		}
		expect({ reads, drained }).toStrictEqual({ reads: ["advances"], drained: ["advances"] });
		await expect(root.locks.probe(fence)).resolves.toBe("free");
		expect({ notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("drains the initial projection version check under its fence on app data inspection revocation", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const fence = join(root.paths.locks, "operations.lock");
		const selection = pauseSelectionProof(root, "projection");
		const running = session.prompt(inspectionCommand(binding));
		let rebuilt = Promise.resolve();
		try {
			await expect(
				Promise.race([selection.checking.then(() => "checking"), running.then(() => "finished")]),
			).resolves.toBe("checking");
			rebuilt = host.active().rebuild();
			expect(client.signal.aborted).toBe(false);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
		} finally {
			selection.resume();
			await Promise.all([running, rebuilt]);
		}
		await expect(root.locks.probe(fence)).resolves.toBe("free");
		expect({ proofs: selection.proofs, notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			proofs: ["projection"],
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("drains the initial projection receipt batch on app data inspection revocation", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { inspection, reading, resumeRead, closing, resumeClose, reads, drained } = pauseBindingRead(
			root,
			"projection",
		);
		const fence = join(root.paths.locks, "operations.lock");
		const running = inspection.run(true, () => session.prompt(inspectionCommand(binding)));
		let rebuilt = Promise.resolve();
		try {
			await expect(Promise.race([reading.promise.then(() => "reading"), running.then(() => "finished")])).resolves.toBe(
				"reading",
			);
			rebuilt = host.active().rebuild();
			expect(client.signal.aborted).toBe(false);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
			resumeRead.resolve();
			await expect(Promise.race([closing.promise.then(() => "closing"), running.then(() => "finished")])).resolves.toBe(
				"closing",
			);
			await expect(root.locks.probe(fence)).resolves.toBe("held");
		} finally {
			resumeRead.resolve();
			resumeClose.resolve();
			await Promise.all([running, rebuilt]);
		}
		await expect(root.locks.probe(fence)).resolves.toBe("free");
		expect({ reads, drained, notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			reads: [["create", "publish"]],
			drained: [["create", "publish"]],
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("cancels a queued app data inspection on same-branch rebuild without aborting an in-flight client read", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const native = new KernelLocks();
		const beforeAcquire = new Map<string, (signal?: Readonly<AbortSignal>) => void | Promise<void>>();
		const locks: KernelLockProvider = {
			probe: (path) => native.probe(path),
			acquire: async (path, options) => {
				const pause = beforeAcquire.get(path);
				beforeAcquire.delete(path);
				await pause?.(options?.signal);
				return native.acquire(path, options);
			},
		};
		const value = await fixture({ storeOptions: { locks } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, version, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { artefactId } = binding;
		const dataPath = join(root.paths.locks, `app-data-${artefactId}.lock`);
		const held = await native.acquire(dataPath);
		const inspectionWait = Promise.withResolvers<Readonly<AbortSignal> | undefined>();
		const query = pauseVersionPage(root);
		beforeAcquire.set(dataPath, inspectionWait.resolve);
		const clientRead = client.versions({ artefactId });
		const clientOutcome = Promise.allSettled([clientRead]);
		const running = session.prompt(inspectionCommand(binding));
		try {
			await expect(Promise.race([query.entered.then(() => "waiting"), clientOutcome])).resolves.toBe("waiting");
			await expect(
				Promise.race([inspectionWait.promise.then(() => "waiting"), running.then(() => "finished")]),
			).resolves.toBe("waiting");
			const signal = await inspectionWait.promise;
			expect(signal?.aborted).toBe(false);
			await host.active().rebuild();
			expect({ inspection: signal?.aborted, client: client.signal.aborted }).toStrictEqual({
				inspection: true,
				client: false,
			});
			await running;
			await expect(native.probe(dataPath)).resolves.toBe("held");
		} finally {
			query.resume();
			await held.close();
			await Promise.all([running, clientOutcome]);
		}
		await expect(clientOutcome).resolves.toStrictEqual([{ status: "fulfilled", value: { items: [version] } }]);
		expect({ notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			notifications: [],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("silently settles rejected app data pre-read work after a same-branch rebuild", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { createProjector, entered, resume } = pauseInspectionProjection();
		const value = await fixture({ composition: { createProjector } });
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client } = await publishForInspection(host);
		const branch = structuredClone(session.sessionManager.getBranch());
		const running = session.prompt(inspectionCommand(binding));
		try {
			await expect(Promise.race([entered.then(() => "paused"), running.then(() => "finished")])).resolves.toBe(
				"paused",
			);
			await host.active().rebuild();
		} finally {
			resume(new Error("Late binding read failure"));
			await running;
		}
		expect({
			notifications,
			branch: session.sessionManager.getBranch(),
			aborted: client.signal.aborted,
			messages: value.messages,
			errors: host.errors,
		}).toStrictEqual({ notifications: [], branch, aborted: false, messages: [], errors: [] });
		value.unsubscribe();
	});

	it("reports a same-branch app data projection error as storage failure, not command usage", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding } = await publishForInspection(host);
		session.sessionManager.appendCustomEntry(PUBLICATION_REFERENCE_TYPE, {});
		await session.prompt(inspectionCommand(binding));
		expect({ notifications, messages: value.messages, errors: host.errors }).toStrictEqual({
			notifications: [{ message: "Application data could not be inspected.", type: "error" }],
			messages: [],
			errors: [],
		});
		value.unsubscribe();
	});

	it("shows local app data usage for a malformed selection immediately after a publication append", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const value = await fixture();
		const { host } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		await publishForInspection(host);
		const before = {
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
		};
		await session.prompt("/artefacts data {}");
		expect({ notifications, branch: session.sessionManager.getBranch(), appends: host.appendCalls }).toStrictEqual({
			notifications: [
				{
					message: "Use /artefacts data to choose an artefact on this branch.",
					type: "error",
				},
			],
			...before,
		});
		value.unsubscribe();
	});

	it.each(["json", "rpc", "print"] as const)("keeps app data commands out of %s output", async (mode) => {
		const value = await fixture({ mode });
		const { host } = value;
		const { session } = host.runtime;
		await session.prompt("/artefacts data {}");
		await session.prompt("/artefacts data-backup {}");
		await session.prompt("/artefacts data-remove {}");
		expect({ messages: value.messages, events: value.events, errors: host.errors }).toStrictEqual({
			messages: [],
			events: [],
			errors: [
				{ extensionPath: "command:artefacts", event: "command", error: "/artefacts data requires the native TUI." },
				{
					extensionPath: "command:artefacts",
					event: "command",
					error: "/artefacts data-backup requires the native TUI.",
				},
				{
					extensionPath: "command:artefacts",
					event: "command",
					error: "/artefacts data-remove requires the native TUI.",
				},
			],
		});
		value.unsubscribe();
	});

	it.each(inspectionDataStates)("hides app data after a branch change during release ($data)", async ({ prepare }) => {
		const fence = pauseAppDataFence("release");
		const value = await fixture({ storeOptions: { locks: fence.locks } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const anchor = session.sessionManager.appendCustomEntry("Before application data authoring", {});
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await prepare(root, binding);
		fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
		const eventsBeforeInspection = value.events.length;
		const running = session.prompt(inspectionCommand(binding));
		try {
			const state = await Promise.race([fence.paused.then(() => "released"), running.then(() => "finished")]);
			expect(state).toBe("released");
			session.sessionManager.branch(anchor);
		} finally {
			fence.resume();
			await running;
		}
		expect({
			notifications,
			messages: value.messages,
			events: value.events.slice(eventsBeforeInspection),
			errors: host.errors,
		}).toStrictEqual({ notifications: [], messages: [], events: [], errors: [] });
		value.unsubscribe();
	});
});
