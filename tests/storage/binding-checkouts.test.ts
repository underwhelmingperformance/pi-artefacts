import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { BindingCheckoutConflictError, checkoutOwner } from "../../src/domain/binding-checkout.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { checkoutRecord, checkoutSource, CheckoutProtocol } from "./binding-checkout-fixtures.ts";
import { commitStage } from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("binding checkouts", () => {
	it.each(["pi", "consumer"] as const)(
		"selects historical HTML bytes with the original %s route, draft and head unchanged",
		async (feedback) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root, feedback);
				const gate = new CheckoutProtocol(source.binding);
				await writeFile(join(source.binding.draft.directory, source.entry), "old dirty draft");
				const manifestPath = root.artefactPaths(source.binding.artefactId).manifest;
				const manifest = await readFile(manifestPath, "utf8");
				const { result } = await root.run((scope) => new BindingCheckouts(root, gate).checkout(source.input, scope));
				expect(result).toStrictEqual({
					binding: {
						...source.binding,
						generation: result.binding.generation,
						selectedVersion: source.first.version.ref,
						draft: {
							id: result.binding.draft.id,
							directory: join(root.paths.drafts, result.binding.draft.id, "files"),
							entryFile: source.entry,
							sourceVersion: source.first.version.ref,
						},
					},
				});
				expect(result.binding.generation).not.toBe(source.binding.generation);
				expect(result.binding.draft.id).not.toBe(source.binding.draft.id);
				const record = await checkoutRecord(root, source.input);
				const files = await root.run((scope) =>
					new Drafts(root).collect({ id: result.binding.draft.id, owner: checkoutOwner(record) }, scope),
				);
				expect({
					files: OwnedFiles.filesOf(files),
					old: await readFile(join(source.binding.draft.directory, source.entry), "utf8"),
					manifest: await readFile(manifestPath, "utf8"),
				}).toStrictEqual({ files: OwnedFiles.filesOf(new OwnedFiles(source.files)), old: "old dirty draft", manifest });
				expect(checkoutOwner(record)).toStrictEqual({
					artefactId: source.binding.artefactId,
					bindingId: source.binding.id,
					generation: result.binding.generation,
					sessionId: source.input.origin.sessionId,
					workspaceId: source.input.workspaceId,
				});
			});
		},
	);

	it("rejects a generation race at the atomic commit without changing the binding", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const staged = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pending = root.run((scope) =>
				new BindingCheckouts(root, gate, { recordIo: commitStage(staged.resolve, release.promise) }).checkout(
					source.input,
					scope,
				),
			);
			void Promise.allSettled([pending]);
			await staged.promise;
			gate.binding = {
				...source.binding,
				generation: draftIdentifier("generation", "generation_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
			};
			release.resolve();
			await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
			const record = await checkoutRecord(root, source.input);
			expect({
				state: record.state,
				binding: gate.binding,
				consumed: gate.consumed,
			}).toStrictEqual({ state: "reserved", binding: gate.binding, consumed: [] });
		});
	});

	it("commits only one of two independent operations expecting the same binding generation", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const outcomes = await Promise.allSettled([
				root.run((scope) => new BindingCheckouts(root, gate).checkout(source.input, scope)),
				root.run((scope) =>
					new BindingCheckouts(root, gate).checkout({ ...source.input, operationId: newOperationId() }, scope),
				),
			]);
			expect(outcomes.map((outcome) => outcome.status).toSorted()).toStrictEqual(["fulfilled", "rejected"]);
			const successes = outcomes.filter((outcome) => outcome.status === "fulfilled");
			expect(gate.consumed.map((entry) => entry.result)).toStrictEqual(
				successes.map((outcome) => outcome.value.result),
			);
			expect(gate.consumed.map((entry) => entry.result.binding)).toStrictEqual([gate.binding]);
		});
	});

	it("rejects a version belonging to another artefact before reserving", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const ref = {
				...source.first.version.ref,
				artefactId: draftIdentifier("artefact", "artefact_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
			};
			await expect(
				root.run((scope) =>
					new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(
						{ ...source.input, request: { ...source.input.request, ref } },
						scope,
					),
				),
			).rejects.toStrictEqual(new BindingCheckoutConflictError("binding"));
		});
	});
});
