import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { FeedbackDestination, OperationOrigin, VersionRef } from "../../src/api/types.ts";
import {
	BindingCheckoutConflictError,
	checkoutOwner,
	decodeBindingCheckoutRecord,
	ownBindingCheckout,
} from "../../src/domain/binding-checkout.ts";
import type { BindingCheckoutRecord, CommittedCheckout } from "../../src/domain/binding-checkout.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutRecord, checkoutSource, CheckoutProtocol, replaceCheckout } from "./binding-checkout-fixtures.ts";
import type { checkoutInput } from "./binding-checkout-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type Handoff = "operation" | "namespace";
type Substitution = "request" | "allocation" | "origin" | "workspace" | "expectedBinding" | "feedback";

function substitute(
	root: StoreRoot,
	record: BindingCheckoutRecord,
	change: Substitution,
	ref: VersionRef,
): BindingCheckoutRecord {
	const request = ownBindingCheckout(
		{
			operationId: record.operation.operationId,
			origin: record.origin,
			workspaceId: record.workspaceId,
			request: { ...record.request, ref },
		},
		root.identity.storageId,
	);
	const draftId = draftIdentifier("draft", `draft_${randomUUID()}`);
	const feedback: FeedbackDestination = {
		kind: "consumer",
		sessionId: record.origin.sessionId,
		bindingId: record.result.binding.id,
		consumerId: "other-feedback-owner",
	};
	const replacements = {
		request: {
			...record,
			request: request.request,
			requestDigest: request.requestDigest,
			result: {
				binding: {
					...record.result.binding,
					selectedVersion: ref,
					draft: { ...record.result.binding.draft, sourceVersion: ref },
				},
			},
		},
		allocation: {
			...record,
			result: {
				binding: {
					...record.result.binding,
					generation: draftIdentifier("generation", `generation_${randomUUID()}`),
					draft: { ...record.result.binding.draft, id: draftId, directory: join(root.paths.drafts, draftId, "files") },
				},
			},
		},
		origin: { ...record, origin: { ...record.origin, anchorEntryId: "substituted-origin" } },
		workspace: { ...record, workspaceId: "substituted-workspace" },
		expectedBinding: { ...record, expectedBinding: { ...record.expectedBinding, selectedVersion: record.request.ref } },
		feedback: {
			...record,
			expectedBinding: { ...record.expectedBinding, feedback },
			result: { binding: { ...record.result.binding, feedback } },
		},
	};
	return decodeBindingCheckoutRecord(replacements[change], record.operation);
}

async function pausedHandoff(root: StoreRoot, input: ReturnType<typeof checkoutInput>, handoff: Handoff) {
	const owned = ownBindingCheckout(input, root.identity.storageId);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let namespaces = 0;
	const admitted = await StoreRoot.open(root.path, {
		locks: {
			probe: (path) => root.locks.probe(path),
			acquire: async (path, options) => {
				if (path === join(root.paths.locks, "operations.lock")) {
					namespaces += 1;
				}
				const targets = {
					operation: path === root.operationPaths(owned.operation).lock,
					namespace: path === join(root.paths.locks, "operations.lock") && namespaces === 2,
				};
				if (targets[handoff]) {
					entered.resolve();
					await release.promise;
				}
				return root.locks.acquire(path, options);
			},
		},
	});
	return {
		admitted,
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
	};
}

function earlyIdentityLocks(
	root: StoreRoot,
	operation: OperationKey,
	entered: () => void,
	release: Promise<void>,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === root.operationPaths(operation).lock) {
				entered();
				await release;
			}
			const lock = await root.locks.acquire(path, options);
			if (path === join(root.paths.locks, "operations.lock")) {
				await rename(path, `${path}.original`);
				await writeFile(path, "", { mode: 0o600 });
			}
			return lock;
		},
	};
}

const handoffs = ["operation", "namespace"] as const;
const substitutions = ["request", "allocation", "origin", "workspace", "expectedBinding", "feedback"] as const;
const cases = handoffs.flatMap((handoff) => substitutions.map((change) => ({ handoff, change })));
const expectedErrors = {
	request: BindingCheckoutConflictError,
	allocation: AggregateError,
	origin: AggregateError,
	workspace: BindingCheckoutConflictError,
	expectedBinding: AggregateError,
	feedback: AggregateError,
};

describe("binding checkout reservation identity", () => {
	it.each(["reserved", "committed"] as const)(
		"rejects a %s receipt with a draft path outside the store",
		async (state) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const committed = await root.run((scope) =>
					new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
				);
				const { binding } = committed.result;
				const replacement = {
					...committed,
					state,
					result: {
						binding: {
							...binding,
							draft: { ...binding.draft, directory: join(root.path, "other", binding.draft.id, "files") },
						},
					},
				};
				replaceCheckout(root, replacement);
				const gate = new CheckoutProtocol(source.binding);
				await expect(
					root.run((scope) => new BindingCheckouts(root, gate).checkout(source.input, scope)),
				).rejects.toBeInstanceOf(AggregateError);
				expect({ stored: await checkoutRecord(root, source.input), consumed: gate.consumed }).toStrictEqual({
					stored: replacement,
					consumed: [],
				});
			});
		},
	);

	it.each(cases)("preserves $change substitution across the $handoff handoff", async ({ handoff, change }) => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const barrier = await pausedHandoff(root, source.input, handoff);
			const pending = barrier.admitted.run((scope) =>
				new BindingCheckouts(barrier.admitted, gate).checkout(source.input, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await barrier.entered;
				const original = await checkoutRecord(root, source.input);
				const replacement = substitute(root, original, change, source.second.version.ref);
				replaceCheckout(root, replacement);
				barrier.release();
				await expect(pending).rejects.toBeInstanceOf(expectedErrors[change]);
				expect({ stored: await checkoutRecord(root, source.input), consumed: gate.consumed }).toStrictEqual({
					stored: replacement,
					consumed: [],
				});
			} finally {
				barrier.release();
				await Promise.allSettled([pending]);
				await barrier.admitted.close();
			}
		});
	});

	it.each(handoffs)(
		"accepts only matching forward commit progress across the %s handoff without requiring a current binding",
		async (handoff) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const gate = new CheckoutProtocol(source.binding);
				const barrier = await pausedHandoff(root, source.input, handoff);
				const pending = barrier.admitted.run((scope) =>
					new BindingCheckouts(barrier.admitted, gate).checkout(source.input, scope),
				);
				void Promise.allSettled([pending]);
				try {
					await barrier.entered;
					const original = await checkoutRecord(root, source.input);
					await root.run((scope) =>
						new Drafts(root).cloneVersionReserved(
							{ id: original.result.binding.draft.id, owner: checkoutOwner(original), ref: original.request.ref },
							scope,
						),
					);
					await writeFile(join(original.result.binding.draft.directory, "index.html"), "committed dirty clone");
					const committed = decodeBindingCheckoutRecord({ ...original, state: "committed" }, original.operation);
					replaceCheckout(root, committed);
					gate.active = false;
					barrier.release();
					await expect(pending).resolves.toStrictEqual(committed);
					expect({
						stored: await checkoutRecord(root, source.input),
						consumed: gate.consumed,
						edited: await readFile(join(original.result.binding.draft.directory, "index.html"), "utf8"),
					}).toStrictEqual({ stored: committed, consumed: [], edited: "committed dirty clone" });
				} finally {
					barrier.release();
					await Promise.allSettled([pending]);
					await barrier.admitted.close();
				}
			});
		},
	);

	it("finishes a first-read committed receipt before a later backwards replacement can be adopted", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			await root.run((scope) =>
				new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
			);
			const gate = new CheckoutProtocol(source.binding);
			const barrier = await pausedHandoff(root, source.input, "operation");
			const pending = barrier.admitted.run((scope) =>
				new BindingCheckouts(barrier.admitted, gate).checkout(source.input, scope),
			);
			void Promise.allSettled([pending]);
			try {
				const first = await Promise.race([barrier.entered.then(() => "operation"), pending.then(() => "settled")]);
				const committed = await checkoutRecord(root, source.input);
				const regressed = decodeBindingCheckoutRecord({ ...committed, state: "reserved" }, committed.operation);
				replaceCheckout(root, regressed);
				barrier.release();
				await expect(pending).resolves.toStrictEqual(committed);
				expect({ first, stored: await checkoutRecord(root, source.input), consumed: gate.consumed }).toStrictEqual({
					first: "settled",
					stored: regressed,
					consumed: [{ origin: committed.origin, result: committed.result }],
				});
			} finally {
				barrier.release();
				await Promise.allSettled([pending]);
				await barrier.admitted.close();
			}
		});
	});

	it("returns initial namespace recovery terminally after a native inode replacement without adopting or consuming another allocation", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			await root.run((scope) =>
				new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
			);
			const original = await checkoutRecord(root, source.input);
			const replacement = substitute(root, original, "allocation", source.second.version.ref);
			const operationEntered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const consumed: { readonly origin: OperationOrigin; readonly result: CommittedCheckout }[] = [];
			const gate = new CheckoutProtocol(source.binding);
			const admitted = await StoreRoot.open(root.path, {
				locks: earlyIdentityLocks(root, original.operation, operationEntered.resolve, release.promise),
			});
			const pending = admitted.run((scope) =>
				new BindingCheckouts(admitted, {
					eligible: (candidate) => gate.eligible(candidate),
					validate: () => source.binding,
					consume: (record) => {
						consumed.push(structuredClone({ origin: record.origin, result: record.result }));
					},
				}).checkout(source.input, scope),
			);
			const settled = pending.then(
				() => "settled",
				() => "settled",
			);
			try {
				const first = await Promise.race([operationEntered.promise.then(() => "operation"), settled]);
				replaceCheckout(root, replacement);
				release.resolve();
				const result = await pending;
				expect({ first, result, consumed, stored: await checkoutRecord(root, source.input) }).toStrictEqual({
					first: "settled",
					result: original,
					consumed: [{ origin: original.origin, result: original.result }],
					stored: replacement,
				});
			} finally {
				release.resolve();
				await Promise.allSettled([pending]);
				await admitted.close();
			}
		});
	});
});
