import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { checkoutOwner, ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import { PublicationConflictError } from "../../src/domain/publication.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceProtectionError, RetainedReferences } from "../../src/storage/retained-references.ts";
import { checkoutRecord, checkoutSource, CheckoutProtocol } from "./binding-checkout-fixtures.ts";
import { blockedDraftClose } from "./binding-create-fixtures.ts";
import { publicationInput } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("binding checkout lifecycle", () => {
	it("owns request and original origin before admission", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const original = structuredClone(source.input);
			const result = await root.run((scope) => {
				const pending = new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope);
				Reflect.set(source.input.request.ref, "version", 99);
				Reflect.set(source.input.request, "expectedBindingGeneration", source.first.successorBinding.generation);
				Reflect.set(source.input.origin, "anchorEntryId", "different");
				Reflect.set(source.input, "workspaceId", "different");
				return pending;
			});
			const record = await checkoutRecord(root, original);
			expect({
				request: record.request,
				origin: record.origin,
				workspaceId: record.workspaceId,
				ref: result.result.binding.selectedVersion,
				digest: record.requestDigest,
			}).toStrictEqual({
				request: original.request,
				origin: original.origin,
				workspaceId: original.workspaceId,
				ref: original.request.ref,
				digest: ownBindingCheckout(original, root.identity.storageId).requestDigest,
			});
		});
	});

	it("retains the exact source and bundle before copying outside reference and namespace fences", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const ledger = new RetainedReferences(root);
			const before = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pending = root.run((scope) =>
				new BindingCheckouts(root, gate, {
					drafts: {
						destinationIo: blockedDraftClose(() => {
							entered.resolve();
						}, release.promise),
					},
				}).checkout(source.input, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await entered.promise;
				const record = await checkoutRecord(root, source.input);
				const during = await root.run((scope) => ledger.run(scope, (fence) => fence.inspect()));
				const target = {
					kind: "published",
					ref: source.first.version.ref,
					libraryBundleId: source.first.version.libraryBundleId,
				};
				expect(during).toStrictEqual({
					...before,
					revision: before.revision + 2,
					records: [
						...before.records,
						{
							id: `checkout:${operationKeyDigest(record.operation)}:${source.first.version.ref.artefactId}:${source.first.version.ref.version}`,
							owner: { kind: "operation", operation: record.operation },
							target,
						},
						{
							id: `draft:${record.result.binding.draft.id}`,
							owner: {
								kind: "draft",
								sessionId: source.input.origin.sessionId,
								draftId: record.result.binding.draft.id,
								generation: record.result.binding.generation,
								recordId: record.result.binding.id,
							},
							target,
						},
					],
				});
				await expect(
					root.run((scope) => ledger.run(scope, (fence) => fence.tombstoneUnretained(source.first.version.ref))),
				).rejects.toBeInstanceOf(ReferenceProtectionError);
				const lock = await root.locks.acquire(join(root.paths.locks, "operations.lock"));
				await lock.close();
				release.resolve();
				await expect(pending).resolves.toStrictEqual({ ...record, state: "committed" });
			} finally {
				release.resolve();
				await Promise.allSettled([pending]);
			}
		});
	});

	it("requires independent global head CAS when publishing a checked-out historical draft", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const { result: checked } = await root.run((scope) =>
				new BindingCheckouts(root, gate).checkout(source.input, scope),
			);
			const record = await checkoutRecord(root, source.input);
			const collected = await root.run((scope) =>
				new Drafts(root).collect({ id: checked.binding.draft.id, owner: checkoutOwner(record) }, scope),
			);
			const input = {
				...publicationInput(),
				operationId: newOperationId(),
				origin: { ...source.input.origin, bindingGeneration: checked.binding.generation },
				request: {
					bindingId: checked.binding.id,
					expectedBindingGeneration: checked.binding.generation,
					base_version: checked.binding.selectedVersion.version,
					versionDescription: "Historical draft",
					source: { kind: "files", files: collected },
				},
			};
			const publisher = new Publications(root, {
				eligible: (candidate) => gate.eligible(candidate),
				validate: () => gate.binding,
				consume: (_origin, result) => {
					gate.binding = result.successorBinding;
				},
			});
			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toBeInstanceOf(
				PublicationConflictError,
			);
			const published = await root.run((scope) =>
				publisher.publish(
					{
						...input,
						operationId: newOperationId(),
						request: { ...input.request, base_version: source.second.version.ref.version },
					},
					scope,
				),
			);
			expect({
				ref: published.version.ref,
				bindingId: published.successorBinding.id,
				feedback: published.successorBinding.feedback,
			}).toStrictEqual({
				ref: { artefactId: source.binding.artefactId, version: 4 },
				bindingId: source.binding.id,
				feedback: source.binding.feedback,
			});
			await expect(readFile(join(source.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
				"<h1>New head</h1>",
			);
		});
	});
});
