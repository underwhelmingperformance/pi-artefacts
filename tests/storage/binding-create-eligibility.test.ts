import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { BindingCreateConflictError } from "../../src/domain/binding-create.ts";
import type { CommittedBinding, CreateOrigin } from "../../src/domain/binding-create.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import {
	observeCreates,
	pauseCreateCommit,
	createInput,
	createRecord,
	CreateProtocol,
} from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

class UnavailableCreateProtocol extends CreateProtocol {
	unavailable = false;
	readonly failure = new Error("Ancestry unavailable", { cause: new Error("Session reader failed") });
	override validate(origin: CreateOrigin): boolean {
		if (this.unavailable) {
			throw this.failure;
		}
		return super.validate(origin);
	}
}

function invokeCreate(
	root: StoreRoot,
	creates: BindingCreates,
	input: ReturnType<typeof createInput>,
	mode: "awaited" | "detached",
): Promise<CommittedBinding | string> {
	if (mode === "awaited") {
		return root.run((scope) => creates.create(input, scope));
	}
	return root.run((scope) => {
		void creates.create(input, scope);
		return Promise.resolve("callback returned");
	});
}

describe("binding create post-commit eligibility", () => {
	it.each(["awaited", "detached"] as const)(
		"returns confirmed storage facts after a lost commit reply and throwing validation for %s calls",
		async (mode) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const gate = new UnavailableCreateProtocol();
				const commitFailure = new Error("Database committed before reporting failure");
				const creates = new BindingCreates(root, gate);
				observeCreates(root, {
					afterCommit: () => {
						gate.unavailable = true;
						throw commitFailure;
					},
				});
				const output = await invokeCreate(root, creates, input, mode);
				const record = await createRecord(root, input);
				const expected = { awaited: record.result, detached: "callback returned" };
				expect({ output, state: record.state, consumed: gate.consumed }).toStrictEqual({
					output: expected[mode],
					state: "committed",
					consumed: [],
				});
			});
		},
	);

	it.each(["awaited", "detached"] as const)(
		"replays the committed core with unavailable eligibility for %s calls",
		async (mode) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const committed = await root.run((scope) =>
					new BindingCreates(root, new CreateProtocol()).create(input, scope),
				);
				const gate = new UnavailableCreateProtocol();
				gate.unavailable = true;
				const output = await invokeCreate(root, new BindingCreates(root, gate), input, mode);
				const expected = { awaited: committed, detached: "callback returned" };
				expect({ output, consumed: gate.consumed }).toStrictEqual({ output: expected[mode], consumed: [] });
			});
		},
	);

	it("preserves a thrown pre-reservation validation failure and its cause", async () => {
		await withReferenceStore(async (root) => {
			const gate = new UnavailableCreateProtocol();
			gate.unavailable = true;
			await expect(root.run((scope) => new BindingCreates(root, gate).create(createInput(), scope))).rejects.toBe(
				gate.failure,
			);
			expect({
				operations: await root.run((scope) => root.publications(scope).receipts(1)),
				drafts: await readdir(root.paths.drafts),
				consumed: gate.consumed,
			}).toStrictEqual({ operations: { items: [] }, drafts: [], consumed: [] });
		});
	});

	it("preserves a thrown final pre-commit validation failure during database approval", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new UnavailableCreateProtocol();
			const staged = pauseCreateCommit(root);
			const creates = new BindingCreates(root, gate);
			const pending = root.run((scope) => creates.create(input, scope));
			void Promise.allSettled([pending]);
			await staged.entered;
			const record = await createRecord(root, input);
			gate.unavailable = true;
			staged.release();
			await expect(pending).rejects.toBe(gate.failure);
			expect({ record: await createRecord(root, input), consumed: gate.consumed }).toStrictEqual({
				record,
				consumed: [],
			});
		});
	});
});

describe("binding create worker approval", () => {
	it("refuses a change of revision during commit approval", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new CreateProtocol();
			let revision = 0;
			const creates = new BindingCreates(root, {
				get revision() {
					return revision;
				},
				validate: (origin) => gate.validate(origin),
				beforeCommit: () => {
					revision += 1;
				},
				consume: (origin, result) => {
					gate.consume(origin, result);
				},
			});
			await expect(root.run((scope) => creates.create(input, scope))).rejects.toBeInstanceOf(
				BindingCreateConflictError,
			);
			const record = await createRecord(root, input);
			expect({ state: record.state, consumed: gate.consumed }).toStrictEqual({ state: "reserved", consumed: [] });
		});
	});

	it("retries a deferred worker approval after releasing both locks", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new CreateProtocol();
			const staged = pauseCreateCommit(root);
			const locks: string[] = [];
			const creates = new BindingCreates(root, {
				validate: (origin) => gate.validate(origin),
				refresh: async (origin, scope) => {
					const reserved = await createRecord(root, input);
					locks.push(
						await root.locks.probe(root.operationPaths(reserved.operation).lock),
						await root.locks.probe(join(root.paths.locks, "operations.lock")),
					);
					await expect(root.publications(scope).read(reserved.operation)).resolves.toStrictEqual(reserved);
					gate.active = true;
					return gate.validate(origin);
				},
				consume: (origin, result) => {
					gate.consume(origin, result);
				},
			});
			const pending = root.run((scope) => creates.create(input, scope));
			void Promise.allSettled([pending]);
			await staged.entered;
			const reservation = await createRecord(root, input);
			gate.active = false;
			staged.release();
			const result = await pending;
			expect({ locks, record: await createRecord(root, input), consumed: gate.consumed }).toStrictEqual({
				locks: ["free", "free"],
				record: { ...reservation, state: "committed", result },
				consumed: [{ origin: input.origin, result }],
			});
		});
	});
});
