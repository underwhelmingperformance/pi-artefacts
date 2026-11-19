import { SessionManager } from "@earendil-works/pi-coding-agent";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin, VersionRef } from "../../src/api/types.ts";
import type { InitialArtefact } from "../../src/domain/publication.ts";
import { publicationRecordId } from "../../src/domain/publication.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import type { PiRegistryBranch } from "../../src/pi/registry-append.ts";
import { bindingMutationRecordId, referenceType } from "../../src/pi/registry-reference.ts";
import type { PiRegistryReference } from "../../src/pi/registry-reference.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { Publications } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { publicationInput } from "../storage/publication-fixtures.ts";

export function captureBranch(manager: Readonly<SessionManager>): PiRegistryBranch {
	return { sessionId: manager.getSessionId(), leafId: manager.getLeafId(), entries: manager.getBranch() };
}

export function projectionFixture(root: StoreRoot, persistent = false) {
	const manager = persistent
		? SessionManager.create(root.path, `${root.path}/sessions`)
		: SessionManager.inMemory(root.path);
	manager.appendMessage({ role: "user", content: "Author artefacts", timestamp: 1 });
	const bindings = new Map<string, BindingSnapshot>();
	const initial = new Map<string, InitialArtefact>();
	const publications = new Publications(root, {
		eligible: (candidate) => admitted(candidate.origin),
		validate: currentBinding,
		consume: (_origin, result) => {
			bindings.set(result.successorBinding.id, result.successorBinding);
		},
	});
	const reads = new BindingOperationReads(root, publications);
	const projector = new PiActiveBranchBindingProjection(root, reads);

	function admitted(origin: OperationOrigin): boolean {
		return (
			origin.sessionId === manager.getSessionId() &&
			(origin.anchorEntryId === undefined || manager.getBranch().some((entry) => entry.id === origin.anchorEntryId))
		);
	}
	function currentBinding(origin: OperationOrigin): BindingSnapshot | undefined {
		const binding = origin.bindingId === undefined ? undefined : bindings.get(origin.bindingId);
		return admitted(origin) && binding?.generation === origin.bindingGeneration ? binding : undefined;
	}
	function admissionOrigin(binding?: BindingSnapshot, anchored = true): OperationOrigin {
		const anchorEntryId = manager.getLeafId();
		return {
			sessionId: manager.getSessionId(),
			consumerId: "projection-tests",
			...(anchored && typeof anchorEntryId === "string" ? { anchorEntryId } : {}),
			...(binding ? { bindingId: binding.id, bindingGeneration: binding.generation } : {}),
		};
	}
	function consume(
		_origin: OperationOrigin,
		result: { readonly binding: BindingSnapshot; readonly initialArtefact?: InitialArtefact },
	): void {
		bindings.set(result.binding.id, result.binding);
		if (result.initialArtefact) {
			initial.set(result.binding.artefactId, result.initialArtefact);
		}
	}
	async function record(kind: "create" | "attach" | "checkout" | "publish", operation: OperationKey) {
		const facts = await root.run((scope) => reads.read({ kind, operation }, scope));
		const reference: PiRegistryReference = {
			schemaVersion: 1,
			kind,
			operation,
			recordId: kind === "publish" ? publicationRecordId(operation) : bindingMutationRecordId(kind, operation),
		};
		const entryId = manager.appendCustomEntry(referenceType(reference), reference);
		return { facts, entryId, reference };
	}
	function key(operationId: ReturnType<typeof newOperationId>): OperationKey {
		return {
			storageId: root.identity.storageId,
			sessionId: manager.getSessionId(),
			consumerId: "projection-tests",
			operationId,
		};
	}
	return {
		manager,
		reads,
		projector,
		project: () => root.run((scope) => projector.project(captureBranch(manager), scope)),
		async create(anchored = true) {
			const operationId = newOperationId();
			await root.run((scope) =>
				new BindingCreates(root, { validate: admitted, consume }).create(
					{
						operationId,
						origin: admissionOrigin(undefined, anchored),
						workspaceId: "workspace",
						request: { format: "html", title: "Title", description: "Description", feedback: "consumer" },
					},
					scope,
				),
			);
			return record("create", key(operationId));
		},
		async attach(ref: VersionRef, mode: "reference" | "copy") {
			const operationId = newOperationId();
			const gate = { validate: admitted, consume };
			await root.run(async (scope) => {
				await (mode === "reference" ? new ReferenceAttachments(root, gate) : new CopyAttachments(root, gate)).attach(
					{
						operationId,
						origin: admissionOrigin(),
						workspaceId: "workspace",
						request: { ref, mode, feedback: "pi" },
					},
					scope,
				);
			});
			return record("attach", key(operationId));
		},
		async copyDraft(binding: BindingSnapshot) {
			const { draft } = binding;
			if (draft === undefined) {
				throw new Error("Missing source draft");
			}
			const operationId = newOperationId();
			await root.run(async (scope) => {
				const source = await new Drafts(root).inspect({ id: draft.id }, scope);
				await new CopyAttachments(root, { validate: admitted, consume }).attachDraft(
					{
						operationId,
						origin: admissionOrigin(),
						workspaceId: "workspace",
						request: {
							mode: "copy",
							feedback: "consumer",
							source: {
								kind: "draft",
								id: source.draft.id,
								birthOwner: source.birthOwner,
								format: source.format,
								title: "Private copy",
								description: "Unpublished contents",
							},
						},
					},
					scope,
				);
			});
			return record("attach", key(operationId));
		},
		async publishDraft(binding: BindingSnapshot) {
			const { draft } = binding;
			if (draft === undefined) {
				throw new Error("Missing publication draft");
			}
			const operationId = newOperationId();
			const initialArtefact = initial.get(binding.artefactId);
			await root.run((scope) =>
				publications.publishDraft(
					{
						...publicationInput(),
						operationId,
						origin: admissionOrigin(binding),
						...(initialArtefact ? { initialArtefact } : {}),
						request: {
							bindingId: binding.id,
							expectedBindingGeneration: binding.generation,
							versionDescription: "Published draft",
							source: { kind: "draft", draftId: draft.id },
						},
					},
					scope,
				),
			);
			return record("publish", key(operationId));
		},
		async checkout(binding: BindingSnapshot, ref: VersionRef, anchored = true) {
			const operationId = newOperationId();
			await root.run((scope) =>
				new BindingCheckouts(root, {
					eligible: (candidate) => admitted(candidate.origin),
					validate: currentBinding,
					consume: (committed) => {
						consume(committed.origin, committed.result);
					},
				}).checkout(
					{
						operationId,
						origin: admissionOrigin(binding, anchored),
						workspaceId: "workspace",
						request: { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref },
					},
					scope,
				),
			);
			return record("checkout", key(operationId));
		},
		async publish(binding: BindingSnapshot, base_version?: number, anchored = true) {
			const operationId = newOperationId();
			const initialArtefact = initial.get(binding.artefactId);
			await root.run((scope) =>
				publications.publish(
					{
						...publicationInput(),
						operationId,
						origin: admissionOrigin(binding, anchored),
						...(base_version === undefined && initialArtefact ? { initialArtefact } : {}),
						request: {
							bindingId: binding.id,
							expectedBindingGeneration: binding.generation,
							...(base_version === undefined ? {} : { base_version }),
							versionDescription: "Published",
							source: {
								kind: "files",
								files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Published</h1>" } }],
							},
						},
					},
					scope,
				),
			);
			return record("publish", key(operationId));
		},
	};
}

export type ProjectionOperation = Awaited<ReturnType<ReturnType<typeof projectionFixture>["create"]>>;

export function publishedVersion(result: Readonly<ProjectionOperation>): VersionRef {
	const ref = result.facts.successorBinding.selectedVersion;
	if (ref === undefined) {
		throw new Error("Missing published version");
	}
	return ref;
}

export function recordedSessionFile(manager: Readonly<SessionManager>): string {
	const path = manager.getSessionFile();
	if (path === undefined) {
		throw new Error("Missing persistent session");
	}
	return path;
}

export function firstEntryId(manager: Readonly<SessionManager>): string {
	const [entry] = manager.getBranch();
	if (entry === undefined) {
		throw new Error("Missing ancestry");
	}
	return entry.id;
}

export function projectedFact(result: Readonly<ProjectionOperation>) {
	return {
		binding: result.facts.successorBinding,
		entryId: result.entryId,
		reference: result.reference,
		...(!result.facts.successorBinding.selectedVersion && result.facts.initialArtefact
			? { initialArtefact: result.facts.initialArtefact }
			: {}),
	};
}
