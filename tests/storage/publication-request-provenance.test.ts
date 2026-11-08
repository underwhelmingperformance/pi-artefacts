import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { Generation } from "../../src/api/types.ts";
import {
	decodePublicationRecord,
	ownPublication,
	PublicationConflictError,
	PublicationFailedError,
} from "../../src/domain/publication.ts";
import type { CommittedPublication, PublicationRecord } from "../../src/domain/publication.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	nextPublication,
	publicationInput,
	PublicationProtocol,
	RecordingPublicationProtocol,
} from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function rejected(pending: Promise<unknown>): Promise<{ readonly error: Error }> {
	const [outcome] = await Promise.allSettled([pending]);
	if (outcome.status !== "rejected" || !Error.isError(outcome.reason)) {
		throw new Error("Expected rejected publication");
	}
	return { error: outcome.reason };
}

async function readRecord(root: StoreRoot, input: ReturnType<typeof publicationInput>): Promise<PublicationRecord> {
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
	return decodePublicationRecord(raw, owned.operation, root.modelLimits);
}

function otherGeneration(original: Generation): Generation {
	const first = "generation_22222222-2222-4222-8222-222222222222";
	const parsed = parseIdentifier(
		"generation",
		original === first ? "generation_33333333-3333-4333-8333-333333333333" : first,
	);
	if (!parsed.ok) {
		throw new Error("Invalid fixture generation");
	}
	return parsed.value;
}

function replacementRecord(
	root: StoreRoot,
	input: ReturnType<typeof publicationInput>,
	record: PublicationRecord,
	kind: string,
): PublicationRecord {
	let value: PublicationRecord = record;
	if (kind === "digest") {
		const request = { ...input, request: { ...input.request, versionDescription: "Different request" } };
		const owned = ownPublication(request, root.identity.storageId, root.modelLimits);
		value = {
			...record,
			requestDigest: owned.requestDigest,
			result: {
				...record.result,
				version: { ...record.result.version, versionDescription: request.request.versionDescription },
			},
		};
	} else if (kind === "timestamp") {
		value = {
			...record,
			result: { ...record.result, version: { ...record.result.version, createdAt: "2026-01-01T00:00:00.000Z" } },
		};
	} else if (kind === "successor") {
		value = {
			...record,
			result: {
				...record.result,
				successorBinding: {
					...record.result.successorBinding,
					generation: otherGeneration(record.result.successorBinding.generation),
				},
			},
		};
	} else if (kind === "origin") {
		value = { ...record, origin: { ...record.origin, anchorEntryId: "another-admission" } };
	} else if (kind === "binding") {
		const generation = otherGeneration(record.result.successorBinding.generation);
		value = {
			...record,
			origin: { ...record.origin, bindingGeneration: generation },
			binding: { ...record.binding, generation },
		};
	} else {
		if (!record.initialArtefact) {
			throw new Error("Expected first-publication metadata");
		}
		value = { ...record, initialArtefact: { ...record.initialArtefact, description: "Different original metadata" } };
	}
	return decodePublicationRecord(value, record.operation, root.modelLimits);
}

function pauseOperation(
	root: StoreRoot,
	target: string,
	entered: () => void,
	release: Promise<void>,
): KernelLockProvider {
	let paused = false;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === target && !paused) {
				paused = true;
				entered();
				await release;
			}
			return root.locks.acquire(path, options);
		},
	};
}

async function replacementEvidence(
	root: StoreRoot,
	kind: string,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const admitted = await StoreRoot.open(root.path, {
		locks: pauseOperation(root, paths.lock, entered.resolve, release.promise),
	});
	const replay: { pending?: Promise<CommittedPublication> } = {};
	const drained = admitted.run<CommittedPublication | void>((scope) => {
		replay.pending = new Publications(admitted, gate, { now: () => new Date("2026-11-08T00:00:00.000Z") }).publish(
			input,
			scope,
		);
		return detached ? Promise.resolve() : replay.pending;
	});
	void Promise.allSettled([drained]);
	try {
		await entered.promise;
		const original = await readRecord(root, input);
		const replacement = replacementRecord(root, input, original, kind);
		const text = JSON.stringify(replacement);
		await writeFile(paths.record, text);
		release.resolve();
		const { error } = await rejected(drained);
		if (!replay.pending) {
			throw new Error("Expected publication admission");
		}
		const { error: publication } = await rejected(replay.pending);
		const names = await readdir(root.artefactPaths(original.binding.artefactId).directory);
		return {
			actual: {
				sameFailure: error === publication,
				conflict: error instanceof PublicationConflictError,
				kind: error instanceof PublicationConflictError ? error.kind : undefined,
				record: await readFile(paths.record, "utf8"),
				manifest: names.includes("manifest.json"),
				consumed: gate.consumed,
			},
			expected: { sameFailure: true, conflict: true, kind: "operation", record: text, manifest: false, consumed: [] },
		};
	} finally {
		release.resolve();
		await Promise.allSettled([drained]);
		await admitted.close();
	}
}

async function progressEvidence(
	root: StoreRoot,
	progress: string,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const gate = new RecordingPublicationProtocol();
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const admitted = await StoreRoot.open(root.path, {
		locks: pauseOperation(root, paths.lock, entered.resolve, release.promise),
	});
	const replay: { pending?: Promise<CommittedPublication> } = {};
	const drained = admitted.run<CommittedPublication | void>((scope) => {
		replay.pending = new Publications(admitted, gate).publish(input, scope);
		return detached ? Promise.resolve() : replay.pending;
	});
	void Promise.allSettled([drained]);
	try {
		await entered.promise;
		const original = await readRecord(root, input);
		const publisher = new Publications(root, gate);
		if (progress === "failed") {
			await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(publicationInput(), scope));
			await rejected(root.run((scope) => publisher.publish(input, scope)));
		} else {
			await root.run((scope) => publisher.publish(input, scope));
			if (progress === "registry") {
				gate.transition = false;
				await root.run((scope) =>
					publisher.reconcile({ sessionId: "session", consumerId: "consumer" }, input.operationId, scope),
				);
			}
		}
		const advanced = await readRecord(root, input);
		release.resolve();
		const [outcome] = await Promise.allSettled([drained]);
		if (!replay.pending) {
			throw new Error("Expected publication admission");
		}
		const [publication] = await Promise.allSettled([replay.pending]);
		const failed = advanced.state === "failed";
		const reason = failed ? new PublicationFailedError(advanced.failure) : undefined;
		return {
			actual: { outcome, publication, result: advanced.result, record: await readRecord(root, input) },
			expected: {
				outcome: failed
					? { status: "rejected", reason }
					: { status: "fulfilled", value: detached ? undefined : original.result },
				publication: failed ? { status: "rejected", reason } : { status: "fulfilled", value: original.result },
				result: original.result,
				record: advanced,
			},
		};
	} finally {
		release.resolve();
		await Promise.allSettled([drained]);
		await admitted.close();
	}
}

async function retainedHeadEvidence(
	root: StoreRoot,
	target: string,
	detached: boolean,
	substituteRead: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const gate = new PublicationProtocol();
	const firstInput = publicationInput();
	const first = await root.run((scope) => new Publications(root, gate).publish(firstInput, scope));
	const stale = nextPublication(publicationInput(), first);
	const { base_version: _base, ...request } = stale.request;
	const { error: retained } = await rejected(
		root.run((scope) => new Publications(root, gate).publish({ ...stale, request }, scope)),
	);
	const next = nextPublication(publicationInput(), first);
	const owned = ownPublication(next, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	let insideBinding = false;
	let faults = 0;
	let before = "";
	let replacement: Uint8Array | undefined = undefined;
	let substitutions = 0;
	const recordIo: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if (path !== paths.record || replacement === undefined) {
				return handle;
			}
			const data = replacement;
			replacement = undefined;
			substitutions += 1;
			return {
				stat: () => handle.stat(),
				read: (buffer, offset, length, position) => {
					const bytesRead = Math.max(0, Math.min(length, buffer.byteLength - offset, data.byteLength - position));
					buffer.set(data.subarray(position, position + bytesRead), offset);
					return Promise.resolve({ bytesRead });
				},
				write: (buffer, offset, length, position) => handle.write(buffer, offset, length, position),
				close: () => handle.close(),
			};
		},
	};
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const binding = path === join(root.paths.locks, `binding-${gate.binding.id}.lock`);
			const finalArtefact = insideBinding && path === root.artefactPaths(gate.binding.artefactId).lock;
			if (faults === 0 && ((target === "binding" && binding) || (target === "artefact" && finalArtefact))) {
				faults += 1;
				before = await readFile(paths.record, "utf8");
				if (substituteRead) {
					const raw: unknown = JSON.parse(before);
					const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
					const other = { ...record, requestDigest: "f".repeat(64) };
					replacement = new TextEncoder().encode(JSON.stringify(other));
					if (replacement.byteLength !== new TextEncoder().encode(before).byteLength) {
						throw new Error("Expected same-width operation substitution");
					}
				}
				throw retained;
			}
			const lock = await root.locks.acquire(path, options);
			return {
				...lock,
				close: () => lock.close(),
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (binding) {
							insideBinding = true;
						}
						try {
							return await use(scope);
						} finally {
							if (binding) {
								insideBinding = false;
							}
						}
					}, signal),
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const replay: { pending?: Promise<CommittedPublication> } = {};
	try {
		const { error: drained } = await rejected(
			admitted.run<CommittedPublication | void>((scope) => {
				replay.pending = new Publications(admitted, gate, { recordIo }).publish(next, scope);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected publication admission");
		}
		const { error: publication } = await rejected(replay.pending);
		const after = await readFile(paths.record, "utf8");
		const record = await readRecord(root, next);
		const retry = substituteRead
			? undefined
			: await admitted.run((scope) =>
					new Publications(admitted, gate, {
						now: () => {
							throw new Error("Retry must reuse reserved metadata");
						},
					}).publish(next, scope),
				);
		return {
			actual: {
				failure: publication,
				genuineHead: retained instanceof PublicationConflictError && retained.kind === "head",
				sameFailure: drained === publication,
				publicationIsRetained: publication === retained,
				conflict: publication instanceof PublicationConflictError ? publication.kind : undefined,
				causeIsRetained: publication.cause === retained,
				faults,
				substitutions,
				beforeRetry: after,
				retry,
				consumed: gate.consumed,
			},
			expected: {
				failure: substituteRead ? new PublicationConflictError("operation", { cause: retained }) : retained,
				genuineHead: true,
				sameFailure: true,
				publicationIsRetained: !substituteRead,
				conflict: substituteRead ? "operation" : "head",
				causeIsRetained: substituteRead,
				faults: 1,
				substitutions: substituteRead ? 1 : 0,
				beforeRetry: before,
				retry: substituteRead ? undefined : record.result,
				consumed: substituteRead
					? [{ origin: firstInput.origin, result: first }]
					: [
							{ origin: firstInput.origin, result: first },
							{ origin: next.origin, result: record.result },
						],
			},
		};
	} finally {
		await admitted.close();
	}
}

describe("files publication request provenance", () => {
	it.each(
		["digest", "timestamp", "successor", "origin", "binding", "initial metadata"].flatMap((kind) => [
			{ kind, detached: false },
			{ kind, detached: true },
		]),
	)("rejects $kind substitution at the existing operation read (detached: $detached)", async ({ kind, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await replacementEvidence(root, kind, detached);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(
		["committed", "registry", "failed"].flatMap((progress) => [
			{ progress, detached: false },
			{ progress, detached: true },
		]),
	)(
		"accepts legitimate $progress progress under native locks (detached: $detached)",
		async ({ progress, detached }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await progressEvidence(root, progress, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(
		["binding", "artefact"].flatMap((target) => [
			{ target, detached: false },
			{ target, detached: true },
		]),
	)(
		"keeps an external head error transient at $target acquisition (detached: $detached)",
		async ({ target, detached }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await retainedHeadEvidence(root, target, detached, false);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each([false, true])("checks owned input at the existing settlement read (detached: %s)", async (detached) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await retainedHeadEvidence(root, "binding", detached, true);
			expect(actual).toStrictEqual(expected);
		});
	});
});
