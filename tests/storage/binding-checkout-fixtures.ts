import { readFile } from "node:fs/promises";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin, VersionRef } from "../../src/api/types.ts";
import { decodeBindingCheckoutRecord, ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import type { BindingCheckoutRecord, CommittedCheckout } from "../../src/domain/binding-checkout.ts";
import type { BindingCheckoutGate } from "../../src/storage/binding-checkouts.ts";
import type { CommittedPredecessor } from "../../src/storage/publication-namespace.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { attachmentInput, attachmentSource, AttachmentProtocol } from "./reference-attachment-fixtures.ts";

export function checkoutInput(binding: BindingSnapshot, ref: VersionRef) {
	return {
		operationId: newOperationId(),
		origin: {
			sessionId: "attached-session",
			consumerId: "checkout-caller",
			anchorEntryId: "attached-anchor",
			bindingId: binding.id,
			bindingGeneration: binding.generation,
		},
		workspaceId: "current-workspace",
		request: { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref },
	} as const;
}

export class CheckoutProtocol implements BindingCheckoutGate {
	active = true;
	anchor = "attached-anchor";
	binding: BindingSnapshot;
	readonly consumed: { readonly origin: OperationOrigin; readonly result: CommittedCheckout }[] = [];
	constructor(binding: BindingSnapshot) {
		this.binding = structuredClone(binding);
	}
	eligible(candidate: CommittedPredecessor): boolean {
		return (
			this.active && candidate.origin.sessionId === "attached-session" && candidate.origin.anchorEntryId === this.anchor
		);
	}
	validate(origin: OperationOrigin, workspaceId: string): BindingSnapshot | undefined {
		return this.active &&
			origin.sessionId === "attached-session" &&
			origin.anchorEntryId === this.anchor &&
			workspaceId === "current-workspace" &&
			origin.bindingId === this.binding.id &&
			origin.bindingGeneration === this.binding.generation
			? structuredClone(this.binding)
			: undefined;
	}
	consume(record: BindingCheckoutRecord): void {
		const { origin, result } = record;
		this.consumed.push(structuredClone({ origin, result }));
		this.binding = structuredClone(result.binding);
	}
}

export async function checkoutSource(root: StoreRoot, feedback: "pi" | "consumer" = "consumer") {
	const source = await attachmentSource(root);
	const attached = await root.run((scope) =>
		new ReferenceAttachments(root, new AttachmentProtocol()).attach(
			attachmentInput(source.second.version.ref, feedback),
			scope,
		),
	);
	return { ...source, binding: attached.binding, input: checkoutInput(attached.binding, source.first.version.ref) };
}

export async function checkoutRecord(root: StoreRoot, input: ReturnType<typeof checkoutInput>) {
	const owned = ownBindingCheckout(input, root.identity.storageId);
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
	return decodeBindingCheckoutRecord(raw, owned.operation);
}
