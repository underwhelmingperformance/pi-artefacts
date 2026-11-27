/// <reference lib="esnext.error" />

import { chmod, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { CommittedAttachment } from "../../src/domain/reference-attachment.ts";
import { ownReferenceAttachment, ReferenceAttachmentConflictError } from "../../src/domain/reference-attachment.ts";
import { UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createInput, interruptedReservation } from "./binding-create-fixtures.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { attachmentInput, attachmentRecord, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type InitialFailure = "acquire" | "before-acquire" | "after-acquire";
type Invocation = "awaited" | "detached";
type AcquisitionError = "native" | "foreign" | "poisoned" | "prior-conflict";

const semanticConflicts = (["feedback", "workspace", "ref"] as const).flatMap((change) =>
	(["native", "foreign", "poisoned", "prior-conflict"] as const).map((kind) => ({ change, kind })),
);

function acquisitionError(kind: AcquisitionError, cause: Readonly<Error>): Error {
	if (kind === "foreign") {
		const foreign: unknown = runInNewContext("new Error('Foreign acquisition failure', { cause })", { cause });
		if (!Error.isError(foreign)) {
			throw new TypeError("Expected a genuine foreign error");
		}
		return foreign;
	}
	if (kind === "prior-conflict") {
		return Object.defineProperty(new ReferenceAttachmentConflictError("operation"), "cause", { value: cause });
	}
	const failure = new Error("Native acquisition failure", { cause });
	if (kind === "poisoned") {
		Object.setPrototypeOf(
			failure,
			new Proxy(Error.prototype, {
				getPrototypeOf: () => {
					throw new Error("Prototype trap");
				},
			}),
		);
	}
	return failure;
}

async function conflictCauses(
	pending: Promise<unknown>,
	primary: Readonly<Error>,
	nested: Readonly<Error>,
	leaf: Readonly<Error>,
) {
	try {
		await pending;
	} catch (error) {
		if (!Error.isError(error) || !(error instanceof ReferenceAttachmentConflictError)) {
			throw error;
		}
		return {
			kind: error.kind,
			distinct: error !== primary,
			native: Error.isError(error),
			primary: error.cause === primary,
			primaryNative: Error.isError(error.cause),
			nested: primary.cause === nested,
			leaf: nested.cause === leaf,
		};
	}
	throw new Error("Expected a semantic conflict");
}

async function withInitialFailure<Value>(
	root: StoreRoot,
	phase: InitialFailure,
	failure: Readonly<Error>,
	use: (admitted: StoreRoot) => Promise<Value>,
): Promise<Value> {
	const target = join(root.paths.locks, "operations.lock");
	let altered = false;
	const admitted = await StoreRoot.open(root.path, {
		locks: {
			probe: (path) => root.locks.probe(path),
			acquire: async (path, options) => {
				if (path === target && phase === "acquire") {
					throw errorCause(failure);
				}
				const lock = await root.locks.acquire(path, options);
				if (path === target && phase === "after-acquire") {
					await chmod(path, 0o644);
					altered = true;
				}
				return lock;
			},
		},
	});
	try {
		if (phase === "before-acquire") {
			await chmod(target, 0o644);
			altered = true;
		}
		return await use(admitted);
	} finally {
		if (altered) {
			await chmod(target, 0o600);
		}
		await admitted.close();
	}
}

function invoke(
	root: StoreRoot,
	attachments: ReferenceAttachments,
	input: unknown,
	mode: Invocation,
): Promise<CommittedAttachment | string> {
	if (mode === "awaited") {
		return root.run((scope) => attachments.attach(input, scope));
	}
	return root.run((scope) => {
		void attachments.attach(input, scope);
		return Promise.resolve("callback returned");
	});
}

async function combinedFailure(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		if (Error.isError(error) && error instanceof AggregateError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected failed recovery to retain both errors");
}

describe("reference attachment initial admission recovery", () => {
	it.each([
		{ phase: "acquire", mode: "awaited" },
		{ phase: "acquire", mode: "detached" },
		{ phase: "before-acquire", mode: "awaited" },
		{ phase: "before-acquire", mode: "detached" },
		{ phase: "after-acquire", mode: "awaited" },
		{ phase: "after-acquire", mode: "detached" },
	] as const)("recovers the stored origin through initial $phase failure for $mode work", async ({ phase, mode }) => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const committed = await root.run((scope) =>
				new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope),
			);
			const gate = new AttachmentProtocol();
			const retry = { ...input, origin: { ...input.origin, anchorEntryId: "retry-anchor" } };
			const result = await withInitialFailure(
				root,
				phase,
				new Error("Initial namespace acquisition failed"),
				(admitted) => invoke(admitted, new ReferenceAttachments(admitted, gate), retry, mode),
			);
			const outputs = { awaited: committed, detached: "callback returned" };
			expect({
				result,
				consumed: gate.consumed,
				draft: await readFile(join(committed.binding.draft.directory, "index.html"), "utf8"),
			}).toStrictEqual({
				result: outputs[mode],
				consumed: [{ origin: input.origin, result: committed }],
				draft: "original",
			});
		});
	});

	it.each(semanticConflicts)(
		"preserves conflicting $change reuse and the complete $kind acquisition cause chain",
		async ({ change, kind }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				await root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope));
				const changes = {
					feedback: { ...input, request: { ...input.request, feedback: "consumer" } },
					workspace: { ...input, workspaceId: "different" },
					ref: { ...input, request: { ...input.request, ref: { ...input.request.ref, version: 2 } } },
				};
				const record = await attachmentRecord(root, input);
				const path = root.operationPaths(record.operation).record;
				const protectedRecord = await readFile(path, "utf8");
				const leaf = new Error("Original native cause");
				const nested = new Error("Native acquisition context", { cause: leaf });
				const primary = acquisitionError(kind, nested);
				const causes = await conflictCauses(
					withInitialFailure(root, "acquire", primary, (admitted) =>
						admitted.run((scope) =>
							new ReferenceAttachments(admitted, new AttachmentProtocol()).attach(changes[change], scope),
						),
					),
					primary,
					nested,
					leaf,
				);
				expect({
					causes,
					record: await attachmentRecord(root, input),
					text: await readFile(path, "utf8"),
				}).toStrictEqual({
					causes: {
						kind: "operation",
						distinct: true,
						native: true,
						primary: true,
						primaryNative: true,
						nested: true,
						leaf: true,
					},
					record,
					text: protectedRecord,
				});
			});
		},
	);

	it.each(["create", "publish"] as const)("rejects an existing %s record during early recovery", async (kind) => {
		await withReferenceStore(async (root) => {
			const initial = publicationInput();
			const publications = new Publications(root, new PublicationProtocol());
			const source = await root.run((scope) => publications.publish(initial, scope));
			const publish = nextPublication(initial, source);
			const input = {
				...attachmentInput(source.version.ref),
				operationId: publish.operationId,
				origin: {
					sessionId: publish.origin.sessionId,
					consumerId: publish.origin.consumerId,
					anchorEntryId: publish.origin.anchorEntryId,
				},
			};
			const actions = {
				create: () =>
					root.run((scope) =>
						new BindingCreates(root, { validate: () => true, consume: () => {} }).create(
							{ ...createInput(), operationId: input.operationId, origin: input.origin },
							scope,
						),
					),
				publish: () => root.run((scope) => publications.publish(publish, scope)),
			};
			await actions[kind]();
			const primary = new Error("Before kind validation");
			await expect(
				withInitialFailure(root, "acquire", primary, (admitted) =>
					admitted.run((scope) => new ReferenceAttachments(admitted, new AttachmentProtocol()).attach(input, scope)),
				),
			).rejects.toStrictEqual(new ReferenceAttachmentConflictError("operation", { cause: primary }));
		});
	});

	it.each(["operation", "session", "consumer"] as const)(
		"does not borrow another %s scope's committed result",
		async (change) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				await root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope));
				const failure = new Error("No matching scoped result", { cause: new Error("Native acquisition unavailable") });
				const changes = {
					operation: { ...input, operationId: newOperationId() },
					session: { ...input, origin: { ...input.origin, sessionId: "different" } },
					consumer: { ...input, origin: { ...input.origin, consumerId: "different" } },
				};
				await expect(
					withInitialFailure(root, "acquire", failure, (admitted) =>
						admitted.run((scope) =>
							new ReferenceAttachments(admitted, new AttachmentProtocol()).attach(changes[change], scope),
						),
					),
				).rejects.toBe(failure);
			});
		},
	);

	it.each([
		{ state: "absent", mode: "awaited" },
		{ state: "absent", mode: "detached" },
		{ state: "reserved", mode: "awaited" },
		{ state: "reserved", mode: "detached" },
	] as const)(
		"retains the original failure without materialising $state state for $mode work",
		async ({ state, mode }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = attachmentInput(source.version.ref);
				const gate = new AttachmentProtocol();
				const prepare = {
					absent: () => Promise.resolve(),
					reserved: () =>
						expect(
							root.run((scope) =>
								new ReferenceAttachments(root, gate, { recordIo: interruptedReservation() }).attach(input, scope),
							),
						).rejects.toBeInstanceOf(AtomicFileError),
				};
				await prepare[state]();
				const failure = new Error("No confirmed commit", { cause: new Error("Native lock failure") });
				await expect(
					withInitialFailure(root, "acquire", failure, (admitted) =>
						invoke(admitted, new ReferenceAttachments(admitted, gate), input, mode),
					),
				).rejects.toBe(failure);
				expect({ drafts: await readdir(root.paths.drafts), consumed: gate.consumed }).toStrictEqual({
					drafts: [],
					consumed: [],
				});
			});
		},
	);

	it("retains initial acquisition and unavailable record causes independently", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			await root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope));
			const record = await attachmentRecord(root, input);
			const path = root.operationPaths(record.operation).record;
			const primary = new Error("Initial acquisition unavailable");
			await chmod(path, 0o644);
			try {
				const error = await combinedFailure(
					withInitialFailure(root, "acquire", primary, (admitted) =>
						admitted.run((scope) => new ReferenceAttachments(admitted, new AttachmentProtocol()).attach(input, scope)),
					),
				);
				const cause: unknown = error.cause;
				const errors: readonly unknown[] = error.errors;
				expect({ cause, errors }).toStrictEqual({ cause: primary, errors: [primary, new UnsafeStoreEntryError(path)] });
			} finally {
				await chmod(path, 0o600);
			}
		});
	});

	it("uses synchronously owned semantics when initial acquisition fails", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const committed = await root.run((scope) =>
				new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope),
			);
			const retry = structuredClone(input);
			const result = await withInitialFailure(root, "acquire", new Error("Before first record read"), (admitted) =>
				admitted.run((scope) => {
					const pending = new ReferenceAttachments(admitted, new AttachmentProtocol()).attach(retry, scope);
					Reflect.set(retry.request, "feedback", "consumer");
					Reflect.set(retry.request.ref, "version", 2);
					Reflect.set(retry, "workspaceId", "different");
					return pending;
				}),
			);
			expect(result).toStrictEqual(committed);
			const { operation } = ownReferenceAttachment(input, root.identity.storageId);
			await expect(root.locks.probe(root.operationPaths(operation).lock)).resolves.toBe("free");
		});
	});
});
