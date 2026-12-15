import { chmod, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin } from "../../src/api/types.ts";
import type { BindingCheckoutRecord } from "../../src/domain/binding-checkout.ts";
import { BindingCheckoutConflictError, ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import type { StoreRoot as Root } from "../../src/storage/store-root.ts";
import {
	checkoutRecord,
	checkoutSource,
	CheckoutProtocol,
	observeCheckouts,
	pauseCheckoutCommit,
} from "./binding-checkout-fixtures.ts";
import { closingCreateLocks, corruptCreateRecord, createEvidence } from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function initialFailure<Value>(
	root: Root,
	phase: "acquire" | "before-acquire" | "after-acquire",
	use: (admitted: Root) => Promise<Value>,
): Promise<Value> {
	const path = join(root.paths.locks, "operations.lock");
	const admitted = await StoreRoot.open(root.path, {
		locks: {
			probe: (candidate) => root.locks.probe(candidate),
			acquire: async (candidate, options) => {
				if (candidate === path && phase === "acquire") {
					throw new Error("Initial acquisition unavailable");
				}
				const lock = await root.locks.acquire(candidate, options);
				if (candidate === path && phase === "after-acquire") {
					await chmod(path, 0o644);
				}
				return lock;
			},
		},
	});
	try {
		if (phase === "before-acquire") {
			await chmod(path, 0o644);
		}
		return await use(admitted);
	} finally {
		await chmod(path, 0o600);
		await admitted.close();
	}
}

async function aggregateFailure(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		if (Error.isError(error) && error instanceof AggregateError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected primary-first recovery failure");
}

class UnavailableCheckoutProtocol extends CheckoutProtocol {
	committed = false;
	readonly fault: "consume" | "unavailable" | "revoked";
	constructor(binding: BindingSnapshot, fault: UnavailableCheckoutProtocol["fault"]) {
		super(binding);
		this.fault = fault;
	}
	override validate(origin: OperationOrigin, workspaceId: string): BindingSnapshot | undefined {
		if (this.committed && this.fault !== "consume") {
			throw new Error("Gate unavailable after commit");
		}
		return super.validate(origin, workspaceId);
	}
	override consume(_record: BindingCheckoutRecord): void {
		throw new Error("Consumer failed");
	}
}

describe("binding checkout recovery", () => {
	it("resumes the same durable allocation after interrupted reservation and restart", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const before = await readdir(root.paths.drafts);
			const failure = new Error("Reservation acknowledgement failed");
			observeCheckouts(root, {
				afterReserve: () => {
					throw failure;
				},
			});
			await expect(root.run((scope) => new BindingCheckouts(root, gate).checkout(source.input, scope))).rejects.toBe(
				failure,
			);
			const record = await checkoutRecord(root, source.input);
			expect({ state: record.state, drafts: await readdir(root.paths.drafts), consumed: gate.consumed }).toStrictEqual({
				state: "reserved",
				drafts: before,
				consumed: [],
			});
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(
					reopened.run((scope) => new BindingCheckouts(reopened, gate).checkout(source.input, scope)),
				).resolves.toStrictEqual({ ...record, state: "committed" });
			} finally {
				await reopened.close();
			}
		});
	});

	it.each(["cancellation", "revision"] as const)(
		"rolls back after a change to %s during predecessor approval",
		async (change) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				await root.run((scope) =>
					new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
				);
				const input = { ...source.input, operationId: newOperationId() };
				const gate = new CheckoutProtocol(source.binding);
				const abort = new AbortController();
				const reason = new Error("Cancelled during predecessor approval");
				let revision = 1;
				const checkout = new BindingCheckouts(root, {
					get revision() {
						return revision;
					},
					eligible: () => {
						const invalidate = {
							cancellation: () => {
								abort.abort(reason);
							},
							revision: () => {
								revision++;
							},
						};
						invalidate[change]();
						return false;
					},
					validate: gate.validate.bind(gate),
					consume: gate.consume.bind(gate),
				});
				const pending = root.run((scope) => checkout.checkout(input, scope), abort.signal);
				const errors = { cancellation: reason, revision: new BindingCheckoutConflictError("binding") };
				await expect(pending).rejects.toStrictEqual(errors[change]);
				const reserved = await checkoutRecord(root, input);
				expect({
					state: reserved.state,
					consumed: gate.consumed,
					lock: await root.locks.probe(join(root.paths.locks, "operations.lock")),
				}).toStrictEqual({ state: "reserved", consumed: [], lock: "free" });
			});
		},
	);

	it("requires final recording approval before changing the binding", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const failure = new Error("Recording is unavailable");
			const checkout = new BindingCheckouts(root, {
				eligible: gate.eligible.bind(gate),
				validate: gate.validate.bind(gate),
				consume: gate.consume.bind(gate),
				beforeCommit: () => {
					throw failure;
				},
			});
			await expect(root.run((scope) => checkout.checkout(source.input, scope))).rejects.toBe(failure);
			const reserved = await checkoutRecord(root, source.input);
			expect({ state: reserved.state, consumed: gate.consumed }).toStrictEqual({ state: "reserved", consumed: [] });
			await expect(
				root.run((scope) => new BindingCheckouts(root, gate).checkout(source.input, scope)),
			).resolves.toStrictEqual({ ...reserved, state: "committed" });
		});
	});

	it.each(["ancestry", "lifetime", "cancelled", "route"] as const)(
		"rechecks %s at commit and preserves edits on reserved clone retry",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const gate = new CheckoutProtocol(source.binding);
				const abort = new AbortController();
				const barrier = pauseCheckoutCommit(root);
				const reason = new Error("Before checkout commit");
				const pending = root.run(
					(scope) => new BindingCheckouts(root, gate).checkout(source.input, scope),
					abort.signal,
				);
				void Promise.allSettled([pending]);
				await barrier.entered;
				const record = await checkoutRecord(root, source.input);
				const changes = {
					ancestry: () => {
						gate.anchor = "other";
					},
					lifetime: () => {
						gate.active = false;
					},
					cancelled: () => {
						abort.abort(reason);
					},
					route: () => {
						gate.binding = {
							...source.binding,
							feedback: { kind: "pi", sessionId: "other", bindingId: source.binding.id },
						};
					},
				};
				changes[fault]();
				barrier.release();
				const conflict = new BindingCheckoutConflictError("binding");
				const errors = { ancestry: conflict, lifetime: conflict, cancelled: reason, route: conflict };
				await expect(pending).rejects.toStrictEqual(errors[fault]);
				await writeFile(join(record.result.binding.draft.directory, "index.html"), "reserved edit");
				await expect(checkoutRecord(root, source.input)).resolves.toStrictEqual(record);
				gate.anchor = "attached-anchor";
				gate.active = true;
				gate.binding = source.binding;
				await expect(
					root.run((scope) => new BindingCheckouts(root, gate).checkout(source.input, scope)),
				).resolves.toStrictEqual({ ...record, state: "committed" });
				await expect(readFile(join(record.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
					"reserved edit",
				);
			});
		},
	);

	it.each(["throw", "cancel", "cancel-and-throw"] as const)(
		"returns the committed checkout after %s",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const gate = new CheckoutProtocol(source.binding);
				const abort = new AbortController();
				const cancel = () => {
					abort.abort(new Error("After checkout commit"));
				};
				const acknowledgement = new Error("Checkout acknowledgement failed");
				const fail = () => {
					throw acknowledgement;
				};
				observeCheckouts(root, {
					afterCommit: {
						throw: fail,
						cancel,
						"cancel-and-throw": () => {
							cancel();
							fail();
						},
					}[fault],
				});
				const { result } = await root.run(
					(scope) => new BindingCheckouts(root, gate).checkout(source.input, scope),
					abort.signal,
				);
				const record = await checkoutRecord(root, source.input);
				expect({ state: record.state, result: record.result, consumed: gate.consumed }).toStrictEqual({
					state: "committed",
					result,
					consumed: [{ origin: source.input.origin, result }],
				});
			});
		},
	);

	it.each(["consume", "unavailable", "revoked"] as const)("returns committed facts after %s failure", async (fault) => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new UnavailableCheckoutProtocol(source.binding, fault);
			const revoked = Proxy.revocable(new Error("Opaque native error"), {});
			revoked.revoke();
			const failures = {
				consume: () => {},
				unavailable: () => {},
				revoked: () => {
					throw revoked.proxy;
				},
			};

			observeCheckouts(root, {
				afterCommit: () => {
					gate.committed = true;
					failures[fault]();
				},
			});
			const { result } = await root.run((scope) => new BindingCheckouts(root, gate).checkout(source.input, scope));
			const record = await checkoutRecord(root, source.input);
			expect({ state: record.state, result: record.result, consumed: gate.consumed }).toStrictEqual({
				state: "committed",
				result,
				consumed: [],
			});
		});
	});

	it.each([
		{ target: "namespace", phase: "post-check" },
		{ target: "operation", phase: "post-check" },
		{ target: "namespace", phase: "close" },
		{ target: "operation", phase: "close" },
	] as const)("recovers $target lock $phase failures", async ({ target, phase }) => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			let committed = false;
			const admitted = await StoreRoot.open(root.path, {
				locks: closingCreateLocks(root, target, phase, () => committed),
			});
			try {
				observeCheckouts(admitted, {
					afterCommit: () => {
						committed = true;
					},
				});
				const { result } = await admitted.run((scope) =>
					new BindingCheckouts(admitted, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
				);
				const record = await checkoutRecord(root, source.input);
				expect({ state: record.state, result: record.result }).toStrictEqual({ state: "committed", result });
			} finally {
				await admitted.close();
			}
		});
	});

	it.each(["acquire", "before-acquire", "after-acquire"] as const)(
		"recovers owned input through early %s failure without an observed record",
		async (phase) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const result = await root.run((scope) =>
					new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
				);
				const gate = new CheckoutProtocol(source.binding);
				await expect(
					initialFailure(root, phase, (admitted) =>
						admitted.run((scope) =>
							new BindingCheckouts(admitted, gate).checkout(
								{ ...source.input, origin: { ...source.input.origin, anchorEntryId: "retry" } },
								scope,
							),
						),
					),
				).resolves.toStrictEqual(result);
				expect(gate.consumed).toStrictEqual([{ origin: source.input.origin, result: result.result }]);
				await expect(
					initialFailure(root, phase, (admitted) =>
						admitted.run((scope) =>
							new BindingCheckouts(admitted, gate).checkout({ ...source.input, workspaceId: "conflicting" }, scope),
						),
					),
				).rejects.toStrictEqual(new BindingCheckoutConflictError("operation"));
			});
		},
	);

	it("preserves corrupt committed data and primary-first causes instead of returning an unconfirmed result", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const native = new Error("Checkout acknowledgement failed");
			const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
			const evidence: { corrupt?: ReturnType<typeof createEvidence> } = {};
			observeCheckouts(root, {
				afterCommit: () => {
					corruptCreateRecord(root, operation);
					evidence.corrupt = createEvidence(root, operation);
					throw native;
				},
			});
			const failure = await aggregateFailure(
				root.run((scope) =>
					new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
				),
			);
			const errors: readonly unknown[] = failure.errors;
			expect({
				primaryFirst: errors[0] === failure.cause,
				native: failure.cause === native,
				secondary: errors[1] instanceof StorageRecordError,
				count: errors.length,
			}).toStrictEqual({ primaryFirst: true, native: true, secondary: true, count: 2 });
			expect(createEvidence(root, operation)).toStrictEqual(evidence.corrupt);
		});
	});

	it("does not borrow another scoped operation's committed result during early recovery", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			await root.run((scope) =>
				new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
			);
			await expect(
				initialFailure(root, "acquire", (admitted) =>
					admitted.run((scope) =>
						new BindingCheckouts(admitted, new CheckoutProtocol(source.binding)).checkout(
							{ ...source.input, operationId: newOperationId() },
							scope,
						),
					),
				),
			).rejects.toThrow("Initial acquisition unavailable");
		});
	});
});
