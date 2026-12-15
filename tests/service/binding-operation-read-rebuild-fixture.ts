import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import { ownBindingCreate } from "../../src/domain/binding-create.ts";
import {
	bindingMutationRecordId,
	BINDING_MUTATION_REFERENCE_TYPE,
	readRegistryReference,
} from "../../src/pi/registry-reference.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import type { CommittedBindingOperation } from "../../src/service/binding-operation-reads.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLock, KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { registryFixture } from "../pi/publication-registry-fixture.ts";

export type ReaderFault = "run" | "close";

function readerFaultLocks(mode: ReaderFault, primary: Readonly<Error>, cleanup: Readonly<Error>) {
	const native = new KernelLocks();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const events: string[] = [];
	const held: KernelLock[] = [];
	let armed = false;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (!armed || !path.endsWith("/operations.lock")) {
				return lock;
			}
			armed = false;
			held.push(lock);
			async function closeNative(): Promise<void> {
				events.push("native-close-entered");
				entered.resolve();
				await release.promise;
				await lock.close();
				events.push("native-closed");
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => {
					if (mode === "run") {
						events.push("run-threw");
						throw errorCause(primary);
					}
					events.push("run-entered");
					return Promise.try(async () => {
						const [result] = await Promise.allSettled([Promise.try(() => lock.run(use, signal))]);
						await closeNative();
						if (result.status === "rejected") {
							throw errorCause(result.reason);
						}
						return result.value;
					});
				},
				close: () => {
					if (mode === "close") {
						events.push("close-threw");
						throw errorCause(cleanup);
					}
					return closeNative();
				},
			};
		},
	};
	return {
		locks,
		entered,
		release,
		events,
		arm() {
			events.length = 0;
			armed = true;
		},
		async drain() {
			release.resolve();
			await Promise.all(held.map((lock) => lock.close()));
		},
	};
}

export async function recordedCreateRebuildFixture(
	mode: ReaderFault,
	primary: Readonly<Error>,
	cleanup: Readonly<Error>,
) {
	const sdk = await registryFixture();
	const directory = await mkdtemp(join(tmpdir(), "artefacts-reader-rebuild-"));
	const fault = readerFaultLocks(mode, primary, cleanup);
	const root = await StoreRoot.open(join(directory, "store"), { locks: fault.locks });
	const shutdownEntered = Promise.withResolvers<void>();
	const input = {
		operationId: newOperationId(),
		origin: { sessionId: sdk.manager.getSessionId(), consumerId: "reader-rebuild", anchorEntryId: sdk.anchor },
		workspaceId: "workspace",
		request: { format: "html", title: "Title", description: "Description", feedback: "consumer" },
	} as const;
	const owned = ownBindingCreate(input, root.identity.storageId);
	const created = await root.run((scope) =>
		new BindingCreates(root, {
			validate: (origin) =>
				origin.sessionId === sdk.manager.getSessionId() &&
				sdk.manager.getBranch().some((entry) => entry.id === origin.anchorEntryId),
			consume: () => {},
		}).create(input, scope),
	);
	const reference = {
		schemaVersion: 1,
		kind: "create",
		operation: owned.operation,
		recordId: bindingMutationRecordId("create", owned.operation),
	};
	sdk.original.pi.appendEntry(BINDING_MUTATION_REFERENCE_TYPE, reference);
	const expected: CommittedBindingOperation = {
		kind: "create",
		operation: owned.operation,
		origin: owned.origin,
		requestDigest: owned.requestDigest,
		successorBinding: created.binding,
		initialArtefact: created.initialArtefact,
	};
	const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
	let readFaultArmed = false;
	const reader = new BindingOperationReads(
		root,
		new Publications(root, { eligible: () => false, validate: (): undefined => {}, consume: () => {} }),
		undefined,
		{
			readBatch: (operations, scope) => {
				if (readFaultArmed) {
					readFaultArmed = false;
					fault.events.push("read-failed");
					return Promise.reject(errorCause(primary));
				}
				return namespace.readBatch(operations, scope);
			},
		},
	);
	const state: { outcome?: PromiseSettledResult<CommittedBindingOperation> } = {};
	sdk.original.pi.on("session_start", async (_event, ctx) => {
		const entry = ctx.sessionManager
			.getBranch()
			.find((candidate) => candidate.type === "custom" && candidate.customType === BINDING_MUTATION_REFERENCE_TYPE);
		assert.ok(entry?.type === "custom");
		const recorded = readRegistryReference(BINDING_MUTATION_REFERENCE_TYPE, entry.data);
		[state.outcome] = await Promise.allSettled([
			root.run(
				(scope) => reader.read({ kind: recorded.kind, operation: recorded.operation }, scope),
				sdk.original.lifetime.signal,
			),
		]);
		fault.events.push("rebuild-settled");
	});
	sdk.original.pi.on("session_shutdown", async () => {
		fault.events.push("shutdown-entered");
		shutdownEntered.resolve();
		await root.close();
		fault.events.push("lease-closed");
	});
	return {
		sdk,
		root,
		fault: {
			...fault,
			arm() {
				fault.arm();
				readFaultArmed = mode === "close";
			},
		},
		expected,
		shutdownEntered,
		async rebuild() {
			await sdk.runtime.session.bindExtensions({ mode: "print" });
			assert.ok(state.outcome);
			return state.outcome;
		},
		async close() {
			await fault.drain();
			await sdk.close();
			await root.close();
			await rm(directory, { recursive: true, force: true });
		},
	};
}
