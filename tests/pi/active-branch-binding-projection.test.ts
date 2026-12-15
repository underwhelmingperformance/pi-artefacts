import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import pMap from "p-map";
import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, DraftSnapshot } from "../../src/api/types.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import {
	PiActiveBranchBindingProjection,
	PiBindingProjectionError,
} from "../../src/pi/active-branch-binding-projection.ts";
import { BINDING_MUTATION_REFERENCE_TYPE, referenceType } from "../../src/pi/registry-reference.ts";
import type { PiRegistryReference } from "../../src/pi/registry-reference.ts";
import { BindingOperationReads, BindingOperationUncommittedError } from "../../src/service/binding-operation-reads.ts";
import type { CommittedBindingOperation } from "../../src/service/binding-operation-reads.ts";
import { errorCause, ForeignRuntimeAdmissionError, LeaseClosedError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { PublicationOperationMissingError } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { dirtyDraft, reserveOperation, storageCause } from "../service/binding-operation-read-fixtures.ts";
import { removeAttachment } from "../storage/attachment-evidence.ts";
import { corruptCreateRecord, draftTree } from "../storage/binding-create-fixtures.ts";
import { PublicationProtocol } from "../storage/publication-fixtures.ts";
import { withReferenceStore } from "../storage/retained-reference-fixtures.ts";
import {
	captureBranch,
	firstEntryId,
	projectedFact,
	projectionFixture,
	publishedVersion,
	recordedSessionFile,
} from "./active-branch-binding-projection-fixture.ts";
import type { ProjectionOperation } from "./active-branch-binding-projection-fixture.ts";

const labelledForkSources: readonly {
	readonly name: string;
	readonly seed: (
		fixture: Readonly<Pick<ReturnType<typeof projectionFixture>, "create" | "publish">> & {
			readonly manager: Readonly<SessionManager>;
		},
	) => Promise<ProjectionOperation>;
}[] = [
	{ name: "unpublished", seed: (fixture) => fixture.create() },
	{
		name: "published",
		seed: async (fixture) => {
			const created = await fixture.create();
			fixture.manager.appendLabelChange(created.entryId, "Publication bookmark");
			return fixture.publish(created.facts.successorBinding);
		},
	},
];

const malformedReferences: readonly {
	readonly name: string;
	readonly change: (reference: PiRegistryReference) => unknown;
}[] = [
	{ name: "malformed", change: () => ({}) },
	{ name: "unknown schema", change: (reference) => ({ ...reference, schemaVersion: 2 }) },
	{ name: "wrong record", change: (reference) => ({ ...reference, recordId: "wrong" }) },
	{ name: "unknown kind", change: (reference) => ({ ...reference, kind: "future" }) },
	{ name: "wrong kind", change: (reference) => ({ ...reference, kind: "attach" }) },
];

function readSequence(
	reads: Readonly<Pick<BindingOperationReads, "read">>,
	steps: readonly ((
		fact: CommittedBindingOperation,
	) => CommittedBindingOperation | Promise<CommittedBindingOperation>)[],
): Readonly<Pick<BindingOperationReads, "readBatch">> {
	let index = 0;
	return {
		readBatch: (inputs, scope) =>
			pMap(
				inputs,
				async (input) => {
					const fact = await reads.read(input, scope);
					const step = steps[index++];
					if (step === undefined) {
						throw new Error("Unexpected canonical read");
					}
					return step(fact);
				},
				{ concurrency: 1 },
			),
	};
}

function unchanged(fact: CommittedBindingOperation): CommittedBindingOperation {
	return fact;
}

function mutateProjectedFeedback(
	value: Readonly<{ readonly bindings: readonly { readonly binding: { readonly feedback: object } }[] }>,
): void {
	const [projected] = value.bindings;
	if (projected === undefined) {
		throw new Error("Missing projected binding");
	}
	Reflect.set(projected.binding.feedback, "sessionId", "changed");
}
const factFaults: readonly {
	readonly name: string;
	readonly change: (fact: CommittedBindingOperation) => CommittedBindingOperation;
}[] = [
	{ name: "storage", change: (fact) => ({ ...fact, operation: { ...fact.operation, storageId: "another-store" } }) },
	{ name: "session", change: (fact) => ({ ...fact, operation: { ...fact.operation, sessionId: "another-session" } }) },
	{
		name: "consumer",
		change: (fact) => ({ ...fact, operation: { ...fact.operation, consumerId: "another-consumer" } }),
	},
	{
		name: "operation",
		change: (fact) => ({ ...fact, operation: { ...fact.operation, operationId: newOperationId() } }),
	},
	{ name: "kind", change: (fact) => ({ ...fact, kind: "attach" }) },
	{ name: "origin", change: (fact) => ({ ...fact, origin: { ...fact.origin, consumerId: "another-consumer" } }) },
	{
		name: "feedback",
		change: (fact) => ({
			...fact,
			successorBinding: {
				...fact.successorBinding,
				feedback: { ...fact.successorBinding.feedback, sessionId: "another-session" },
			},
		}),
	},
	{ name: "missing anchor", change: (fact) => ({ ...fact, origin: { ...fact.origin, anchorEntryId: "missing" } }) },
];
function draftOf(binding: BindingSnapshot): DraftSnapshot {
	if (binding.draft === undefined) {
		throw new Error("Missing create draft");
	}
	return binding.draft;
}

const collisions: readonly {
	readonly name: string;
	readonly reason: PiBindingProjectionError["reason"];
	readonly change: (binding: BindingSnapshot, previous: BindingSnapshot) => BindingSnapshot;
}[] = [
	{
		name: "binding",
		reason: "binding",
		change: (binding, previous) => ({
			...binding,
			id: previous.id,
			feedback: { ...binding.feedback, bindingId: previous.id },
		}),
	},
	{
		name: "generation",
		reason: "generation",
		change: (binding, previous) => ({ ...binding, generation: previous.generation }),
	},
	{
		name: "draft",
		reason: "binding",
		change: (binding, previous) => ({ ...binding, draft: { ...draftOf(binding), id: draftOf(previous).id } }),
	},
	{
		name: "artefact",
		reason: "binding",
		change: (binding, previous) => ({ ...binding, artefactId: previous.artefactId }),
	},
];

const cancellation = new Error("Projection cancelled");
const drainCases = [
	{
		name: "completion",
		finish: (_controller: Readonly<Pick<AbortController, "abort">>) => {},
		expected: "callback returned",
	},
	{
		name: "cancellation",
		finish: (controller: Readonly<Pick<AbortController, "abort">>) => {
			controller.abort(cancellation);
		},
		expected: cancellation,
	},
];

describe("pi active-branch binding projection", () => {
	it("reduces canonical create, reference, copy, checkout and publication facts in ancestry order", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			const first = await fixture.publish(created.facts.successorBinding);
			const second = await fixture.publish(first.facts.successorBinding, 1);
			const ref = publishedVersion(first);
			const attached = await fixture.attach(ref, "reference");
			const copied = await fixture.attach(ref, "copy");
			const checked = await fixture.checkout(second.facts.successorBinding, ref);
			await expect(fixture.project()).resolves.toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: fixture.manager.getLeafId(),
				bindings: [projectedFact(checked), projectedFact(attached), projectedFact(copied)],
				inheritedSources: [],
			});
		});
	});

	it.each(["selected", "all"] as const)(
		"projects %s bindings under one operations lock for a short branch",
		async (mode) => {
			const native = new KernelLocks();
			const acquired: string[] = [];
			await withReferenceStore(
				async (root) => {
					const fixture = projectionFixture(root);
					const first = await fixture.create();
					const other = await fixture.create();
					const published = await fixture.publish(first.facts.successorBinding);
					const selection = {
						selected: { bindingId: first.facts.successorBinding.id, signal: new AbortController().signal },
						all: undefined,
					};
					const bindings = {
						selected: [projectedFact(published)],
						all: [projectedFact(published), projectedFact(other)],
					};
					const branch = captureBranch(fixture.manager);
					acquired.length = 0;
					const projection = await root.run((scope) => fixture.projector.project(branch, scope, selection[mode]));
					const locks = acquired.filter((path) => path.endsWith("/operations.lock"));
					expect({ locks, projection }).toStrictEqual({
						locks: [join(root.paths.locks, "operations.lock")],
						projection: {
							sessionId: branch.sessionId,
							leafId: branch.leafId,
							bindings: bindings[mode],
							inheritedSources: [],
						},
					});
				},
				{
					locks: {
						probe: (path) => native.probe(path),
						acquire: (path, options) => {
							acquired.push(path);
							return native.acquire(path, options);
						},
					},
				},
			);
		},
	);

	it("checks duplicate references across batches before applying a publication", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			for (let repeat = 0; repeat < 64; repeat += 1) {
				fixture.manager.appendCustomEntry(referenceType(created.reference), created.reference);
			}
			const published = await fixture.publish(created.facts.successorBinding);
			await expect(fixture.project()).resolves.toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: fixture.manager.getLeafId(),
				bindings: [projectedFact(published)],
				inheritedSources: [],
			});
			removeAttachment(root, published.facts.operation);
			await expect(fixture.project()).rejects.toStrictEqual(new PublicationOperationMissingError());
		});
	});

	it("projects private draft copies and their explicit first publication without altering dirty drafts", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			const original = draftOf(created.facts.successorBinding);
			await writeFile(join(original.directory, original.entryFile), "<!doctype html><p>Dirty source</p>");
			await writeFile(join(original.directory, "image.bin"), new Uint8Array([0, 255, 128]));
			const copied = await fixture.copyDraft(created.facts.successorBinding);
			const draft = draftOf(copied.facts.successorBinding);
			expect({
				selected: copied.facts.successorBinding.selectedVersion,
				source: draft.sourceVersion,
				independentArtefact: copied.facts.successorBinding.artefactId !== created.facts.successorBinding.artefactId,
				independentBinding: copied.facts.successorBinding.id !== created.facts.successorBinding.id,
				independentGeneration: copied.facts.successorBinding.generation !== created.facts.successorBinding.generation,
				independentDraft: draft.id !== original.id,
			}).toStrictEqual({
				selected: undefined,
				source: undefined,
				independentArtefact: true,
				independentBinding: true,
				independentGeneration: true,
				independentDraft: true,
			});
			await expect(
				root.run((scope) => root.publications(scope).head(copied.facts.successorBinding.artefactId)),
			).resolves.toBeUndefined();
			await writeFile(join(draft.directory, draft.entryFile), "<!doctype html><p>Dirty copy</p>");
			const before = await draftTree(root.paths.drafts);
			await expect(fixture.project()).resolves.toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: fixture.manager.getLeafId(),
				bindings: [projectedFact(created), projectedFact(copied)],
				inheritedSources: [],
			});
			const published = await fixture.publishDraft(copied.facts.successorBinding);
			expect({ version: publishedVersion(published), projection: await fixture.project() }).toStrictEqual({
				version: { artefactId: copied.facts.successorBinding.artefactId, version: 1 },
				projection: {
					sessionId: fixture.manager.getSessionId(),
					leafId: fixture.manager.getLeafId(),
					bindings: [projectedFact(created), projectedFact(published)],
					inheritedSources: [],
				},
			});
			await expect(draftTree(root.paths.drafts)).resolves.toStrictEqual(before);
		});
	});

	it("keeps dirty private-copy sources foreign and unpublished after a labelled fork", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			await dirtyDraft(created.facts.successorBinding);
			fixture.manager.appendLabelChange(created.entryId, "Private copy bookmark");
			const copied = await fixture.copyDraft(created.facts.successorBinding);
			const draft = draftOf(copied.facts.successorBinding);
			await writeFile(join(draft.directory, draft.entryFile), "<!doctype html><p>Unpublished copy</p>");
			await writeFile(join(draft.directory, "image.bin"), new Uint8Array([0, 255, 128]));
			const before = await draftTree(root.paths.drafts);
			fixture.manager.createBranchedSession(copied.entryId);
			await expect(fixture.project()).resolves.toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: fixture.manager.getLeafId(),
				bindings: [],
				inheritedSources: [projectedFact(created), projectedFact(copied)],
			});
			expect({ selected: copied.facts.successorBinding.selectedVersion, source: draft.sourceVersion }).toStrictEqual({
				selected: undefined,
				source: undefined,
			});
			await expect(
				root.run((scope) => root.publications(scope).head(copied.facts.successorBinding.artefactId)),
			).resolves.toBeUndefined();
			await expect(draftTree(root.paths.drafts)).resolves.toStrictEqual(before);
		});
	});

	it.each([
		{
			name: "missing",
			damage: removeAttachment,
			normalise: errorCause,
			error: PublicationOperationMissingError,
		},
		{
			name: "malformed",
			damage: corruptCreateRecord,
			normalise: storageCause,
			error: StorageRecordError,
		},
	])("fails closed for a $name foreign canonical record", async ({ damage, normalise, error }) => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			fixture.manager.appendLabelChange(firstEntryId(fixture.manager), "Foreign bookmark");
			const created = await fixture.create();
			fixture.manager.createBranchedSession(created.entryId);
			fixture.manager.appendCustomEntry(referenceType(created.reference), created.reference);
			damage(root, created.facts.operation);
			await expect(fixture.project().catch(normalise)).resolves.toBeInstanceOf(error);
		});
	});

	it("validates foreign duplicates against the same complete canonical fact", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			fixture.manager.createBranchedSession(created.entryId);
			fixture.manager.appendCustomEntry(referenceType(created.reference), created.reference);
			const projector = new PiActiveBranchBindingProjection(
				root,
				readSequence(fixture.reads, [unchanged, (fact) => ({ ...fact, requestDigest: "changed" })]),
			);
			await expect(root.run((scope) => projector.project(captureBranch(fixture.manager), scope))).rejects.toStrictEqual(
				new PiBindingProjectionError("duplicate"),
			);
		});
	});

	it("uses full compaction ancestry and excludes abandoned references and unrelated custom entries", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			const abandoned = await fixture.create();
			fixture.manager.branch(created.entryId);
			fixture.manager.appendCustomEntry("another-extension", { malformed: true });
			const kept = fixture.manager.appendMessage({ role: "user", content: "Keep", timestamp: 2 });
			fixture.manager.appendCompaction("Summary", kept, 100);
			expect(fixture.manager.buildContextEntries().some((entry) => entry.id === created.entryId)).toBe(false);
			expect(fixture.manager.getBranch().some((entry) => entry.id === abandoned.entryId)).toBe(false);
			await expect(fixture.project()).resolves.toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: fixture.manager.getLeafId(),
				bindings: [projectedFact(created)],
				inheritedSources: [],
			});
		});
	});

	it("returns separate published and anchorless unpublished fork sources, never adopting foreign authority", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			const published = await fixture.publish(created.facts.successorBinding);
			const unpublished = await fixture.create(false);
			fixture.manager.createBranchedSession(unpublished.entryId);
			const local = await fixture.create();
			await expect(fixture.project()).resolves.toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: fixture.manager.getLeafId(),
				bindings: [projectedFact(local)],
				inheritedSources: [projectedFact(published), projectedFact(unpublished)],
			});
		});
	});

	it.each(labelledForkSources)(
		"keeps $name labelled fork sources after the SDK replaces their origin anchors",
		async ({ seed }) => {
			await withReferenceStore(async (root) => {
				const fixture = projectionFixture(root);
				const targetId = firstEntryId(fixture.manager);
				const labelId = fixture.manager.appendLabelChange(targetId, "Creation bookmark");
				const source = await seed(fixture);
				const originalFacts = structuredClone(source.facts);
				const originalReference = structuredClone(source.reference);
				expect(fixture.manager.getBranch().some((entry) => entry.id === source.facts.origin.anchorEntryId)).toBe(true);
				fixture.manager.createBranchedSession(source.entryId);
				const local = await fixture.create();
				expect({
					originalLabelSurvives: fixture.manager.getBranch().some((entry) => entry.id === labelId),
					originalSourceAnchorSurvives: fixture.manager
						.getBranch()
						.some((entry) => entry.id === source.facts.origin.anchorEntryId),
					label: fixture.manager.getLabel(targetId),
				}).toStrictEqual({
					originalLabelSurvives: false,
					originalSourceAnchorSurvives: false,
					label: "Creation bookmark",
				});
				await expect(fixture.project()).resolves.toStrictEqual({
					sessionId: fixture.manager.getSessionId(),
					leafId: fixture.manager.getLeafId(),
					bindings: [projectedFact(local)],
					inheritedSources: [projectedFact(source)],
				});
				await expect(
					root.run((scope) =>
						fixture.reads.read({ kind: source.facts.kind, operation: source.facts.operation }, scope),
					),
				).resolves.toStrictEqual(originalFacts);
				expect(source.reference).toStrictEqual(originalReference);
			});
		},
	);

	it("rejects a current-session reference after navigating away from its label anchor", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const targetId = firstEntryId(fixture.manager);
			const labelId = fixture.manager.appendLabelChange(targetId, "Current bookmark");
			const created = await fixture.create();
			fixture.manager.branch(targetId);
			fixture.manager.appendCustomEntry(referenceType(created.reference), created.reference);
			expect(created.facts.origin.anchorEntryId).toBe(labelId);
			expect(fixture.manager.getBranch().some((entry) => entry.id === labelId)).toBe(false);
			await expect(fixture.project()).rejects.toStrictEqual(new PiBindingProjectionError("fact"));
		});
	});

	it("resumes dirty drafts read-only, preserving IDs, generation, paths and fixed feedback", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root, true);
			const created = await fixture.create();
			await dirtyDraft(created.facts.successorBinding);
			const before = await draftTree(root.paths.drafts);
			const path = recordedSessionFile(fixture.manager);
			const transcript = await readFile(path, "utf8");
			const resumed = SessionManager.open(path);
			await expect(
				root.run((scope) => fixture.projector.project(captureBranch(resumed), scope)),
			).resolves.toStrictEqual({
				sessionId: resumed.getSessionId(),
				leafId: resumed.getLeafId(),
				bindings: [projectedFact(created)],
				inheritedSources: [],
			});
			await expect(draftTree(root.paths.drafts)).resolves.toStrictEqual(before);
			await expect(readFile(path, "utf8")).resolves.toBe(transcript);
		});
	});

	it("validates an exact duplicate old reference without rewinding a newer publication", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			const first = await fixture.publish(created.facts.successorBinding);
			const second = await fixture.publish(first.facts.successorBinding, 1);
			fixture.manager.appendCustomEntry(referenceType(first.reference), first.reference);
			await expect(fixture.project()).resolves.toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: fixture.manager.getLeafId(),
				bindings: [projectedFact(second)],
				inheritedSources: [],
			});
			const projector = new PiActiveBranchBindingProjection(
				root,
				readSequence(fixture.reads, [
					unchanged,
					unchanged,
					unchanged,
					() => {
						throw new PublicationOperationMissingError();
					},
				]),
			);
			await expect(root.run((scope) => projector.project(captureBranch(fixture.manager), scope))).rejects.toStrictEqual(
				new PublicationOperationMissingError(),
			);
		});
	});

	it("rejects inconsistent canonical facts for duplicate operation identities", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			fixture.manager.appendCustomEntry(referenceType(created.reference), created.reference);
			const projector = new PiActiveBranchBindingProjection(
				root,
				readSequence(fixture.reads, [unchanged, (fact) => ({ ...fact, requestDigest: "changed" })]),
			);
			await expect(root.run((scope) => projector.project(captureBranch(fixture.manager), scope))).rejects.toStrictEqual(
				new PiBindingProjectionError("duplicate"),
			);
		});
	});

	it.each(malformedReferences)("fails closed for a recognised $name reference", async ({ change }) => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			fixture.manager.appendCustomEntry(BINDING_MUTATION_REFERENCE_TYPE, change(created.reference));
			await expect(fixture.project()).rejects.toBeInstanceOf(Error);
		});
	});

	it("rejects unavailable canonical operations rather than returning partial bindings", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			await fixture.create();
			const created = await fixture.create();
			removeAttachment(root, created.facts.operation);
			await expect(fixture.project()).rejects.toStrictEqual(new PublicationOperationMissingError());
		});
	});

	it("reports a reserved operation before a missing receipt later in the branch", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const reserved = await fixture.create();
			const missing = await fixture.create();
			await reserveOperation(root, reserved.facts);
			removeAttachment(root, missing.facts.operation);
			await expect(fixture.project()).rejects.toStrictEqual(new BindingOperationUncommittedError("pending"));
		});
	});

	it("rejects a reserved allocation as noncommitted", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			await reserveOperation(root, created.facts);
			await expect(fixture.project()).rejects.toStrictEqual(new BindingOperationUncommittedError("pending"));
		});
	});

	it.each(factFaults)("checks canonical $name consistency against the complete reference", async ({ change }) => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			await fixture.create();
			const projector = new PiActiveBranchBindingProjection(root, readSequence(fixture.reads, [change]));
			await expect(root.run((scope) => projector.project(captureBranch(fixture.manager), scope))).rejects.toStrictEqual(
				new PiBindingProjectionError("fact"),
			);
		});
	});

	it("requires an origin anchor to precede its actual reference", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			const projector = new PiActiveBranchBindingProjection(
				root,
				readSequence(fixture.reads, [
					(fact) => ({ ...fact, origin: { ...fact.origin, anchorEntryId: created.entryId } }),
				]),
			);
			await expect(root.run((scope) => projector.project(captureBranch(fixture.manager), scope))).rejects.toStrictEqual(
				new PiBindingProjectionError("fact"),
			);
		});
	});

	it("rejects a missing base binding even when the mutation has no origin anchor", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create(false);
			const first = await fixture.publish(created.facts.successorBinding, undefined, false);
			fixture.manager.branch(firstEntryId(fixture.manager));
			fixture.manager.appendCustomEntry(referenceType(first.reference), first.reference);
			await expect(fixture.project()).rejects.toStrictEqual(new PiBindingProjectionError("binding"));
		});
	});

	it("rejects an out-of-order newer generation without rewinding the active binding", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create(false);
			const first = await fixture.publish(created.facts.successorBinding, undefined, false);
			const second = await fixture.publish(first.facts.successorBinding, 1, false);
			fixture.manager.branch(created.entryId);
			fixture.manager.appendCustomEntry(referenceType(second.reference), second.reference);
			await expect(fixture.project()).rejects.toStrictEqual(new PiBindingProjectionError("binding"));
		});
	});

	it.each(collisions)("rejects $name ID collisions between different create operations", async ({ change, reason }) => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const first = await fixture.create();
			await fixture.create();
			const projector = new PiActiveBranchBindingProjection(
				root,
				readSequence(fixture.reads, [
					unchanged,
					(fact) => ({ ...fact, successorBinding: change(fact.successorBinding, first.facts.successorBinding) }),
				]),
			);
			await expect(root.run((scope) => projector.project(captureBranch(fixture.manager), scope))).rejects.toStrictEqual(
				new PiBindingProjectionError(reason),
			);
		});
	});

	it("returns an empty actual branch without looking up unrelated operations", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			await fixture.create();
			fixture.manager.resetLeaf();
			const projector = new PiActiveBranchBindingProjection(root, readSequence(fixture.reads, []));
			await expect(
				root.run((scope) => projector.project(captureBranch(fixture.manager), scope)),
			).resolves.toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: fixture.manager.getLeafId(),
				bindings: [],
				inheritedSources: [],
			});
		});
	});

	it("honours cancellation even for an empty captured ancestry", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const controller = new AbortController();
			fixture.manager.resetLeaf();
			controller.abort(cancellation);
			await expect(
				root.run((scope) => fixture.projector.project(captureBranch(fixture.manager), scope), controller.signal),
			).rejects.toStrictEqual(cancellation);
		});
	});

	it("rejects incomplete ancestry and mismatched captured leaf identities", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			await fixture.create();
			const branch = captureBranch(fixture.manager);
			await expect(
				root.run((scope) => fixture.projector.project({ ...branch, entries: branch.entries.slice(1) }, scope)),
			).rejects.toStrictEqual(new PiBindingProjectionError("ancestry"));
			await expect(
				root.run((scope) => fixture.projector.project({ ...branch, leafId: "missing" }, scope)),
			).rejects.toStrictEqual(new PiBindingProjectionError("ancestry"));
		});
	});

	it("rejects repeated entry IDs even when the parent chain is otherwise contiguous", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			const branch = captureBranch(fixture.manager);
			await expect(
				root.run((scope) =>
					fixture.projector.project(
						{
							...branch,
							entries: [
								...branch.entries,
								{ id: created.entryId, parentId: created.entryId, type: "custom", customType: "another-extension" },
							],
						},
						scope,
					),
				),
			).rejects.toStrictEqual(new PiBindingProjectionError("ancestry"));
		});
	});

	it("owns the captured branch and returns detached facts, not a live authorisation snapshot", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			const created = await fixture.create();
			const branch = captureBranch(fixture.manager);
			const pending = root.run((scope) => {
				const result = fixture.projector.project(branch, scope);
				Reflect.set(branch, "sessionId", "changed");
				Reflect.set(created.reference.operation, "consumerId", "changed");
				fixture.manager.branch(firstEntryId(fixture.manager));
				return result;
			});
			const result = await pending;
			expect(result).toStrictEqual({
				sessionId: fixture.manager.getSessionId(),
				leafId: created.entryId,
				bindings: [
					projectedFact({ ...created, reference: { ...created.reference, operation: created.facts.operation } }),
				],
				inheritedSources: [],
			});
			mutateProjectedFeedback(result);
			const facts = await root.run((scope) =>
				fixture.reads.read({ operation: created.facts.operation, kind: "create" }, scope),
			);
			expect(facts).toStrictEqual(created.facts);
		});
	});

	it.each(drainCases)(
		"drains every sequential read before releasing the lease on $name",
		async ({ finish, expected }) => {
			await withReferenceStore(async (root) => {
				const fixture = projectionFixture(root);
				await fixture.create();
				await fixture.create();
				const enteredFirst = Promise.withResolvers<void>();
				const releaseFirst = Promise.withResolvers<void>();
				const enteredSecond = Promise.withResolvers<void>();
				const releaseSecond = Promise.withResolvers<void>();
				const readingRoot = await StoreRoot.open(root.path);
				const controller = new AbortController();
				try {
					const reads = new BindingOperationReads(
						readingRoot,
						new Publications(readingRoot, new PublicationProtocol()),
					);
					let count = 0;
					const projector = new PiActiveBranchBindingProjection(
						readingRoot,
						readSequence(reads, [
							async (fact) => {
								count += 1;
								enteredFirst.resolve();
								await releaseFirst.promise;
								return fact;
							},
							async (fact) => {
								count += 1;
								enteredSecond.resolve();
								await releaseSecond.promise;
								return fact;
							},
						]),
					);
					const returned = Promise.resolve("callback returned");
					const pending = readingRoot
						.run((scope) => {
							void projector.project(captureBranch(fixture.manager), scope);
							return returned;
						}, controller.signal)
						.catch(errorCause);
					await enteredFirst.promise;
					let closed = false;
					const closing = readingRoot.close().finally(() => {
						closed = true;
					});
					await expect(readingRoot.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
					const lease = join(root.paths.leases, `runtime-${readingRoot.leaseId}.lock`);
					expect({ closed, lease: await root.locks.probe(lease) }).toStrictEqual({ closed: false, lease: "held" });
					releaseFirst.resolve();
					await enteredSecond.promise;
					finish(controller);
					expect({ closed, count, lease: await root.locks.probe(lease) }).toStrictEqual({
						closed: false,
						count: 2,
						lease: "held",
					});
					releaseSecond.resolve();
					await expect(pending).resolves.toStrictEqual(expected);
					await closing;
					await expect(root.locks.probe(lease)).resolves.toBe("free");
				} finally {
					releaseFirst.resolve();
					releaseSecond.resolve();
					await readingRoot.close();
				}
			});
		},
	);

	it("rejects foreign and closed lifetime admissions", async () => {
		await withReferenceStore(async (root) => {
			const fixture = projectionFixture(root);
			await fixture.create();
			const other = await StoreRoot.open(root.path);
			try {
				await expect(
					other.run((scope) => fixture.projector.project(captureBranch(fixture.manager), scope)),
				).rejects.toBeInstanceOf(ForeignRuntimeAdmissionError);
			} finally {
				await other.close();
			}
			await root.close();
			await expect(fixture.project()).rejects.toBeInstanceOf(LeaseClosedError);
		});
	});
});
