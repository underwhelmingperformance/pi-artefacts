/// <reference lib="esnext.error" />

import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { AttachmentOrigin } from "../../src/domain/reference-attachment.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { LeaseClosedError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { commitStage, interruptedReservation } from "./binding-create-fixtures.ts";
import { attachmentInput, attachmentRecord, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type Poison = "sentinel" | "original" | "revoked";
type OriginPhase = "admission" | "reserved";
type Invocation = "awaited" | "detached";

function poisonedNativeError(poison: Poison) {
	const failure = new Error("Native failure with a poisoned prototype");
	const sentinel = new Error("Prototype trap sentinel");
	const prototype = Proxy.revocable(Error.prototype, {
		getPrototypeOf: () => {
			if (poison === "original") {
				throw failure;
			}
			Error.captureStackTrace(sentinel);
			throw sentinel;
		},
	});
	Object.setPrototypeOf(failure, prototype.proxy);
	if (poison === "revoked") {
		prototype.revoke();
	}
	return { failure, sentinel };
}

async function captureFailure(pending: Promise<unknown>): Promise<{ readonly failure: unknown }> {
	try {
		await pending;
	} catch (error) {
		// Boxing avoids promise resolution reading a poisoned inherited then property.
		return { failure: error };
	}
	throw new Error("Expected the original failure");
}

async function prepareOrigin(root: StoreRoot, input: unknown, phase: OriginPhase): Promise<void> {
	if (phase === "reserved") {
		const { failure: error } = await captureFailure(
			root.run((scope) =>
				new ReferenceAttachments(root, new AttachmentProtocol(), { recordIo: interruptedReservation() }).attach(
					input,
					scope,
				),
			),
		);
		if (!Error.isError(error) || !(error instanceof AtomicFileError)) {
			throw new Error("Expected an interrupted reservation", { cause: error });
		}
	}
}

function invoke(
	root: StoreRoot,
	attachments: ReferenceAttachments,
	input: unknown,
	mode: Invocation,
): Promise<unknown> {
	if (mode === "awaited") {
		return root.run((scope) => attachments.attach(input, scope));
	}
	return root.run((scope) => {
		void attachments.attach(input, scope);
		return Promise.resolve("callback returned");
	});
}

function atomicFailure(value: unknown): AtomicFileError | undefined {
	if (!Error.isError(value)) {
		return undefined;
	}
	try {
		return value instanceof AtomicFileError ? value : undefined;
	} catch {
		return undefined;
	}
}

function atomicFailureFacts(value: unknown, original: Readonly<Error>, sentinel: Readonly<Error>) {
	const atomic = atomicFailure(value);
	return {
		native: Error.isError(value),
		atomic: atomic !== undefined,
		kind: atomic?.kind,
		retainsOriginal: atomic?.cause === original,
		returnsSentinel: value === sentinel,
	};
}

async function commitOutcome(pending: Promise<unknown>, original: Readonly<Error>, sentinel: Readonly<Error>) {
	try {
		return { status: "fulfilled", value: await pending };
	} catch (error) {
		return {
			status: "rejected",
			native: Error.isError(error),
			retainsOriginal: error === original,
			returnsSentinel: error === sentinel,
		};
	}
}

function successfulClose(): Promise<void> {
	return Promise.resolve();
}

function closingNamespaceLocks(root: StoreRoot, afterClose: () => Promise<void>): KernelLockProvider {
	const target = join(root.paths.locks, "operations.lock");
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== target) {
				return lock;
			}
			return {
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					await afterClose();
				},
			};
		},
	};
}

function combinedFailureFacts(
	value: unknown,
	original: Readonly<Error>,
	release: Readonly<Error>,
	sentinel: Readonly<Error>,
) {
	const aggregate = aggregateFailure(value);
	const errors: readonly unknown[] = aggregate?.errors ?? [];
	return {
		native: Error.isError(value),
		aggregate: aggregate !== undefined,
		name: aggregate?.name,
		message: aggregate?.message,
		causeIsOriginal: aggregate?.cause === original,
		causeIsNative: Error.isError(aggregate?.cause),
		errors: errors.map((error) => ({
			native: Error.isError(error),
			original: error === original,
			release: error === release,
		})),
		returnsOriginal: value === original,
		returnsSentinel: value === sentinel,
	};
}

function aggregateFailure(value: unknown): AggregateError | undefined {
	if (!Error.isError(value)) {
		return undefined;
	}
	try {
		return value instanceof AggregateError ? value : undefined;
	} catch {
		return undefined;
	}
}

function failureDiagnostic(value: unknown, original: Readonly<Error>): string | undefined {
	if (value === original || !Error.isError(value)) {
		return undefined;
	}
	try {
		return value.stack;
	} catch {
		return undefined;
	}
}

function withFailureDiagnostic(value: unknown, original: Readonly<Error>, assertion: () => void): void {
	try {
		assertion();
	} catch (error) {
		const diagnostic = failureDiagnostic(value, original);
		if (Error.isError(error) && diagnostic !== undefined) {
			error.stack = `${error.stack}\nObserved failure:\n${diagnostic}`;
		}
		throw error;
	}
}

class PoisonedOriginGate extends AttachmentProtocol {
	failure?: Error;
	override validate(origin: AttachmentOrigin): boolean {
		if (this.failure) {
			throw this.failure;
		}
		return super.validate(origin);
	}
}

describe("reference attachment genuine native poisoned errors", () => {
	it.each<Poison>(["sentinel", "original", "revoked"])(
		"does not refresh a deferred local origin after an unrelated native %s close failure",
		async (poison) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const { failure, sentinel } = poisonedNativeError(poison);
				const staged = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const gate = new AttachmentProtocol();
				let closeNamespace = successfulClose;
				let refreshes = 0;
				const admitted = await StoreRoot.open(root.path, {
					locks: closingNamespaceLocks(root, () => closeNamespace()),
				});
				const pending = admitted.run((scope) =>
					new ReferenceAttachments(
						admitted,
						{
							validate: (origin) => gate.validate(origin),
							refresh: () => {
								refreshes += 1;
								return Promise.resolve(false);
							},
							consume: (origin, result) => {
								gate.consume(origin, result);
							},
						},
						{ recordIo: commitStage(staged.resolve, release.promise) },
					).attachRecord(input, scope),
				);
				void Promise.allSettled([pending]);
				try {
					await staged.promise;
					const reserved = await attachmentRecord(root, input);
					gate.active = false;
					closeNamespace = () => Promise.reject(failure);
					release.resolve();
					const { failure: caught } = await captureFailure(pending);
					expect({
						retainsOriginal: caught === failure,
						returnsSentinel: caught === sentinel,
						refreshes,
						record: await attachmentRecord(root, input),
						consumed: gate.consumed,
						namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
						operation: await root.locks.probe(root.operationPaths(reserved.operation).lock),
					}).toStrictEqual({
						retainsOriginal: true,
						returnsSentinel: false,
						refreshes: 0,
						record: reserved,
						consumed: [],
						namespace: "free",
						operation: "free",
					});
				} finally {
					release.resolve();
					await Promise.allSettled([pending]);
					await admitted.close();
				}
			});
		},
	);

	it.each([
		{ poison: "sentinel", mode: "awaited" },
		{ poison: "sentinel", mode: "detached" },
		{ poison: "original", mode: "awaited" },
		{ poison: "original", mode: "detached" },
		{ poison: "revoked", mode: "awaited" },
		{ poison: "revoked", mode: "detached" },
	] as const)(
		"retains the complete native $poison gate and namespace-close aggregate for $mode work",
		async ({ poison, mode }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const { failure, sentinel } = poisonedNativeError(poison);
				expect(Error.isError(failure)).toBe(true);
				const releaseFailure = new Error("Namespace close reported failure", { cause: new Error("Descriptor closed") });
				const namespaceClosed = Promise.withResolvers<void>();
				const releaseClose = Promise.withResolvers<void>();
				const admitted = await StoreRoot.open(root.path, {
					locks: closingNamespaceLocks(root, async () => {
						namespaceClosed.resolve();
						await releaseClose.promise;
						throw releaseFailure;
					}),
				});
				const gate = new AttachmentProtocol();
				const attachments = new ReferenceAttachments(admitted, {
					validate: () => {
						throw failure;
					},
					consume: (origin, result) => {
						gate.consume(origin, result);
					},
				});
				const pending = invoke(admitted, attachments, input, mode);
				void Promise.allSettled([pending]);
				let runtimeClosed = false;
				try {
					await namespaceClosed.promise;
					const closing = admitted.close().finally(() => {
						runtimeClosed = true;
					});
					void Promise.allSettled([closing]);
					await expect(admitted.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
					const during = {
						namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
						runtimeClosed,
					};
					releaseClose.resolve();
					const { failure: caught } = await captureFailure(pending);
					await closing;
					const result = {
						failure: combinedFailureFacts(caught, failure, releaseFailure, sentinel),
						during,
						runtimeClosed,
						namespace: await root.locks.probe(join(root.paths.locks, "operations.lock")),
						drafts: await readdir(root.paths.drafts),
						consumed: gate.consumed,
					};
					withFailureDiagnostic(caught, failure, () => {
						expect(result).toStrictEqual({
							failure: {
								native: true,
								aggregate: true,
								name: "AggregateError",
								message: "Reference attachment and lock release failed",
								causeIsOriginal: true,
								causeIsNative: true,
								errors: [
									{ native: true, original: true, release: false },
									{ native: true, original: false, release: true },
								],
								returnsOriginal: false,
								returnsSentinel: false,
							},
							during: { namespace: "free", runtimeClosed: false },
							runtimeClosed: true,
							namespace: "free",
							drafts: [],
							consumed: [],
						});
					});
				} finally {
					releaseClose.resolve();
					await Promise.allSettled([pending]);
					await admitted.close();
				}
			});
		},
	);

	it.each([
		{ phase: "admission", mode: "awaited", poison: "sentinel" },
		{ phase: "admission", mode: "detached", poison: "sentinel" },
		{ phase: "admission", mode: "awaited", poison: "original" },
		{ phase: "admission", mode: "detached", poison: "original" },
		{ phase: "admission", mode: "awaited", poison: "revoked" },
		{ phase: "admission", mode: "detached", poison: "revoked" },
		{ phase: "reserved", mode: "awaited", poison: "sentinel" },
		{ phase: "reserved", mode: "detached", poison: "sentinel" },
		{ phase: "reserved", mode: "awaited", poison: "original" },
		{ phase: "reserved", mode: "detached", poison: "original" },
		{ phase: "reserved", mode: "awaited", poison: "revoked" },
		{ phase: "reserved", mode: "detached", poison: "revoked" },
	] as const)(
		"retains the native $poison error at $phase validation for $mode work",
		async ({ phase, mode, poison }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				await prepareOrigin(root, input, phase);
				const before = await readdir(root.paths.operations);
				const { failure, sentinel } = poisonedNativeError(poison);
				expect(Error.isError(failure)).toBe(true);
				const gate = new AttachmentProtocol();
				const attachments = new ReferenceAttachments(root, {
					validate: () => {
						throw failure;
					},
					consume: (origin, result) => {
						gate.consume(origin, result);
					},
				});
				const { failure: caught } = await captureFailure(invoke(root, attachments, input, mode));
				const after = await readdir(root.paths.operations);
				expect({
					native: Error.isError(caught),
					retainsOriginal: caught === failure,
					returnsSentinel: caught === sentinel,
					operations: after.toSorted(),
					drafts: await readdir(root.paths.drafts),
					consumed: gate.consumed,
				}).toStrictEqual({
					native: true,
					retainsOriginal: true,
					returnsSentinel: false,
					operations: before.toSorted(),
					drafts: [],
					consumed: [],
				});
			});
		},
	);

	it.each([
		{ phase: "origin", poison: "sentinel" },
		{ phase: "origin", poison: "original" },
		{ phase: "origin", poison: "revoked" },
		{ phase: "before-rename", poison: "sentinel" },
		{ phase: "before-rename", poison: "original" },
		{ phase: "before-rename", poison: "revoked" },
	] as const)(
		"cleans staged metadata and retains the native $poison cause at final $phase failure",
		async ({ phase, poison }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const { failure, sentinel } = poisonedNativeError(poison);
				expect(Error.isError(failure)).toBe(true);
				const staged = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const gate = new PoisonedOriginGate();
				const actions = {
					origin: {
						rename: nodeAtomicMetadataIo.rename,
						change: () => {
							gate.failure = failure;
						},
					},
					"before-rename": {
						rename: () => {
							throw failure;
						},
						change: () => {},
					},
				};
				const pending = root.run((scope) =>
					new ReferenceAttachments(root, gate, {
						recordIo: commitStage(staged.resolve, release.promise),
						rename: actions[phase].rename,
					}).attach(input, scope),
				);
				void Promise.allSettled([pending]);
				await staged.promise;
				const reserved = await attachmentRecord(root, input);
				actions[phase].change();
				release.resolve();
				const { failure: caught } = await captureFailure(pending);
				const names = await readdir(root.paths.operations);
				expect({
					failure: atomicFailureFacts(caught, failure, sentinel),
					record: await attachmentRecord(root, input),
					temporary: names.filter((name) => name.startsWith(".atomic-")),
					consumed: gate.consumed,
				}).toStrictEqual({
					failure: { native: true, atomic: true, kind: "io", retainsOriginal: true, returnsSentinel: false },
					record: reserved,
					temporary: [],
					consumed: [],
				});
			});
		},
	);

	it.each([
		{ poison: "sentinel", mode: "awaited" },
		{ poison: "sentinel", mode: "detached" },
		{ poison: "original", mode: "awaited" },
		{ poison: "original", mode: "detached" },
		{ poison: "revoked", mode: "awaited" },
		{ poison: "revoked", mode: "detached" },
	] as const)(
		"returns the actual commit after a native $poison rename error for $mode work",
		async ({ poison, mode }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const { failure, sentinel } = poisonedNativeError(poison);
				expect(Error.isError(failure)).toBe(true);
				const gate = new AttachmentProtocol();
				const outcome = await commitOutcome(
					invoke(
						root,
						new ReferenceAttachments(root, gate, {
							rename: (from, to) => {
								nodeAtomicMetadataIo.rename(from, to);
								throw failure;
							},
						}),
						input,
						mode,
					),
					failure,
					sentinel,
				);
				const record = await attachmentRecord(root, input);
				const outputs = { awaited: record.result, detached: "callback returned" };
				expect({ outcome, state: record.state, consumed: gate.consumed }).toStrictEqual({
					outcome: { status: "fulfilled", value: outputs[mode] },
					state: "committed",
					consumed: [{ origin: input.origin, result: record.result }],
				});
			});
		},
	);
});
