import { onTestFinished, vi } from "vitest";

import type { BindingSnapshot } from "../../src/api/types.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import { loadOfflineLibraries } from "../../src/offline-libraries/catalogue.ts";
import type { PiAuthoringComposition } from "../../src/pi/authoring-runtime.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import type { AuthoringContext, OperationPageContext } from "../../src/service/authoring-service.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { nodeKernelLockIo } from "../../src/storage/kernel-lock-io.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { publicationInput, PublicationProtocol } from "../storage/publication-fixtures.ts";
import { namespaceCloseBarrier } from "./authoring-runtime-review-fixture.ts";

function recoveryPageAdmission() {
	const admission: { signal?: Readonly<AbortSignal> } = {};
	const composition: PiAuthoringComposition = {
		createService: (root, options) =>
			new (class extends AuthoringService {
				override bindingsPage(context: AuthoringContext & { readonly recoveryClientId: string }, input?: unknown) {
					({ signal: admission.signal } = context);
					return super.bindingsPage(context, input);
				}

				override operationsPage(context: OperationPageContext, input?: unknown) {
					({ signal: admission.signal } = context);
					return super.operationsPage(context, input);
				}
			})(root, { loadLibraries: loadOfflineLibraries, ...options }),
	};
	return {
		composition,
		includes: (candidate: Readonly<AbortSignal> | undefined) =>
			candidate !== undefined && candidate === admission.signal,
	};
}

function recoveryBarrier() {
	return {
		entered: Promise.withResolvers<void>(),
		release: Promise.withResolvers<void>(),
	};
}

export function recoveryPageCloseBarrier() {
	const admission = recoveryPageAdmission();
	return { ...namespaceCloseBarrier(1, admission.includes), composition: admission.composition };
}

export function namespaceAdmissionBarrier() {
	const barrier = recoveryBarrier();
	const admission = recoveryPageAdmission();
	const native = new KernelLocks();
	const delayed = new KernelLocks(undefined, undefined, {
		...nodeKernelLockIo,
		open: async (path, flags, mode) => {
			const handle = await nodeKernelLockIo.open(path, flags, mode);
			barrier.entered.resolve();
			await barrier.release.promise;
			return handle;
		},
	});
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: (path, options) =>
			(path.endsWith("/operations.lock") && admission.includes(options?.signal) ? delayed : native).acquire(
				path,
				options,
			),
	};
	return { ...barrier, locks, composition: admission.composition };
}

export function afterBindingQuery(root: StoreRoot, action: () => void) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const changes = queries.bindingChanges.bind(queries);
		queries.bindingChanges = async (...args) => {
			spy.mockRestore();
			const page = await changes(...args);
			action();
			return page;
		};
		return queries;
	});
}

export function publicationEvidenceCancellation() {
	const admission = recoveryPageAdmission();
	const barrier = recoveryBarrier();
	const inspected: (CommittedPublication | BindingSnapshot)[] = [];
	return {
		...barrier,
		composition: admission.composition,
		inspected,
		arm: (root: StoreRoot, phase: "receipts" | "anchors" | "projection" = "receipts") => {
			const publications = root.publications.bind(root);
			const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
				const queries = publications(scope);
				if (!admission.includes(scope.signal)) {
					return queries;
				}
				if (phase === "projection") {
					const records = queries.readBatch.bind(queries);
					queries.readBatch = async (...args) => {
						spy.mockRestore();
						const batch = await records(...args);
						barrier.entered.resolve();
						await barrier.release.promise;
						return batch;
					};
					return queries;
				}
				if (phase === "anchors") {
					const anchors = queries.recoveryAnchors.bind(queries);
					queries.recoveryAnchors = async (...args) => {
						spy.mockRestore();
						const matches = await anchors(...args);
						barrier.entered.resolve();
						await barrier.release.promise;
						return matches;
					};
					return queries;
				}
				const receipts = queries.recoveryReceipts.bind(queries);
				queries.recoveryReceipts = async (...args) => {
					spy.mockRestore();
					const page = await receipts(...args);
					for (const record of page.items) {
						if (record.kind === "publish" && record.state === "committed") {
							inspected.push(record.result);
						}
					}
					barrier.entered.resolve();
					await barrier.release.promise;
					return page;
				};
				const bindingChanges = queries.bindingChanges.bind(queries);
				queries.bindingChanges = async (...args) => {
					spy.mockRestore();
					const page = await bindingChanges(...args);
					for (const change of page.items) {
						if (change.kind === "publish") {
							inspected.push(change.binding);
						}
					}
					barrier.entered.resolve();
					await barrier.release.promise;
					return page;
				};
				return queries;
			});
			onTestFinished(() => {
				spy.mockRestore();
			});
		},
	};
}

export function namespaceFailureBarrier(primary: Readonly<Error>, cleanup?: Readonly<Error>) {
	const barrier = recoveryBarrier();
	const native = new KernelLocks();
	const admission = recoveryPageAdmission();
	let armed = false;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			let failClose = false;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (armed && path.endsWith("/operations.lock") && admission.includes(scope.signal)) {
							armed = false;
							failClose = true;
							barrier.entered.resolve();
							await barrier.release.promise;
							throw errorCause(primary);
						}
						return use(scope);
					}, signal),
				close: async () => {
					await lock.close();
					if (failClose && cleanup) {
						throw errorCause(cleanup);
					}
				},
			};
		},
	};
	return {
		...barrier,
		locks,
		composition: admission.composition,
		arm: () => {
			armed = true;
		},
	};
}

export function publishRecoveryEvidence(root: StoreRoot, sessionId: string, anchorEntryId: string) {
	const input = publicationInput();
	const protocol = new PublicationProtocol();
	protocol.anchor = anchorEntryId;
	protocol.binding = {
		...protocol.binding,
		feedback: { kind: "consumer", sessionId, bindingId: protocol.binding.id, consumerId: "recovery" },
	};
	return root.run((scope) =>
		new Publications(root, protocol).publish(
			{
				...input,
				origin: { ...input.origin, sessionId, consumerId: "recovery", anchorEntryId },
				initialArtefact: { ...input.initialArtefact, sessionId },
			},
			scope,
		),
	);
}
