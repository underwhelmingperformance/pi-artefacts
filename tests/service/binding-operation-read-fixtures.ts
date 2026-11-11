import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, Generation } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import {
	decodeStoredPublicationRecord,
	ownDraftPublication,
	ownPublication,
	PublicationConflictError,
} from "../../src/domain/publication.ts";
import type { InitialArtefact } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import type { CommittedBindingOperation } from "../../src/service/binding-operation-reads.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	PublicationNamespace,
	PublicationOperationMissingError,
} from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutRecord, checkoutSource, CheckoutProtocol } from "../storage/binding-checkout-fixtures.ts";
import {
	createInput,
	createRecord,
	interruptedReservation,
	CreateProtocol,
} from "../storage/binding-create-fixtures.ts";
import { copyGate, copyInput, copyRecord } from "../storage/copy-attachment-fixtures.ts";
import { draftCopyGate, draftCopyRecord, draftCopySource } from "../storage/draft-copy-fixtures.ts";
import { publicationInput, PublicationProtocol } from "../storage/publication-fixtures.ts";
import {
	attachmentInput,
	attachmentRecord,
	attachmentSource,
	AttachmentProtocol,
} from "../storage/reference-attachment-fixtures.ts";

export type ReadScenario = "create" | "reference" | "copy" | "private-copy" | "checkout" | "publish" | "draft-publish";

interface ExpectedFacts {
	readonly kind: "create" | "attach" | "checkout" | "publish";
	readonly operation: OperationKey;
	readonly origin: { readonly sessionId: string; readonly consumerId: string };
	readonly requestDigest: string;
	readonly successorBinding: BindingSnapshot;
	readonly initialArtefact?: InitialArtefact;
	readonly expectedBindingGeneration?: Generation;
}

export async function committedOperation(root: StoreRoot, scenario: ReadScenario) {
	const publicationGate = new PublicationProtocol();
	const publications = new Publications(root, publicationGate);
	const expected = await seed();
	publicationGate.active = false;
	return { publications, expected, consumed: publicationGate.consumed };

	async function seed(): Promise<ExpectedFacts> {
		if (scenario === "draft-publish") {
			const { input, owned, binding } = await draftPublicationInput(root, publicationGate);
			publicationGate.binding = binding;
			const result = await root.run((scope) => publications.publishDraft(input, scope));
			return {
				kind: "publish",
				operation: owned.operation,
				origin: owned.origin,
				requestDigest: owned.requestDigest,
				successorBinding: result.successorBinding,
				expectedBindingGeneration: input.request.expectedBindingGeneration,
			};
		}
		if (scenario === "private-copy") {
			const { input } = await draftCopySource(root, "html", "consumer");
			await root.run((scope) => new CopyAttachments(root, draftCopyGate()).attachDraft(input, scope));
			const record = await draftCopyRecord(root, input);
			return {
				kind: "attach",
				operation: record.operation,
				origin: record.origin,
				requestDigest: record.requestDigest,
				successorBinding: record.result.binding,
				initialArtefact: record.result.initialArtefact,
			};
		}
		if (scenario === "publish") {
			const input = publicationInput();
			const result = await root.run((scope) => publications.publish(input, scope));
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			return {
				kind: "publish",
				operation: owned.operation,
				origin: input.origin,
				requestDigest: owned.requestDigest,
				successorBinding: result.successorBinding,
				expectedBindingGeneration: input.request.expectedBindingGeneration,
			};
		}
		if (scenario === "create") {
			const input = createInput("html", "consumer");
			await root.run((scope) => new BindingCreates(root, new CreateProtocol()).create(input, scope));
			const record = await createRecord(root, input);
			return {
				kind: "create",
				operation: record.operation,
				origin: record.origin,
				requestDigest: record.requestDigest,
				successorBinding: record.result.binding,
				initialArtefact: record.result.initialArtefact,
			};
		}
		if (scenario === "checkout") {
			const source = await checkoutSource(root);
			await root.run((scope) =>
				new BindingCheckouts(root, new CheckoutProtocol(source.binding)).checkout(source.input, scope),
			);
			const record = await checkoutRecord(root, source.input);
			return {
				kind: "checkout",
				operation: record.operation,
				origin: record.origin,
				requestDigest: record.requestDigest,
				successorBinding: record.result.binding,
				expectedBindingGeneration: source.input.request.expectedBindingGeneration,
			};
		}
		const source = await attachmentSource(root);
		if (scenario === "copy") {
			const input = copyInput(source.first.version.ref, "consumer");
			await root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope));
			const record = await copyRecord(root, input);
			return {
				kind: "attach",
				operation: record.operation,
				origin: record.origin,
				requestDigest: record.requestDigest,
				successorBinding: record.result.binding,
				initialArtefact: record.result.initialArtefact,
			};
		}
		const input = attachmentInput(source.first.version.ref, "consumer");
		await root.run((scope) => new ReferenceAttachments(root, new AttachmentProtocol()).attach(input, scope));
		const record = await attachmentRecord(root, input);
		return {
			kind: "attach",
			operation: record.operation,
			origin: record.origin,
			requestDigest: record.requestDigest,
			successorBinding: record.result.binding,
		};
	}
}

export async function draftPublicationInput(root: StoreRoot, gate: ReadonlyDeep<PublicationProtocol>) {
	const input = publicationInput();
	const owner = {
		artefactId: gate.binding.artefactId,
		bindingId: gate.binding.id,
		generation: gate.binding.generation,
		sessionId: input.origin.sessionId,
		workspaceId: input.initialArtefact.workspaceId,
	};
	const draft = await root.run((scope) => new Drafts(root).create({ owner, format: "html" }, scope));
	const binding = { ...gate.binding, draft };
	await writeFile(join(draft.directory, draft.entryFile), "<!doctype html><p>Draft publication</p>");
	const request = { ...input, request: { ...input.request, source: { kind: "draft", draftId: draft.id } } } as const;
	return { input: request, owned: ownDraftPublication(request, root.identity.storageId, root.modelLimits), binding };
}

export async function interruptedDraftReservation(root: StoreRoot) {
	const gate = new PublicationProtocol();
	const { input, owned, binding } = await draftPublicationInput(root, gate);
	gate.binding = binding;
	let writes = 0;
	const failure = new Error("Interrupted captured draft journal write");
	const publications = new Publications(root, gate, {
		recordIo: {
			...nodeAtomicFileIo,
			rename: async (source, destination) => {
				writes += 1;
				if (writes === 2) {
					throw failure;
				}
				await nodeAtomicFileIo.rename(source, destination);
			},
		},
	});
	return { gate, owned, publications, pending: root.run((scope) => publications.publishDraft(input, scope)) };
}

export async function storedRecord(root: StoreRoot, operation: OperationKey) {
	const record = await new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS).read(operation);
	if (!record) {
		throw new Error("Expected seeded operation");
	}
	return record;
}

export function mutateFacts(facts: CommittedBindingOperation): void {
	Reflect.set(facts.operation, "consumerId", "changed");
	Reflect.set(facts.origin, "sessionId", "changed");
	Reflect.set(facts.successorBinding.feedback, "sessionId", "changed");
	if (facts.successorBinding.selectedVersion) {
		Reflect.set(facts.successorBinding.selectedVersion, "version", 999);
	}
	if (facts.successorBinding.draft) {
		Reflect.set(facts.successorBinding.draft, "directory", "/changed");
		if (facts.successorBinding.draft.sourceVersion) {
			Reflect.set(facts.successorBinding.draft.sourceVersion, "version", 999);
		}
	}
	if (facts.initialArtefact) {
		Reflect.set(facts.initialArtefact, "title", "changed");
	}
}

export async function dirtyDraft(binding: BindingSnapshot): Promise<void> {
	const { draft } = binding;
	if (draft) {
		await writeFile(join(draft.directory, draft.entryFile), "dirty authoring content");
	}
}

export async function reserveOperation(root: StoreRoot, expected: ExpectedFacts): Promise<void> {
	const record = await storedRecord(root, expected.operation);
	await writeFile(root.operationPaths(expected.operation).record, JSON.stringify({ ...record, state: "reserved" }));
	if (record.kind === "publish") {
		await rm(root.artefactPaths(expected.successorBinding.artefactId).manifest);
	}
}

export async function interruptedPublication(
	root: StoreRoot,
	state: "reserved" | "capturing",
	sourceKind: "files" | "draft" = "files",
) {
	const gate = new PublicationProtocol();
	const draft = sourceKind === "draft" ? await draftPublicationInput(root, gate) : undefined;
	if (draft) {
		gate.binding = draft.binding;
	}
	const input = draft?.input ?? publicationInput();
	const owned = draft?.owned ?? ownPublication(input, root.identity.storageId, root.modelLimits);
	const publications = new Publications(root, gate, {
		recordIo: {
			...nodeAtomicFileIo,
			rename: async (source, destination) => {
				const value: unknown = JSON.parse(await readFile(source, "utf8"));
				if (decodeStoredPublicationRecord(value, owned.operation, root.modelLimits).state === "committed") {
					throw new Error("Interrupted journal completion");
				}
				await nodeAtomicFileIo.rename(source, destination);
			},
		},
	});
	const result = await root.run((scope) =>
		draft ? publications.publishDraft(input, scope) : publications.publish(input, scope),
	);
	gate.active = false;
	const record = await storedRecord(root, owned.operation);
	if (record.state !== "capturing") {
		throw new Error("Expected interrupted completion to leave the captured reservation");
	}
	if (state === "reserved") {
		await writeFile(root.operationPaths(owned.operation).record, JSON.stringify({ ...record, state }));
	}
	const expected: ExpectedFacts = {
		kind: "publish",
		operation: owned.operation,
		origin: input.origin,
		requestDigest: owned.requestDigest,
		successorBinding: result.successorBinding,
		expectedBindingGeneration: input.request.expectedBindingGeneration,
	};
	return { publications, expected };
}

export function interruptedOperation(root: StoreRoot, kind: "create" | "publish") {
	const gate = new PublicationProtocol();
	const publications = new Publications(root, gate, { recordIo: interruptedReservation() });
	const input = kind === "create" ? createInput() : publicationInput();
	const pending = root.run(async (scope) => {
		await (kind === "create"
			? new BindingCreates(root, new CreateProtocol(), { recordIo: interruptedReservation() }).create(input, scope)
			: publications.publish(input, scope));
	});
	const operation = {
		storageId: root.identity.storageId,
		sessionId: input.origin.sessionId,
		consumerId: input.origin.consumerId,
		operationId: input.operationId,
	};
	return { publications, pending, operation, gate };
}

export type RecordFault =
	| "committed-without-manifest"
	| "corrupt"
	| "tombstoned"
	| "unknown-kind"
	| "wrong-path"
	| "substituted-scope";

export async function damageRecord(root: StoreRoot, expected: ExpectedFacts, fault: RecordFault): Promise<void> {
	const record = await storedRecord(root, expected.operation);
	const path = root.operationPaths(expected.operation).record;
	if (fault === "committed-without-manifest") {
		await rm(root.artefactPaths(expected.successorBinding.artefactId).manifest);
	} else if (fault === "corrupt") {
		await writeFile(path, "{");
	} else if (fault === "tombstoned") {
		await writeFile(path, JSON.stringify({ ...record, state: "tombstoned" }));
	} else if (fault === "unknown-kind") {
		await writeFile(path, JSON.stringify({ ...record, kind: "future" }));
	} else if (fault === "substituted-scope") {
		await writeFile(path, JSON.stringify({ ...record, operation: { ...record.operation, sessionId: "elsewhere" } }));
	} else if (record.kind === "create") {
		await writeFile(
			path,
			JSON.stringify({
				...record,
				result: {
					...record.result,
					binding: { ...record.result.binding, draft: { ...record.result.binding.draft, directory: "/wrong" } },
				},
			}),
		);
	}
}

export function storageCause(error: unknown): StorageRecordError {
	if (error instanceof StorageRecordError) {
		return error;
	}
	if (error instanceof Error && error.cause !== undefined) {
		return storageCause(error.cause);
	}
	throw new Error("Expected a preserved storage record error", { cause: error });
}

export const scopeFaults = [
	{
		name: "storage",
		operation: { storageId: "00000000-0000-4000-8000-000000000000" },
		fields: {},
		failure: InputValidationError,
	},
	{ name: "session", operation: { sessionId: "other-session" }, fields: {}, failure: PublicationOperationMissingError },
	{
		name: "consumer",
		operation: { consumerId: "other-consumer" },
		fields: {},
		failure: PublicationOperationMissingError,
	},
	{
		name: "operation",
		operation: { operationId: newOperationId() },
		fields: {},
		failure: PublicationOperationMissingError,
	},
	{ name: "kind", operation: {}, fields: { kind: "publish" }, failure: PublicationConflictError },
	{ name: "extra", operation: {}, fields: { authority: true }, failure: InputValidationError },
	{ name: "malformed", operation: { operationId: 42 }, fields: {}, failure: InputValidationError },
	{ name: "unknown kind", operation: {}, fields: { kind: "future" }, failure: InputValidationError },
];

export function inspectionHandoffLocks(root: StoreRoot, enter: () => void, release: Promise<void>): KernelLockProvider {
	let paused = false;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (paused || !path.endsWith("/operations.lock")) {
				return lock;
			}
			paused = true;
			return {
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					enter();
					await release;
				},
			};
		},
	};
}

export function pausedInspectionLocks(root: StoreRoot, enter: () => void, release: Promise<void>): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (!path.endsWith("/operations.lock")) {
				return lock;
			}
			return {
				close: () => lock.close(),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						enter();
						await release;
						return result;
					}, signal),
			};
		},
	};
}
