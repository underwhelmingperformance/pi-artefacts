import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	bindingCreateOwner,
	BindingCreateConflictError,
	decodeBindingCreateRecord,
} from "../../src/domain/binding-create.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { PublicationConflictError } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { PublicationOperationLimitError } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, createRecord, CreateProtocol } from "./binding-create-fixtures.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const invalidOwnerScopes = [
	{ field: "sessionId", session: { sessionId: "invalid\u007Fscope" }, workspace: {} },
	{ field: "workspaceId", session: {}, workspace: { workspaceId: "invalid\u007Fscope" } },
] as const;

describe("binding creates", () => {
	it.each(["markdown", "md", "svg"])("rejects %s create formats before allocation", async (format) => {
		await withReferenceStore(async (root) => {
			const before = await readdir(root.path, { recursive: true });
			const input = createInput();
			await expect(
				root.run((scope) =>
					new BindingCreates(root, new CreateProtocol()).create(
						{
							...input,
							request: { ...input.request, format },
						},
						scope,
					),
				),
			).rejects.toBeInstanceOf(InputValidationError);
			await expect(readdir(root.path, { recursive: true })).resolves.toStrictEqual(before);
		});
	});

	it.each(invalidOwnerScopes)(
		"rejects invalid draft-owner $field before reservation",
		async ({ session, workspace }) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const malformed = { ...input, ...workspace, origin: { ...input.origin, ...session } };
				const before = await readdir(root.path, { recursive: true });
				const creates = new BindingCreates(root, new CreateProtocol());

				await expect(root.run((scope) => creates.create(malformed, scope))).rejects.toThrow(InputValidationError);
				const after = await readdir(root.path, { recursive: true });
				expect(after.toSorted()).toStrictEqual(before.toSorted());

				const result = await root.run((scope) => creates.create(input, scope));
				const record = await createRecord(root, input);
				expect({
					result,
					operations: await readdir(root.paths.operations),
					drafts: await readdir(root.paths.drafts),
				}).toStrictEqual({
					result: record.result,
					operations: [basename(root.operationPaths(record.operation).record)],
					drafts: [result.binding.draft.id],
				});
			});
		},
	);

	it.each(invalidOwnerScopes)("rejects stored invalid draft-owner $field", async ({ session, workspace }) => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
			const record = await createRecord(root, input);
			const malformed = {
				...record,
				operation: { ...record.operation, ...session },
				origin: { ...record.origin, ...session },
				result: {
					binding: { ...record.result.binding, feedback: { ...record.result.binding.feedback, ...session } },
					initialArtefact: { ...record.result.initialArtefact, ...session, ...workspace },
				},
			};

			expect(() => decodeBindingCreateRecord(malformed)).toThrow(StorageRecordError);
		});
	});

	it.each([
		{ format: "html", entryFile: "index.html", feedback: "pi" },
		{ format: "html", entryFile: "index.html", feedback: "consumer" },
	] as const)(
		"materialises an empty $format draft with fixed $feedback feedback",
		async ({ format, entryFile, feedback }) => {
			await withReferenceStore(async (root) => {
				const input = createInput(format, feedback);
				const gate = new CreateProtocol();
				const result = await root.run((scope) => new BindingCreates(root, gate).create(input, scope));
				const { binding } = result;
				const destinations = {
					pi: { kind: "pi", sessionId: "session", bindingId: binding.id },
					consumer: { kind: "consumer", sessionId: "session", bindingId: binding.id, consumerId: "consumer" },
				};
				expect(result).toStrictEqual({
					binding: {
						id: binding.id,
						artefactId: binding.artefactId,
						generation: binding.generation,
						feedback: destinations[feedback],
						draft: { id: binding.draft.id, directory: join(root.paths.drafts, binding.draft.id, "files"), entryFile },
					},
					initialArtefact: {
						format,
						title: "Title",
						description: "Description",
						workspaceId: "workspace",
						sessionId: "session",
					},
				});
				const record = await createRecord(root, input);
				const metadata: unknown = JSON.parse(
					await readFile(join(root.paths.drafts, binding.draft.id, "metadata.json"), "utf8"),
				);
				expect({
					bytes: await readFile(join(binding.draft.directory, entryFile), "utf8"),
					artefacts: await readdir(root.paths.artefacts),
					references: await readdir(root.paths.references),
					record,
					metadata,
				}).toStrictEqual({
					bytes: "",
					artefacts: [],
					references: [],
					record: {
						schemaVersion: 1,
						kind: "create",
						operation: record.operation,
						origin: input.origin,
						requestDigest: record.requestDigest,
						state: "committed",
						result,
					},
					metadata: {
						schemaVersion: 1,
						storageId: root.identity.storageId,
						id: binding.draft.id,
						owner: bindingCreateOwner(record),
						format,
					},
				});
				expect(gate.consumed).toStrictEqual([{ origin: input.origin, result }]);
				const expected = structuredClone(result);
				Reflect.set(result.binding.feedback, "sessionId", "mutated");
				Reflect.set(result.initialArtefact, "title", "mutated");
				await expect(root.run((scope) => new BindingCreates(root, gate).create(input, scope))).resolves.toStrictEqual(
					expected,
				);
				expect(gate.consumed).toStrictEqual([{ origin: input.origin, result: expected }]);
			});
		},
	);

	it("retains one allocation through concurrent calls, restart, and replay from another anchor", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const gate = new CreateProtocol();
			const [first, second] = await root.run((scope) =>
				Promise.all([
					new BindingCreates(root, gate).create(input, scope),
					new BindingCreates(root, gate).create(input, scope),
				]),
			);
			expect(second).toStrictEqual(first);
			const reopened = await StoreRoot.open(root.path);
			try {
				await expect(
					reopened.run((scope) =>
						new BindingCreates(reopened, gate).create(
							{ ...input, origin: { ...input.origin, anchorEntryId: "different" } },
							scope,
						),
					),
				).resolves.toStrictEqual(first);
			} finally {
				await reopened.close();
			}
			await expect(readdir(root.paths.drafts)).resolves.toStrictEqual([first.binding.draft.id]);
			const record = await createRecord(root, input);
			await expect(readdir(root.paths.operations)).resolves.toStrictEqual([
				basename(root.operationPaths(record.operation).record),
			]);
			expect(gate.consumed).toStrictEqual([{ origin: input.origin, result: first }]);
		});
	});

	it.each([{ title: "different" }, { description: "different" }, { feedback: "consumer" }] as const)(
		"rejects conflicting public semantics %j without changing the committed binding",
		async (change) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const creates = new BindingCreates(root, new CreateProtocol());
				const result = await root.run((scope) => creates.create(input, scope));
				await expect(
					root.run((scope) => creates.create({ ...input, request: { ...input.request, ...change } }, scope)),
				).rejects.toStrictEqual(new BindingCreateConflictError("operation"));
				const record = await createRecord(root, input);
				expect(record.result).toStrictEqual(result);
			});
		},
	);

	it("rejects a changed workspace without rerouting the creator owner", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			const creates = new BindingCreates(root, new CreateProtocol());
			const result = await root.run((scope) => creates.create(input, scope));
			await expect(
				root.run((scope) => creates.create({ ...input, workspaceId: "other" }, scope)),
			).rejects.toStrictEqual(new BindingCreateConflictError("operation"));
			const record = await createRecord(root, input);
			await expect(
				root.run((scope) =>
					new Drafts(root).reopen({ id: result.binding.draft.id, owner: bindingCreateOwner(record) }, scope),
				),
			).resolves.toStrictEqual(result.binding.draft);
		});
	});

	it.each(["create", "publish"] as const)(
		"rejects cross-method reuse after %s and leaves publication inspection scoped",
		async (firstKind) => {
			await withReferenceStore(async (root) => {
				const input = createInput();
				const publish = { ...publicationInput(), operationId: input.operationId };
				const creates = new BindingCreates(root, new CreateProtocol());
				const publications = new Publications(root, new PublicationProtocol());
				const actions = {
					create: {
						first: () => root.run((scope) => creates.create(input, scope)),
						second: () => root.run((scope) => publications.publish(publish, scope)),
						error: new PublicationConflictError("operation"),
					},
					publish: {
						first: () => root.run((scope) => publications.publish(publish, scope)),
						second: () => root.run((scope) => creates.create(input, scope)),
						error: new BindingCreateConflictError("operation"),
					},
				};
				await actions[firstKind].first();
				await expect(actions[firstKind].second()).rejects.toStrictEqual(actions[firstKind].error);
			});
		},
	);

	it("keeps publication operations and pages limited to publications in a mixed namespace", async () => {
		await withReferenceStore(async (root) => {
			const input = createInput();
			await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
			const publish = publicationInput();
			const publications = new Publications(root, new PublicationProtocol());
			await root.run((scope) => publications.publish(publish, scope));
			const originScope = { sessionId: "session", consumerId: "consumer" };
			await expect(
				root.run((scope) => publications.operation(originScope, input.operationId, scope)),
			).rejects.toStrictEqual(new PublicationConflictError("operation"));
			const inspected = await root.run((scope) => publications.operation(originScope, publish.operationId, scope));
			await expect(root.run((scope) => publications.operations(originScope, {}, scope))).resolves.toStrictEqual({
				items: [inspected],
			});
		});
	});

	it.each(["create", "publish"] as const)("shares namespace capacity with %s admissions", async (lastKind) => {
		await withReferenceStore(async (root) => {
			const operationLimits = { entries: 5, recordBytes: 1_048_576 };
			const creates = new BindingCreates(root, new CreateProtocol(), { operationLimits });
			const publications = new Publications(root, new PublicationProtocol(), { operationLimits });
			const result = await root.run((scope) => creates.create(createInput(), scope));
			await root.run((scope) => publications.publish(publicationInput(), scope));
			const calls = {
				create: () => root.run((scope) => creates.create(createInput(), scope)),
				publish: () => root.run((scope) => publications.publish(publicationInput(), scope)),
			};
			await expect(calls[lastKind]()).rejects.toStrictEqual(new PublicationOperationLimitError("entries", 5));
			await expect(readFile(join(result.binding.draft.directory, "index.html"), "utf8")).resolves.toBe("");
		});
	});
});
