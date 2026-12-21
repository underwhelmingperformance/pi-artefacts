import { isDeepStrictEqual } from "node:util";

import pMap from "p-map";

import type { BindingSnapshot } from "../api/types.ts";
import type { InitialArtefact } from "../domain/publication.ts";
import { decodeBindingSnapshot, operationKeyDigest } from "../domain/storage-model.ts";
import { BindingReadCancelledError } from "../service/binding-operation-reads.ts";
import type {
	BindingOperationReads,
	BindingProjectionSelection,
	CommittedBindingOperation,
} from "../service/binding-operation-reads.ts";
import { runIoScope } from "../storage/kernel-lock.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import type { PiRegistryBranch } from "./registry-append.ts";
import {
	BINDING_MUTATION_REFERENCE_TYPE,
	PUBLICATION_REFERENCE_TYPE,
	readRegistryReference,
} from "./registry-reference.ts";
import type { PiRegistryReference } from "./registry-reference.ts";

export interface PiProjectedBinding {
	readonly binding: BindingSnapshot;
	readonly entryId: string;
	readonly reference: PiRegistryReference;
	readonly initialArtefact?: InitialArtefact;
}

export interface PiBranchBindingProjection {
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly bindings: readonly PiProjectedBinding[];
	readonly bindingAtEntry?: PiProjectedBinding;
	/** Original source identities and destinations only; these are not current-session authority. */
	readonly inheritedSources: readonly PiProjectedBinding[];
}

const originatingBindings = new WeakSet<PiProjectedBinding>();

/** Only current-session binding facts from canonical projection can prove an artefact origin. */
export function isOriginatingBinding(projected: PiProjectedBinding): boolean {
	return originatingBindings.has(projected);
}

export class PiBindingProjectionError extends Error {
	override readonly name = "PiBindingProjectionError";
	readonly reason: "ancestry" | "fact" | "duplicate" | "binding" | "generation";
	constructor(reason: PiBindingProjectionError["reason"]) {
		super("Pi branch references do not form a consistent binding history");
		this.reason = reason;
	}
}

function checkedFact(
	reference: PiRegistryReference,
	fact: CommittedBindingOperation,
	earlier: ReadonlySet<string>,
	sessionId: string,
): void {
	const { operation, origin, successorBinding: binding, expectedBindingGeneration: expected } = fact;
	decodeBindingSnapshot(binding);
	const newBinding = fact.kind === "create" || fact.kind === "attach";
	if (
		fact.kind !== reference.kind ||
		!isDeepStrictEqual(operation, reference.operation) ||
		origin.sessionId !== operation.sessionId ||
		origin.consumerId !== operation.consumerId ||
		binding.feedback.sessionId !== origin.sessionId ||
		binding.feedback.bindingId !== binding.id ||
		// SDK forks recreate labels without retaining foreign operation anchors.
		(origin.sessionId === sessionId && origin.anchorEntryId !== undefined && !earlier.has(origin.anchorEntryId)) ||
		(fact.initialArtefact !== undefined && fact.initialArtefact.sessionId !== origin.sessionId) ||
		(newBinding
			? expected !== undefined ||
				origin.bindingId !== undefined ||
				origin.bindingGeneration !== undefined ||
				(binding.feedback.kind === "consumer" && binding.feedback.consumerId !== origin.consumerId)
			: expected === undefined ||
				origin.bindingId !== binding.id ||
				origin.bindingGeneration !== expected ||
				binding.generation === expected ||
				binding.selectedVersion === undefined) ||
		(newBinding &&
			(binding.draft === undefined ||
				(binding.selectedVersion === undefined) !== (fact.initialArtefact !== undefined))) ||
		(fact.kind === "create" && binding.selectedVersion !== undefined)
	) {
		throw new PiBindingProjectionError("fact");
	}
}

/** A read of captured getBranch() ancestry, not a grant of authority after any asynchronous branch change. */
export class PiActiveBranchBindingProjection {
	readonly #root: StoreRoot;
	readonly #reads: Readonly<Pick<BindingOperationReads, "readBatch">>;

	constructor(root: StoreRoot, reads: Readonly<Pick<BindingOperationReads, "readBatch">>) {
		this.#root = root;
		this.#reads = reads;
	}

	project(
		branch: PiRegistryBranch,
		admission: LockScope,
		selection?: BindingProjectionSelection & { readonly atEntryId?: string },
	): Promise<PiBranchBindingProjection> {
		const { sessionId, leafId } = branch;
		const entries = branch.entries.map((entry) => ({
			id: entry.id,
			parentId: entry.parentId,
			reference:
				entry.type === "custom" &&
				(entry.customType === PUBLICATION_REFERENCE_TYPE || entry.customType === BINDING_MUTATION_REFERENCE_TYPE)
					? readRegistryReference(entry.customType, entry.data)
					: undefined,
		}));
		const inputs = entries.flatMap(({ reference }) =>
			reference ? [{ kind: reference.kind, operation: reference.operation }] : [],
		);
		return this.#root.track(admission, () =>
			runIoScope(async (scope) => {
				BindingReadCancelledError.check(scope.signal);
				const earlier = new Set<string>();
				const bindings = new Map<string, PiProjectedBinding>();
				const historical: { bindingAtEntry?: PiProjectedBinding } = {};
				const origins = new Set<BindingSnapshot["id"]>();
				const generations = new Set<string>();
				const drafts = new Set<string>();
				const artefacts = new Set<string>();
				const applied = new Map<string, CommittedBindingOperation>();
				let parentId = entries[0]?.parentId ?? undefined;
				if (parentId !== undefined) {
					throw new PiBindingProjectionError("ancestry");
				}
				const batchSize = 32;
				let offset = 0;
				let batch: readonly (CommittedBindingOperation | undefined)[] = [];
				const read = async () => {
					const index = offset % batchSize;
					if (index === 0) {
						const next = inputs.slice(offset, offset + batchSize);
						batch = await this.#reads.readBatch(next, scope, selection);
						if (batch.length !== next.length) {
							throw new PiBindingProjectionError("fact");
						}
					}
					BindingReadCancelledError.check(selection?.signal);
					offset += 1;
					return batch[index];
				};
				await pMap(
					entries,
					async (entry) => {
						BindingReadCancelledError.check(scope.signal);
						if ((entry.parentId ?? undefined) !== parentId || earlier.has(entry.id)) {
							throw new PiBindingProjectionError("ancestry");
						}
						const { reference } = entry;
						const fact = reference && (await read());
						BindingReadCancelledError.check(scope.signal);
						if (reference !== undefined && fact !== undefined) {
							checkedFact(reference, fact, earlier, sessionId);
							const key = operationKeyDigest(reference.operation);
							const duplicate = applied.get(key);
							if (duplicate === undefined) {
								const binding = fact.successorBinding;
								const previous = bindings.get(binding.id);
								if (fact.kind === "create" || fact.kind === "attach") {
									if (
										previous !== undefined ||
										(fact.initialArtefact !== undefined && artefacts.has(binding.artefactId))
									) {
										throw new PiBindingProjectionError("binding");
									}
								} else if (
									previous === undefined ||
									previous.reference.operation.sessionId !== fact.operation.sessionId ||
									previous.binding.generation !== fact.expectedBindingGeneration ||
									previous.binding.artefactId !== binding.artefactId ||
									!isDeepStrictEqual(previous.binding.feedback, binding.feedback) ||
									(fact.kind === "publish" && !isDeepStrictEqual(previous.binding.draft, binding.draft))
								) {
									throw new PiBindingProjectionError("binding");
								}
								if (generations.has(binding.generation)) {
									throw new PiBindingProjectionError("generation");
								}
								if (binding.draft !== undefined && fact.kind !== "publish") {
									if (drafts.has(binding.draft.id)) {
										throw new PiBindingProjectionError("binding");
									}
									drafts.add(binding.draft.id);
								}
								if (previous === undefined && fact.initialArtefact !== undefined) {
									origins.add(binding.id);
								}
								generations.add(binding.generation);
								artefacts.add(binding.artefactId);
								bindings.set(binding.id, {
									binding,
									entryId: entry.id,
									reference,
									...(binding.selectedVersion === undefined && fact.initialArtefact !== undefined
										? { initialArtefact: fact.initialArtefact }
										: {}),
								});
								applied.set(key, fact);
							} else if (!isDeepStrictEqual(duplicate, fact)) {
								throw new PiBindingProjectionError("duplicate");
							}
						}
						if (selection?.atEntryId === entry.id) {
							const selected = bindings.get(selection.bindingId);
							if (selected?.reference.operation.sessionId === sessionId) {
								historical.bindingAtEntry = selected;
							}
						}
						earlier.add(entry.id);
						parentId = entry.id;
					},
					{ concurrency: 1 },
				);
				BindingReadCancelledError.check(scope.signal);
				if (parentId !== (leafId ?? undefined)) {
					throw new PiBindingProjectionError("ancestry");
				}
				const projection = structuredClone({
					sessionId,
					leafId,
					...historical,
					bindings: [...bindings.values()].filter((fact) => fact.reference.operation.sessionId === sessionId),
					inheritedSources: [...bindings.values()].filter((fact) => fact.reference.operation.sessionId !== sessionId),
				});
				for (const projected of projection.bindings) {
					if (origins.has(projected.binding.id)) {
						originatingBindings.add(projected);
					}
				}
				return projection;
			}, admission.signal),
		);
	}
}
