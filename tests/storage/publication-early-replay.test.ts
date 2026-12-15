import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { CommittedPublication } from "../../src/domain/publication.ts";
import { ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { PublicationPartialOperationError } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function poisonedNativeFailure(kind: string): Error {
	const failure = new Error("Native failure with a poisoned prototype");
	const { proxy, revoke } = Proxy.revocable(Error.prototype, {
		getPrototypeOf: () => {
			throw new Error("Native failure classification must not escape through this trap");
		},
	});
	Object.setPrototypeOf(failure, proxy);
	if (kind === "revoked prototype") {
		revoke();
	}
	return failure;
}

async function rejected(pending: Promise<unknown>): Promise<{ readonly error: Error }> {
	const [result] = await Promise.allSettled([pending]);
	if (result.status !== "rejected" || !Error.isError(result.reason)) {
		throw new Error("Expected an error rejection");
	}
	return { error: result.reason };
}

function executeReplay(root: StoreRoot, publisher: Publications, input: unknown, detached: boolean) {
	const entry: { pending?: Promise<CommittedPublication> } = {};
	const drained = root.run<CommittedPublication | void>((scope) => {
		entry.pending = publisher.publish(input, scope);
		void Promise.allSettled([entry.pending]);
		return detached ? Promise.resolve() : entry.pending;
	});
	return {
		drained,
		pending: () => {
			if (!entry.pending) {
				throw new Error("Expected admitted publication");
			}
			return entry.pending;
		},
	};
}

async function earlyReplayEvidence(root: StoreRoot, detached: boolean, childFailure: boolean) {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
	const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
	const receipt = new CatalogueReceipt(root, operation);
	const before = receipt.text();
	await rm(root.operationPaths(operation).capture, { recursive: true });
	gate.anchor = "later-leaf";
	const retry = {
		...input,
		origin: { ...input.origin, anchorEntryId: gate.anchor, bindingGeneration: gate.binding.generation },
	};
	const publisher = new Publications(root, gate, {
		now: () => {
			throw new Error("Replay must not regenerate metadata");
		},
	});
	const writer = vi.spyOn(root.locks, "acquire").mockRejectedValue(new Error("Writer unavailable"));
	const reads: string[] = [];
	observePublications(root, {
		afterRead: (scope) => {
			reads.push("receipt");
			if (childFailure) {
				void scope.track(() => Promise.reject(new Error("Replay child failed")));
			}
		},
	});
	try {
		const invocation = executeReplay(root, publisher, retry, detached);
		const drained = await invocation.drained;
		return {
			actual: {
				drained,
				result: await invocation.pending(),
				reads,
				writes: writer.mock.calls,
				record: receipt.text(),
				consumed: gate.consumed,
				operations: await readdir(root.paths.operations),
			},
			expected: {
				drained: detached ? undefined : result,
				result,
				reads: ["receipt"],
				writes: [],
				record: before,
				consumed: [{ origin: input.origin, result }],
				operations: [],
			},
		};
	} finally {
		writer.mockRestore();
	}
}

async function firstReadEvidence(root: StoreRoot, kind: string, detached: boolean) {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const publisher = new Publications(root, gate);
	await root.run((scope) => publisher.publish(input, scope));
	const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
	const receipt = new CatalogueReceipt(root, operation);
	const before = receipt.text();
	const primary =
		kind === "record"
			? new StorageRecordError("publication operation", new Error("First record read failed"))
			: poisonedNativeFailure(kind);
	const restore = observePublications(root, {
		beforeRead: () => {
			restore();
			throw primary;
		},
	});
	const invocation = executeReplay(root, publisher, input, detached);
	const { error: drained } = await rejected(invocation.drained);
	const { error: failure } = await rejected(invocation.pending());
	return {
		actual: { drainedIsPrimary: drained === primary, rejectedIsPrimary: failure === primary, record: receipt.text() },
		expected: { drainedIsPrimary: true, rejectedIsPrimary: true, record: before },
	};
}

async function lostReplyEvidence(root: StoreRoot, detached: boolean) {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const publisher = new Publications(root, gate);
	const primary = new Error("Commit reply lost");
	const secondary = new Error("Receipt unavailable");
	const committed: { result?: CommittedPublication } = {};
	let attempts = 0;
	const restore = observePublications(root, {
		afterCommit: (record) => {
			committed.result = record.result;
			throw primary;
		},
		beforeRead: () => {
			if (committed.result) {
				attempts += 1;
				throw secondary;
			}
		},
	});
	const invocation = executeReplay(root, publisher, input, detached);
	const { error: drained } = await rejected(invocation.drained);
	const { error: failure } = await rejected(invocation.pending());
	restore();
	const replayed = await root.run((scope) => publisher.publish(input, scope));
	return {
		actual: {
			sameFailure: drained === failure,
			cause: failure.cause,
			members: failure instanceof AggregateError ? failure.errors : [],
			attempts,
			replayed,
			consumed: gate.consumed,
		},
		expected: {
			sameFailure: true,
			cause: primary,
			members: [primary, secondary],
			attempts: 1,
			replayed: committed.result,
			consumed: [{ origin: input.origin, result: committed.result }],
		},
	};
}

async function invalidReceiptEvidence(root: StoreRoot, evidence: string) {
	const input = publicationInput();
	await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope));
	const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
	const receipt = new CatalogueReceipt(root, operation);
	const gate = new PublicationProtocol();
	const publisher = new Publications(root, gate);
	if (evidence === "absent") {
		receipt.remove();
	}
	if (evidence === "corrupt") {
		receipt.damage();
	}
	if (evidence === "wrong scope") {
		receipt.replace({ ...receipt.read(), operation: { ...operation, consumerId: "other" } });
	}
	const before = evidence === "absent" ? undefined : receipt.text();
	const retry =
		evidence === "conflict"
			? { ...input, request: { ...input.request, versionDescription: "Conflicting reuse" } }
			: input;
	const { error } = await rejected(root.run((scope) => publisher.publish(retry, scope)));
	const invalid: unknown = expect.any(StorageRecordError);
	const expected: Readonly<Record<string, unknown>> = {
		absent: new PublicationPartialOperationError(),
		conflict: new PublicationConflictError("operation"),
		corrupt: invalid,
		"wrong scope": invalid,
	};
	const current =
		evidence === "absent" ? await root.run((scope) => root.publications(scope).read(operation)) : receipt.text();
	return {
		actual: { error, current, consumed: gate.consumed },
		expected: { error: expected[evidence], current: before, consumed: [] },
	};
}

async function concurrentReplay(root: StoreRoot, detached: boolean, evidence: string) {
	const input = publicationInput();
	const lock = join(root.paths.locks, "operations.lock");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const primary = new Error("Writer lock unavailable");
	const observer = await StoreRoot.open(root.path, {
		locks: {
			probe: (path) => root.locks.probe(path),
			acquire: async (path, options) => {
				if (path === lock) {
					entered.resolve();
					await release.promise;
					throw primary;
				}
				return root.locks.acquire(path, options);
			},
		},
	});
	try {
		const gate = new PublicationProtocol();
		const retry = executeReplay(observer, new Publications(observer, gate), input, detached);
		const result = Promise.allSettled([retry.drained]);
		try {
			await expect(Promise.race([entered.promise.then(() => "entered"), result])).resolves.toBe("entered");
			const competing =
				evidence === "conflict"
					? { ...input, request: { ...input.request, versionDescription: "Concurrent reuse" } }
					: input;
			const older = new PublicationConflictError("operation");
			if (evidence === "unavailable") {
				observePublications(observer, {
					beforeRead: () => {
						throw older;
					},
				});
			}
			const publication =
				evidence === "absent"
					? undefined
					: await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(competing, scope));
			release.resolve();
			const [drained] = await result;
			const [replayed] = await Promise.allSettled([retry.pending()]);
			if (evidence !== "matching") {
				const failure: unknown = replayed.status === "rejected" ? replayed.reason : undefined;
				return {
					actual: {
						sameFailure: drained.status === "rejected" && drained.reason === failure,
						lockFailure: failure === primary,
						operationConflict: failure instanceof PublicationConflictError ? failure.kind : undefined,
						causeIsLock: Error.isError(failure) && failure.cause === primary,
						members: failure instanceof AggregateError ? failure.errors : [],
						consumed: gate.consumed,
					},
					expected: {
						sameFailure: true,
						lockFailure: evidence === "absent",
						operationConflict: evidence === "conflict" ? "operation" : undefined,
						causeIsLock: evidence !== "absent",
						members: evidence === "unavailable" ? [primary, older] : [],
						consumed: [],
					},
				};
			}
			return {
				actual: { drained, replayed, consumed: gate.consumed },
				expected: {
					drained: { status: "fulfilled", value: detached ? undefined : publication },
					replayed: { status: "fulfilled", value: publication },
					consumed: [{ origin: input.origin, result: publication }],
				},
			};
		} finally {
			release.resolve();
			await result;
		}
	} finally {
		await observer.close();
	}
}

describe("publication early replay recovery", () => {
	it.each(
		[false, true].flatMap((detached) => [
			{ detached, childFailure: false },
			{ detached, childFailure: true },
		]),
	)(
		"replays a committed receipt without writer locks or a capture (detached: $detached, child failure: $childFailure)",
		async ({ detached, childFailure }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await earlyReplayEvidence(root, detached, childFailure);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(
		["record", "throwing prototype", "revoked prototype"].flatMap((kind) => [
			{ kind, detached: false },
			{ kind, detached: true },
		]),
	)("retains the original $kind read failure (detached: $detached)", async ({ kind, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await firstReadEvidence(root, kind, detached);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each([false, true])(
		"replays a committed publication after losing both the commit reply and the recovery read (detached: %s)",
		async (detached) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await lostReplyEvidence(root, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(["absent", "corrupt", "conflict", "wrong scope"])(
		"does not adopt or repair %s operation evidence",
		async (evidence) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await invalidReceiptEvidence(root, evidence);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(
		["matching", "conflict", "unavailable", "absent"].flatMap((evidence) => [
			{ evidence, detached: false },
			{ evidence, detached: true },
		]),
	)(
		"checks $evidence operation evidence when writer acquisition fails (detached: $detached)",
		async ({ evidence, detached }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await concurrentReplay(root, detached, evidence);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});
