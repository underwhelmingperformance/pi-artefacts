import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { DraftSourceChangedError } from "../../src/domain/draft.ts";
import {
	decodePublicationRecord,
	ownDraftPublication,
	PublicationConflictError,
	PublicationFailedError,
	decodeStoredPublicationRecord,
} from "../../src/domain/publication.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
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
	if (kind === "proof-notification") {
		await root.run((scope) => new Publications(root, gate).publishDraft(input, scope));
	}
	let acknowledged = false;
	let reads = 0;
	observePublications(root, {
		beforeRead: () => {
			if (acknowledged) {
				reads += 1;
				throw new Error("Commit evidence is temporarily unreadable");
			}
		},
	});
	const publisher = new Publications(root, {
		eligible: (candidate) => gate.eligible(candidate),
		committed: () => {
			acknowledged = true;
			if (kind === "completion-read") {
				throw new Error("Completion checkpoint failed");
			}
		},
		validate: (origin) => {
			if (acknowledged) {
				throw new Error("Eligibility notification failed");
			}
			return gate.validate(origin);
		},
		consume: (origin, result) => {
			gate.consume(origin, result);
		},
	});
	const [outcome] = await Promise.allSettled([root.run((scope) => publisher.publishDraft(input, scope))]);
	const record = decodePublicationRecord(
		new CatalogueReceipt(root, owned.operation).read(),
		owned.operation,
		root.modelLimits,
	);
	return {
		actual: { outcome, reads, acknowledged },
		expected: { outcome: { status: "fulfilled", value: record.result }, reads: 0, acknowledged: true },
	};
}

async function opaqueEvidence(
	root: StoreRoot,
	kind: string,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const { input, owned, gate } = await draftFixture(root);
	const receipt = new CatalogueReceipt(root, owned.operation);
	const primary = opaqueFailure(kind);
	let before = "";
	observePublications(root, {
		beforeCommit: () => {
			before = receipt.text();
			throw primary;
		},
	});
	const [outcome] = await Promise.allSettled([
		root.run((scope) => new Publications(root, gate).publishDraft(input, scope)),
	]);
	const head = await root.run((scope) => root.publications(scope).head(gate.binding.artefactId));
	return {
		actual: {
			samePrimary: outcome.status === "rejected" && outcome.reason === primary,
			record: receipt.text(),
			consumed: gate.consumed,
			head,
		},
		expected: { samePrimary: true, record: before, consumed: [], head: undefined },
	};
}

async function nestedCloseEvidence(root: StoreRoot): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const { input, owned, gate } = await draftFixture(root);
	const operation = root.operationPaths(owned.operation).lock;
	const namespace = join(root.paths.locks, "operations.lock");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const inner = new Error("Namespace close failed");
	const outer = new Error("Operation close failed");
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
			if (path !== operation && path !== namespace) {
				return lock;
			}
			return {
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (armed && path === namespace) {
						throw inner;
					}
					if (armed && path === operation) {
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
		const raw = new CatalogueReceipt(root, owned.operation).read();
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
	const raw = new CatalogueReceipt(root, owned.operation).read();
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
	const { input, gate: original } = await draftFixture(root);
	const gate = new RecordingPublicationProtocol();
	gate.binding = original.binding;
	gate.transition = false;
	const publisher = new Publications(root, gate);
	await root.run((scope) => publisher.publishDraft(input, scope));
	const origin = { sessionId: "session", consumerId: "consumer" };
	const expected = await root.run((scope) => publisher.reconcile(origin, input.operationId, scope));
	let injected = false;
	observePublications(root, {
		afterRead: (scope) => {
			injected = true;
			void scope.track(() => Promise.reject(new Error("Recorded inspection descendant failed")));
		},
	});
	const received = await root.run((scope) =>
		method === "operation"
			? publisher.operation(origin, input.operationId, scope)
			: publisher.reconcile(origin, input.operationId, scope),
	);
	return {
		actual: { received, injected, attempts: gate.attempts.length, entries: gate.entries.length },
		expected: { received: expected, injected: true, attempts: 1, entries: 1 },
	};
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
