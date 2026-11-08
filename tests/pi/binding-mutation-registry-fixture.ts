import { isDeepStrictEqual } from "node:util";

import type { BindingSnapshot, OperationOrigin } from "../../src/api/types.ts";
import { decodeBindingSnapshot } from "../../src/domain/storage-model.ts";
import { bindingMutationRecordId, PiBindingMutationRegistryAppend } from "../../src/pi/binding-mutation-registry.ts";
import type { BindingMutationKind, BindingMutationRegistryResult } from "../../src/pi/binding-mutation-registry.ts";
import { registryFixture } from "./publication-registry-fixture.ts";

export async function bindingMutationRegistryFixture(kind: BindingMutationKind, persistent = false) {
	const fixture = await registryFixture(persistent);
	const { selectedVersion, ...unpublished } = fixture.result.successorBinding;
	const binding = kind === "create" ? unpublished : fixture.result.successorBinding;
	const result: BindingMutationRegistryResult = {
		kind,
		binding:
			kind === "attach"
				? binding
				: decodeBindingSnapshot({
						...binding,
						draft: {
							id: "draft_11111111-1111-4111-8111-111111111111",
							directory: "/fixture/draft",
							entryFile: "index.html",
							...(kind === "checkout" ? { sourceVersion: selectedVersion } : {}),
						},
					}),
	};
	const origin: OperationOrigin =
		kind === "checkout"
			? fixture.origin
			: {
					sessionId: fixture.origin.sessionId,
					consumerId: fixture.origin.consumerId,
					anchorEntryId: fixture.anchor,
				};
	const current: { binding: BindingSnapshot; anchor: string } = {
		binding: structuredClone(result.binding),
		anchor: fixture.anchor,
	};
	const append = new PiBindingMutationRegistryAppend(
		fixture.original.pi,
		fixture.original.ctx,
		fixture.original.lifetime.signal,
		(source, expected, branch) =>
			source.sessionId === origin.sessionId &&
			source.consumerId === origin.consumerId &&
			source.bindingId === origin.bindingId &&
			source.bindingGeneration === origin.bindingGeneration &&
			isDeepStrictEqual(expected, result) &&
			branch.entries.some((entry) => entry.id === current.anchor) &&
			isDeepStrictEqual(current.binding, expected.binding),
	);
	const recordId = bindingMutationRecordId(kind, fixture.key);
	return {
		...fixture,
		append,
		origin,
		recordId,
		result,
		publicationResult: fixture.result,
		changeBinding(successor: BindingSnapshot) {
			current.binding = successor;
		},
		changeAnchor() {
			current.anchor = "missing";
		},
		record: () => append.record(fixture.key, origin, recordId, result),
	};
}
