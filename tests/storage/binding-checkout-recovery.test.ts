import { chmod, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin } from "../../src/api/types.ts";
import type { BindingCheckoutRecord } from "../../src/domain/binding-checkout.ts";
import { BindingCheckoutConflictError, ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import type { StoreRoot as Root } from "../../src/storage/store-root.ts";
import { checkoutRecord, checkoutSource, CheckoutProtocol } from "./binding-checkout-fixtures.ts";
import {
	closingCreateLocks,
	commitRenameFault,
	commitStage,
	corruptingCommitIo,
	interruptedReservation,
} from "./binding-create-fixtures.ts";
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

function pausePredecessorReads(paths: readonly string[]) {
	const entered = new Map(paths.map((path) => [path, Promise.withResolvers<void>()]));
	const release = Promise.withResolvers<void>();
	const finished = new Set<string>();
	const closed = new Set<string>();
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			const reading = entered.get(path);
			if (!reading) {
				return handle;
			}
			return {
				...handle,
				read: async (buffer, offset, length, position) => {
					const result = await handle.read(buffer, offset, length, position);
					if (position === 0) {
						reading.resolve();
						await release.promise;
					}
					if (result.bytesRead === 0) {
						finished.add(path);
					}
					return result;
				},
				close: async () => {
					await handle.close();
					closed.add(path);
				},
			};
		},
	};
	return {
		io,
		entered: Promise.all(Array.from(entered.values(), ({ promise }) => promise)),
		release: release.resolve,
		finished,
		closed,
	};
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
			await expect(
				root.run((scope) =>
					new BindingCheckouts(root, gate, { recordIo: interruptedReservation() }).checkout(source.input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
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

	it("drains in-flight predecessor record reads before cancelling at the checkout record", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
			const names = await readdir(root.paths.operations);
			const predecessors = names
				.filter((name) => name.endsWith(".json"))
				.map((name) => join(root.paths.operations, name));
			expect(predecessors.length).toBeGreaterThan(1);
			const { io: recordIo, entered, release, finished, closed } = pausePredecessorReads(predecessors);
			const abort = new AbortController();
			const reason = new Error("Cancelled during checkout predecessor reads");
			const pending = Promise.allSettled([
				root.run((scope) => new BindingCheckouts(root, gate, { recordIo }).checkout(source.input, scope), abort.signal),
			]);
			const fence = join(root.paths.locks, "operations.lock");
			try {
				await expect(Promise.race([entered.then(() => "reading"), pending])).resolves.toBe("reading");
				abort.abort(reason);
				await expect(root.locks.probe(fence)).resolves.toBe("held");
			} finally {
				release();
				await pending;
			}
			const reserved = await checkoutRecord(root, source.input);
			expect({
				outcome: await pending,
				finished,
				closed,
				reserved: reserved.state,
				consumed: gate.consumed,
			}).toStrictEqual({
				outcome: [
					{
						status: "rejected",
						reason: new AtomicFileError("cancelled", root.operationPaths(operation).record, { cause: reason }),
					},
				],
				finished: new Set(predecessors),
				closed: new Set(predecessors),
				reserved: "reserved",
				consumed: [],
			});
			await expect(root.locks.probe(fence)).resolves.toBe("free");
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
				const staged = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const pending = root.run(
					(scope) =>
						new BindingCheckouts(root, gate, { recordIo: commitStage(staged.resolve, release.promise) }).checkout(
							source.input,
							scope,
						),
					abort.signal,
				);
				void Promise.allSettled([pending]);
				await staged.promise;
				const record = await checkoutRecord(root, source.input);
				const changes = {
					ancestry: () => {
						gate.anchor = "other";
					},
					lifetime: () => {
						gate.active = false;
					},
					cancelled: () => {
						abort.abort(new Error("Before checkout commit"));
					},
					route: () => {
						gate.binding = {
							...source.binding,
							feedback: { kind: "pi", sessionId: "other", bindingId: source.binding.id },
						};
					},
				};
				changes[fault]();
				release.resolve();
				await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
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
		"recovers committed rename followed by %s",
		async (fault) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const gate = new CheckoutProtocol(source.binding);
				const abort = new AbortController();
				const { result } = await root.run(
					(scope) =>
						new BindingCheckouts(root, gate, {
							rename: commitRenameFault(fault, () => {
								abort.abort(new Error("After checkout commit"));
							}),
						}).checkout(source.input, scope),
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

			const { result } = await root.run((scope) =>
				new BindingCheckouts(root, gate, {
					rename: (from, to) => {
						nodeAtomicMetadataIo.rename(from, to);
						gate.committed = true;
						failures[fault]();
					},
				}).checkout(source.input, scope),
			);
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
		{ target: "binding", phase: "post-check" },
		{ target: "namespace", phase: "close" },
		{ target: "operation", phase: "close" },
		{ target: "binding", phase: "close" },
	] as const)("recovers $target lock $phase failures", async ({ target, phase }) => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			let committed = false;
			const admitted = await StoreRoot.open(root.path, {
				locks: closingCreateLocks(root, target, phase, () => committed),
			});
			try {
				const { result } = await admitted.run((scope) =>
					new BindingCheckouts(admitted, new CheckoutProtocol(source.binding), {
						rename: (from, to) => {
							nodeAtomicMetadataIo.rename(from, to);
							committed = true;
						},
					}).checkout(source.input, scope),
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
			const native = new Error("Committed rename failed after corrupt write");
			const failure = await aggregateFailure(
				root.run((scope) =>
					new BindingCheckouts(root, new CheckoutProtocol(source.binding), {
						recordIo: corruptingCommitIo(),
						rename: (from, to) => {
							nodeAtomicMetadataIo.rename(from, to);
							throw native;
						},
					}).checkout(source.input, scope),
				),
			);
			const errors: readonly unknown[] = failure.errors;
			expect({
				primaryFirst: errors[0] === failure.cause,
				atomic: failure.cause instanceof AtomicFileError,
				secondary: errors[1] instanceof StorageRecordError,
				count: errors.length,
			}).toStrictEqual({ primaryFirst: true, atomic: true, secondary: true, count: 2 });
			const owned = ownBindingCheckout(source.input, root.identity.storageId);
			const text = await readFile(root.operationPaths(owned.operation).record, "utf8");
			expect(text.trim()).toBe("{}");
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
