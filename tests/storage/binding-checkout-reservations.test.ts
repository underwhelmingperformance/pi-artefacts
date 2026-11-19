import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import {
	BindingCheckoutConflictError,
	decodeBindingCheckoutRecord,
	ownBindingCheckout,
} from "../../src/domain/binding-checkout.ts";
import { BindingCreateConflictError } from "../../src/domain/binding-create.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { PublicationConflictError } from "../../src/domain/publication.ts";
import { ReferenceAttachmentConflictError } from "../../src/domain/reference-attachment.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import {
	PublicationOperationLimitError,
	PublicationPartialOperationError,
} from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutRecord, checkoutSource, CheckoutProtocol } from "./binding-checkout-fixtures.ts";
import { createInput, interruptedReservation } from "./binding-create-fixtures.ts";
import { publicationInput } from "./publication-fixtures.ts";
import { attachmentInput } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

describe("binding checkout reservations", () => {
	it("shares one concurrent reservation and replays the original origin after restart without recopying edits", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const [first, second] = await root.run((scope) =>
				Promise.all([
					new BindingCheckouts(root, gate).checkout(source.input, scope),
					new BindingCheckouts(root, gate).checkout(source.input, scope),
				]),
			);
			expect(second).toStrictEqual(first);
			await writeFile(join(first.result.binding.draft.directory, "index.html"), "edited clone");
			const reopened = await StoreRoot.open(root.path);
			try {
				const originalGate = new CheckoutProtocol(source.binding);
				await expect(
					reopened.run((scope) =>
						new BindingCheckouts(reopened, originalGate).checkout(
							{ ...source.input, origin: { ...source.input.origin, anchorEntryId: "retry-anchor" } },
							scope,
						),
					),
				).resolves.toStrictEqual(first);
				expect(originalGate.consumed).toStrictEqual([{ origin: source.input.origin, result: first.result }]);
				originalGate.active = false;
				await expect(
					reopened.run((scope) => new BindingCheckouts(reopened, originalGate).checkout(source.input, scope)),
				).resolves.toStrictEqual(first);
			} finally {
				await reopened.close();
			}
			await expect(readFile(join(first.result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe(
				"edited clone",
			);
		});
	});

	it("persists allocation before the per-ID lock and resumes the same reserved dirty clone", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const { operation } = ownBindingCheckout(source.input, root.identity.storageId);
			const lock = await root.locks.acquire(root.operationPaths(operation).lock);
			const reserved = Promise.withResolvers<void>();
			const before = await readdir(root.paths.drafts);
			const pending = root.run((scope) =>
				new BindingCheckouts(root, gate, {
					recordIo: {
						...nodeAtomicFileIo,
						rename: async (from, to) => {
							await nodeAtomicFileIo.rename(from, to);
							reserved.resolve();
						},
					},
				}).checkout(source.input, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await reserved.promise;
				const record = await checkoutRecord(root, source.input);
				expect({ state: record.state, drafts: await readdir(root.paths.drafts) }).toStrictEqual({
					state: "reserved",
					drafts: before,
				});
				await lock.close();
				await expect(pending).resolves.toStrictEqual({ ...record, state: "committed" });
			} finally {
				await lock.close();
				await Promise.allSettled([pending]);
			}
		});
	});

	it("preserves a conflicting valid record substituted while awaiting the per-ID lock", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			const owned = ownBindingCheckout(source.input, root.identity.storageId);
			const lock = await root.locks.acquire(root.operationPaths(owned.operation).lock);
			const reserved = Promise.withResolvers<void>();
			const pending = root.run((scope) =>
				new BindingCheckouts(root, gate, {
					recordIo: {
						...nodeAtomicFileIo,
						rename: async (from, to) => {
							await nodeAtomicFileIo.rename(from, to);
							reserved.resolve();
						},
					},
				}).checkout(source.input, scope),
			);
			void Promise.allSettled([pending]);
			try {
				await reserved.promise;
				const record = await checkoutRecord(root, source.input);
				const other = ownBindingCheckout(
					{ ...source.input, request: { ...source.input.request, ref: source.second.version.ref } },
					root.identity.storageId,
				);
				const substituted = decodeBindingCheckoutRecord(
					{
						...record,
						request: other.request,
						requestDigest: other.requestDigest,
						result: {
							binding: {
								...record.result.binding,
								selectedVersion: other.request.ref,
								draft: { ...record.result.binding.draft, sourceVersion: other.request.ref },
							},
						},
					},
					owned.operation,
				);
				const text = JSON.stringify(substituted);
				await writeFile(root.operationPaths(owned.operation).record, text);
				await lock.close();
				await expect(pending).rejects.toStrictEqual(new BindingCheckoutConflictError("operation"));
				await expect(readFile(root.operationPaths(owned.operation).record, "utf8")).resolves.toBe(text);
				expect(gate.consumed).toStrictEqual([]);
			} finally {
				await lock.close();
				await Promise.allSettled([pending]);
			}
		});
	});

	it.each(["ref", "workspace", "generation"] as const)("rejects conflicting %s reuse", async (change) => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const checkout = new BindingCheckouts(root, new CheckoutProtocol(source.binding));
			await root.run((scope) => checkout.checkout(source.input, scope));
			const original = await checkoutRecord(root, source.input);
			const otherGeneration = source.first.successorBinding.generation;
			const changes = {
				ref: { ...source.input, request: { ...source.input.request, ref: source.second.version.ref } },
				workspace: { ...source.input, workspaceId: "other-workspace" },
				generation: {
					...source.input,
					origin: { ...source.input.origin, bindingGeneration: otherGeneration },
					request: { ...source.input.request, expectedBindingGeneration: otherGeneration },
				},
			};
			await expect(root.run((scope) => checkout.checkout(changes[change], scope))).rejects.toStrictEqual(
				new BindingCheckoutConflictError("operation"),
			);
			await expect(checkoutRecord(root, source.input)).resolves.toStrictEqual(original);
		});
	});

	it.each(["create", "attach", "publish"] as const)(
		"rejects cross-method %s reuse in both directions",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const { input } = source;
				const gate = new CheckoutProtocol(source.binding);
				const checkout = new BindingCheckouts(root, gate);
				const create = {
					...createInput(),
					operationId: input.operationId,
					origin: {
						sessionId: input.origin.sessionId,
						consumerId: input.origin.consumerId,
						anchorEntryId: input.origin.anchorEntryId,
					},
				};
				const attach = {
					...attachmentInput(source.first.version.ref),
					operationId: input.operationId,
					origin: {
						sessionId: input.origin.sessionId,
						consumerId: input.origin.consumerId,
						anchorEntryId: input.origin.anchorEntryId,
					},
				};
				const publish = { ...publicationInput(), operationId: input.operationId, origin: input.origin };
				const actions = {
					create: (operationId: typeof input.operationId) =>
						root.run((scope) =>
							new BindingCreates(root, { validate: () => true, consume: () => {} }).create(
								{ ...create, operationId },
								scope,
							),
						),
					attach: (operationId: typeof input.operationId) =>
						root.run((scope) =>
							new ReferenceAttachments(root, { validate: () => true, consume: () => {} }).attach(
								{ ...attach, operationId },
								scope,
							),
						),
					publish: (operationId: typeof input.operationId) =>
						root.run((scope) =>
							new Publications(root, {
								eligible: (candidate) => gate.eligible(candidate),
								validate: () => gate.binding,
								consume: () => {},
							}).publish(
								{
									...publish,
									operationId,
									origin: { ...input.origin, bindingGeneration: gate.binding.generation },
									request: {
										...publish.request,
										bindingId: input.request.bindingId,
										expectedBindingGeneration: gate.binding.generation,
										base_version: source.second.version.ref.version,
									},
								},
								scope,
							),
						),
				};
				const errors = {
					create: new BindingCreateConflictError("operation"),
					attach: new ReferenceAttachmentConflictError("operation"),
					publish: new PublicationConflictError("operation"),
				};
				await root.run((scope) => checkout.checkout(input, scope));
				await expect(actions[kind](input.operationId)).rejects.toStrictEqual(errors[kind]);
				const otherId = newOperationId();
				await actions[kind](otherId);
				await expect(
					root.run((scope) => checkout.checkout({ ...input, operationId: otherId }, scope)),
				).rejects.toStrictEqual(new BindingCheckoutConflictError("operation"));
			});
		},
	);

	it("charges reserved records to shared capacity and preserves unknown partial data", async () => {
		await withReferenceStore(async (root) => {
			const source = await checkoutSource(root);
			const gate = new CheckoutProtocol(source.binding);
			await expect(
				root.run((scope) =>
					new BindingCheckouts(root, gate, { recordIo: interruptedReservation() }).checkout(source.input, scope),
				),
			).rejects.toBeInstanceOf(AtomicFileError);
			const record = await checkoutRecord(root, source.input);
			const names = await readdir(root.paths.operations);
			const maximum = new Set(names.map((name) => name.split(".")[0])).size * 2 + 1;
			const capped = new BindingCheckouts(root, gate, {
				operationLimits: { entries: maximum, recordBytes: 1_048_576 },
			});
			await expect(
				root.run((scope) => capped.checkout({ ...source.input, operationId: newOperationId() }, scope)),
			).rejects.toStrictEqual(new PublicationOperationLimitError("entries", maximum));
			await expect(root.run((scope) => capped.checkout(source.input, scope))).resolves.toStrictEqual({
				...record,
				state: "committed",
			});
			const partial = { ...source.input, operationId: newOperationId() };
			const owned = ownBindingCheckout(partial, root.identity.storageId);
			const path = root.operationPaths(owned.operation).capture;
			await mkdir(path);
			await writeFile(join(path, "unknown"), "keep");
			await expect(
				root.run((scope) => new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(partial, scope)),
			).rejects.toBeInstanceOf(PublicationPartialOperationError);
			expect({
				names: await readdir(path),
				content: await readFile(join(path, "unknown"), "utf8"),
			}).toStrictEqual({ names: ["unknown"], content: "keep" });
		});
	});

	it.each(["missing-generation", "wrong-origin", "invalid-ref", "extra-field"] as const)(
		"rejects %s before admission",
		async (change) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const { input } = source;
				const before = await readdir(root.paths.operations);
				const changes = {
					"missing-generation": { ...input, request: { bindingId: input.request.bindingId, ref: input.request.ref } },
					"wrong-origin": {
						...input,
						origin: { ...input.origin, bindingGeneration: source.first.successorBinding.generation },
					},
					"invalid-ref": { ...input, request: { ...input.request, ref: { ...input.request.ref, version: 0 } } },
					"extra-field": { ...input, request: { ...input.request, feedback: "pi" } },
				};
				await expect(
					root.run((scope) =>
						new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(changes[change], scope),
					),
				).rejects.toBeInstanceOf(InputValidationError);
				await expect(readdir(root.paths.operations)).resolves.toStrictEqual(before);
			});
		},
	);
});
