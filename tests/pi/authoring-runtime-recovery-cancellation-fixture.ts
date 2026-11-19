import { loadOfflineLibraries } from "../../src/offline-libraries/catalogue.ts";
import type { PiAuthoringComposition } from "../../src/pi/authoring-runtime.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import type { AuthoringContext } from "../../src/service/authoring-service.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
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

				override operationsPage(context: AuthoringContext & { readonly recoveryClientId: string }, input?: unknown) {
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

/** Cancels after the page guard, so real journal/manifest evidence observes the aborted admission. */
export function publicationEvidenceCancellation(action: "bindings" | "operations") {
	const barrier = recoveryBarrier();
	const native = new KernelLocks();
	const cancellation: { pending?: () => void } = {};
	const admission: { signal?: Readonly<AbortSignal> } = {};
	let projected = false;
	let inspecting = false;
	const nativeFailure: { error?: Error } = {};
	const cancel = () => {
		const { pending } = cancellation;
		delete cancellation.pending;
		pending?.();
	};
	const composition: PiAuthoringComposition = {
		createService: (root, options) =>
			new (class extends AuthoringService {
				override bindingsPage(context: AuthoringContext & { readonly recoveryClientId: string }, input?: unknown) {
					({ signal: admission.signal } = context);
					return super.bindingsPage(
						{
							...context,
							bindings: async (scope) => {
								const result = await context.bindings(scope);
								projected = true;
								return result;
							},
						},
						input,
					);
				}
				override operationsPage(context: AuthoringContext & { readonly recoveryClientId: string }, input?: unknown) {
					({ signal: admission.signal } = context);
					return super.operationsPage(
						{
							...context,
							requireAdmission: () => {
								context.requireAdmission?.();
								if (inspecting && cancellation.pending) {
									// Let the synchronous page guard finish before cancellation reaches native evidence.
									queueMicrotask(cancel);
								}
							},
						},
						input,
					);
				}
			})(root, { loadLibraries: loadOfflineLibraries, ...options }),
	};
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			let target = false;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (
							cancellation.pending &&
							scope.signal !== undefined &&
							admission.signal === scope.signal &&
							path.endsWith("/operations.lock") &&
							(action === "operations" || projected)
						) {
							target = true;
							inspecting = true;
							if (action === "bindings") {
								cancel();
							}
						}
						const [outcome] = await Promise.allSettled([use(scope)]);
						if (outcome.status === "rejected") {
							if (target) {
								nativeFailure.error = errorCause(outcome.reason);
							}
							throw errorCause(outcome.reason);
						}
						return outcome.value;
					}, signal),
				close: async () => {
					await lock.close();
					if (target) {
						barrier.entered.resolve();
						await barrier.release.promise;
					}
				},
			};
		},
	};
	return {
		...barrier,
		composition,
		locks,
		nativeFailure: () => nativeFailure.error,
		arm: (pending: () => void) => {
			cancellation.pending = pending;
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

export function interruptedPublicationJournal() {
	let committed = false;
	let interruptedWrites = 0;
	return {
		interruptedWrites: () => interruptedWrites,
		options: {
			rename: (source: string, destination: string) => {
				nodeAtomicMetadataIo.rename(source, destination);
				committed = true;
			},
			recordIo: {
				...nodeAtomicFileIo,
				rename: (source: string, destination: string) => {
					if (committed) {
						interruptedWrites += 1;
						throw new Error("Journal completion interrupted after manifest commitment");
					}
					return nodeAtomicFileIo.rename(source, destination);
				},
			},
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
