import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { DraftSourceChangedError } from "../../src/domain/draft.ts";
import {
	decodePublicationRecord,
	ownDraftPublication,
	PublicationConflictError,
	PublicationFailedError,
	decodeStoredPublicationRecord,
} from "../../src/domain/publication.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import {
	publicationEnvelopeInstalled,
	publicationInput,
	PublicationProtocol,
	RecordingPublicationProtocol,
} from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function draftFixture(root: StoreRoot) {
	const files = publicationInput();
	const gate = new PublicationProtocol();
	const draft = await root.run((scope) =>
		new Drafts(root).create(
			{
				owner: {
					artefactId: gate.binding.artefactId,
					bindingId: gate.binding.id,
					generation: gate.binding.generation,
					sessionId: "session",
					workspaceId: "workspace",
				},
				format: "html",
			},
			scope,
		),
	);
	gate.binding = { ...gate.binding, draft };
	await writeFile(join(draft.directory, draft.entryFile), "Original draft");
	const input = { ...files, request: { ...files.request, source: { kind: "draft" as const, draftId: draft.id } } };
	const owned = ownDraftPublication(input, root.identity.storageId, root.modelLimits);
	return { input, owned, gate, draft };
}

function opaqueFailure(kind: string): Error {
	if (kind === "older source") {
		return new DraftSourceChangedError("unrelated draft");
	}
	if (kind === "older publication") {
		return new PublicationFailedError({
			code: "source_changed",
			retryable: false,
			operationId: newOperationId(),
			message: "Older publication failure",
		});
	}
	if (kind === "older head") {
		return new PublicationConflictError("head");
	}
	if (kind === "prototype") {
		const failure = new Error("Opaque original failure");
		const { proxy, revoke } = Proxy.revocable(Error.prototype, {});
		Object.setPrototypeOf(failure, proxy);
		revoke();
		return failure;
	}
	const failure = new AggregateError([], "Opaque aggregate failure");
	Object.defineProperty(
		failure,
		"cause",
		kind === "cycle"
			? { value: failure }
			: {
					get: () => {
						throw new Error("Inspection must not replace the primary");
					},
				},
	);
	return failure;
}

function leaves(failure: unknown): readonly Error[] {
	if (failure instanceof AggregateError) {
		const errors: readonly unknown[] = failure.errors;
		const result = new Set<Error>();
		for (const error of errors) {
			for (const leaf of leaves(error)) {
				result.add(leaf);
			}
		}
		return [...result];
	}
	if (!Error.isError(failure)) {
		throw new TypeError("Expected native failure", { cause: failure });
	}
	return [failure];
}

async function committedEvidence(
	root: StoreRoot,
	kind: string,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const { input, owned, gate } = await draftFixture(root);
	const { manifest } = root.artefactPaths(gate.binding.artefactId);
	if (kind === "proof-notification") {
		await root.run((scope) => new Publications(root, gate).publishDraft(input, scope));
	}
	const { open } = nodeAtomicFileIo;
	let renamed = false;
	let reads = 0;
	let writes = 0;
	const mock = vi.spyOn(nodeAtomicFileIo, "open").mockImplementation((path, flags, mode) => {
		if (renamed && path === manifest) {
			reads += 1;
			throw new Error("Commit evidence is temporarily unreadable");
		}
		return open(path, flags, mode);
	});
	try {
		const publisher = new Publications(
			root,
			{
				eligible: (candidate) => gate.eligible(candidate),
				validate: (origin) => {
					if ((renamed && kind === "notification-read") || kind === "proof-notification") {
						throw new Error("Eligibility notification failed");
					}
					return gate.validate(origin);
				},
				consume: (origin, result) => {
					gate.consume(origin, result);
				},
			},
			{
				rename: (source, destination) => {
					nodeAtomicMetadataIo.rename(source, destination);
					renamed = true;
				},
				recordIo: {
					...nodeAtomicFileIo,
					rename: async (source, destination) => {
						writes += 1;
						if (kind === "completion-read" && writes === 3) {
							throw new Error("Completion checkpoint failed");
						}
						await nodeAtomicFileIo.rename(source, destination);
					},
				},
			},
		);
		const [outcome] = await Promise.allSettled([root.run((scope) => publisher.publishDraft(input, scope))]);
		const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
		const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
		return {
			actual: { outcome, reads },
			expected: { outcome: { status: "fulfilled", value: record.result }, reads: 0 },
		};
	} finally {
		mock.mockRestore();
	}
}

async function opaqueEvidence(
	root: StoreRoot,
	kind: string,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const { input, owned, gate } = await draftFixture(root);
	const paths = root.operationPaths(owned.operation);
	const target = join(root.paths.locks, `binding-${gate.binding.id}.lock`);
	const primary = opaqueFailure(kind);
	let before = "";
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === target) {
				before = await readFile(paths.record, "utf8");
				throw primary;
			}
			return root.locks.acquire(path, options);
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	try {
		const [outcome] = await Promise.allSettled([
			admitted.run((scope) => new Publications(admitted, gate).publishDraft(input, scope)),
		]);
		const names = await readdir(root.artefactPaths(gate.binding.artefactId).directory);
		return {
			actual: {
				samePrimary: outcome.status === "rejected" && outcome.reason === primary,
				record: await readFile(paths.record, "utf8"),
				consumed: gate.consumed,
				manifestPresent: names.includes("manifest.json"),
			},
			expected: { samePrimary: true, record: before, consumed: [], manifestPresent: false },
		};
	} finally {
		await admitted.close();
	}
}

async function nestedCloseEvidence(root: StoreRoot): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const { input, owned, gate } = await draftFixture(root);
	const binding = join(root.paths.locks, `binding-${gate.binding.id}.lock`);
	const artefact = root.artefactPaths(gate.binding.artefactId).lock;
	const namespace = join(root.paths.locks, "operations.lock");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const inner = new Error("Artefact close failed");
	const outer = new Error("Binding close failed");
	let armed = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (
				path === namespace &&
				(await publicationEnvelopeInstalled(root, { artefactId: gate.binding.artefactId, version: 1 }))
			) {
				entered.resolve();
				await release.promise;
				armed = true;
			}
			const lock = await root.locks.acquire(path, options);
			return {
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (armed && path === artefact) {
						throw inner;
					}
					if (armed && path === binding) {
						throw outer;
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const pending = admitted.run((scope) => new Publications(admitted, gate).publishDraft(input, scope));
	const observed = Promise.allSettled([pending]);
	try {
		await Promise.race([entered.promise, pending]);
		const competitor = new PublicationProtocol();
		competitor.binding = structuredClone(gate.binding);
		await root.run((scope) =>
			new Publications(root, competitor).publishDraft({ ...input, operationId: newOperationId() }, scope),
		);
		release.resolve();
		const [outcome] = await observed;
		if (outcome.status !== "rejected") {
			throw new Error("Expected final head conflict");
		}
		const failures = leaves(outcome.reason);
		const [primary] = failures;
		const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
		const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
		return {
			actual: {
				head: primary instanceof PublicationConflictError && primary.kind === "head",
				failures,
				state: record.state,
				consumed: gate.consumed,
			},
			expected: {
				head: true,
				failures: [expect.any(PublicationConflictError), inner, outer],
				state: "failed",
				consumed: [],
			},
		};
	} finally {
		release.resolve();
		await observed;
		await admitted.close();
	}
}

async function changedSourceEvidence(
	root: StoreRoot,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const { input, owned, gate, draft } = await draftFixture(root);
	let changed = false;
	const publisher = new Publications(root, gate, {
		drafts: {
			sourceIo: {
				...nodeDraftSourceIo,
				openRead: async (path) => {
					if (!changed) {
						changed = true;
						await writeFile(path, "Changed source with a different length");
					}
					return nodeDraftSourceIo.openRead(path);
				},
			},
		},
	});
	const [first] = await Promise.allSettled([root.run((scope) => publisher.publishDraft(input, scope))]);
	await writeFile(join(draft.directory, draft.entryFile), "Original draft");
	const [retry] = await Promise.allSettled([root.run((scope) => publisher.publishDraft(input, scope))]);
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
	const record = decodeStoredPublicationRecord(raw, owned.operation, root.modelLimits);
	return {
		actual: {
			changed,
			originalFailure: first.status === "rejected" && first.reason instanceof DraftSourceChangedError,
			state: record.state,
			failure: record.state === "draft-failed" ? record.failure.code : undefined,
			retryFailure: retry.status === "rejected" && retry.reason instanceof PublicationFailedError,
			consumed: gate.consumed,
		},
		expected: {
			changed: true,
			originalFailure: true,
			state: "draft-failed",
			failure: "source_changed",
			retryFailure: true,
			consumed: [],
		},
	};
}

async function recordedDrainEvidence(
	root: StoreRoot,
	method: "operation" | "reconcile",
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const { input, owned, gate: original } = await draftFixture(root);
	const gate = new RecordingPublicationProtocol();
	gate.binding = original.binding;
	gate.transition = false;
	const publisher = new Publications(root, gate);
	await root.run((scope) => publisher.publishDraft(input, scope));
	const origin = { sessionId: "session", consumerId: "consumer" };
	const expected = await root.run((scope) => publisher.reconcile(origin, input.operationId, scope));
	const target = root.operationPaths(owned.operation).lock;
	let injected = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			return {
				close: () => lock.close(),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (path === target) {
							injected = true;
							void scope.track(() => Promise.reject(new Error("Recorded inspection descendant failed")));
						}
						return result;
					}, signal),
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	try {
		const retry = new Publications(admitted, gate);
		const received = await admitted.run((scope) =>
			method === "operation"
				? retry.operation(origin, input.operationId, scope)
				: retry.reconcile(origin, input.operationId, scope),
		);
		return {
			actual: { received, injected, attempts: gate.attempts.length, entries: gate.entries.length },
			expected: { received: expected, injected: true, attempts: 1, entries: 1 },
		};
	} finally {
		await admitted.close();
	}
}

describe("draft publication invocation recovery", () => {
	it.each(["completion-read", "notification-read", "proof-notification"])(
		"retains actual commitment independently of %s failures",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await committedEvidence(root, kind);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(["older head", "older source", "older publication", "prototype", "aggregate getter", "cycle"])(
		"does not classify an injected %s as this call's head conflict",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await opaqueEvidence(root, kind);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it("detects source edits during collection and does not recollect after restoring the original bytes", async () => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await changedSourceEvidence(root);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(["operation", "reconcile"] as const)(
		"retains the recorded draft receipt across native %s drainage",
		async (method) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await recordedDrainEvidence(root, method);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it("preserves both nested close failures and the actual final head conflict", async () => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await nestedCloseEvidence(root);
			expect(actual).toStrictEqual(expected);
		});
	});
});
