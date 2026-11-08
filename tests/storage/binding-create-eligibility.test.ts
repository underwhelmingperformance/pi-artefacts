import { readdir } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { CommittedBinding, CreateOrigin } from "../../src/domain/binding-create.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { commitStage, createInput, createRecord, CreateProtocol } from "./binding-create-fixtures.ts";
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
		"returns confirmed storage facts after rename failure and throwing validation for %s calls",
		async (mode) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const gate = new UnavailableCreateProtocol();
				const renameFailure = new Error("Rename committed before reporting failure");
				const creates = new BindingCreates(root, gate, {
					rename: (source, destination) => {
						nodeAtomicMetadataIo.rename(source, destination);
						gate.unavailable = true;
						throw renameFailure;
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
				operations: await readdir(root.paths.operations),
				drafts: await readdir(root.paths.drafts),
				consumed: gate.consumed,
			}).toStrictEqual({ operations: [], drafts: [], consumed: [] });
		});
	});

	it("preserves a thrown final pre-commit validation failure as the actual atomic error cause", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new UnavailableCreateProtocol();
			const staged = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const creates = new BindingCreates(root, gate, { recordIo: commitStage(staged.resolve, release.promise) });
			const pending = root.run((scope) => creates.create(input, scope));
			void Promise.allSettled([pending]);
			await staged.promise;
			const record = await createRecord(root, input);
			gate.unavailable = true;
			release.resolve();
			await expect(pending).rejects.toStrictEqual(
				new AtomicFileError("io", root.operationPaths(record.operation).record, { cause: gate.failure }),
			);
			expect({ record: await createRecord(root, input), consumed: gate.consumed }).toStrictEqual({
				record,
				consumed: [],
			});
		});
	});
});
