import assert from "node:assert/strict";

import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import type { BindingCheckoutRecord } from "../../src/domain/binding-checkout.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutRecord, checkoutSource, CheckoutProtocol } from "./binding-checkout-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function lateReleaseFixture(root: StoreRoot, gate: ReadonlyDeep<CheckoutProtocol>) {
	const state = { proved: false, rejectedReads: 0, failedReleases: 0 };
	const lateReadFailure = new Error("Canonical reads unavailable after verification");
	const lateReleaseFailure = new Error("Native lock closed before reporting failure");
	const admitted = await StoreRoot.open(root.path, {
		locks: {
			probe: (path) => root.locks.probe(path),
			acquire: async (path, options) => {
				const lock = await root.locks.acquire(path, options);
				return {
					...lock,
					run: (use, signal) => lock.run(use, signal),
					close: async () => {
						await lock.close();
						if (state.proved && state.failedReleases === 0) {
							state.failedReleases += 1;
							throw lateReleaseFailure;
						}
					},
				};
			},
		},
	});
	return {
		admitted,
		state,
		gate: {
			eligible: gate.eligible.bind(gate),
			validate: gate.validate.bind(gate),
			consume: (record: BindingCheckoutRecord) => {
				gate.consume(record);
				state.proved = true;
			},
		},
		recordIo: {
			...nodeAtomicFileIo,
			open: (path: string, flags: number, permissions?: number) => {
				if (state.proved) {
					state.rejectedReads += 1;
					throw lateReadFailure;
				}
				return nodeAtomicFileIo.open(path, flags, permissions);
			},
		},
	};
}

function commitRename(mode: string) {
	return (from: string, to: string) => {
		nodeAtomicMetadataIo.rename(from, to);
		if (mode === "rename-recovery") {
			throw new Error("Committed rename reported failure");
		}
	};
}

describe("canonical checkout records", () => {
	it("returns detached canonical identity and preserves the original origin on replay", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const consumed: BindingCheckoutRecord[] = [];
			const checkout = new BindingCheckouts(root, {
				eligible: gate.eligible.bind(gate),
				validate: gate.validate.bind(gate),
				consume: (record) => {
					consumed.push(record);
					gate.consume(record);
				},
			});
			const first = await root.run((scope) => checkout.checkout(source.input, scope));
			const canonical = await checkoutRecord(root, source.input);
			expect({ first, consumed }).toStrictEqual({ first: canonical, consumed: [canonical] });
			const [notification] = consumed;
			assert.ok(notification);
			Reflect.set(notification.operation, "consumerId", "changed-notification");
			Reflect.set(notification.expectedBinding, "generation", first.result.binding.generation);
			expect(first).toStrictEqual(canonical);
			Reflect.set(first.origin, "anchorEntryId", "caller-mutated-origin");
			Reflect.set(first.result.binding, "generation", source.binding.generation);
			const replay = await root.run((scope) =>
				checkout.checkout(
					{
						...source.input,
						origin: { ...source.input.origin, anchorEntryId: "later-admission" },
					},
					scope,
				),
			);
			expect(replay).toStrictEqual(canonical);
			await expect(checkoutRecord(root, source.input)).resolves.toStrictEqual(canonical);
		});
	});

	it.each(["normal", "rename-recovery"] as const)(
		"retains the verified %s record through late native release failure with further reads unavailable",
		async (mode) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const gate = new CheckoutProtocol(source.binding);
				const fixture = await lateReleaseFixture(root, gate);
				try {
					const returned = await fixture.admitted.run((scope) =>
						new BindingCheckouts(fixture.admitted, fixture.gate, {
							recordIo: fixture.recordIo,
							rename: commitRename(mode),
						}).checkout(source.input, scope),
					);
					const canonical = await checkoutRecord(root, source.input);
					expect({ returned, state: fixture.state, consumed: gate.consumed }).toStrictEqual({
						returned: canonical,
						state: { proved: true, rejectedReads: 0, failedReleases: 1 },
						consumed: [{ origin: source.input.origin, result: canonical.result }],
					});
				} finally {
					await fixture.admitted.close();
				}
			});
		},
	);
});
