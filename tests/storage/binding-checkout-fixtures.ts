import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { onTestFinished, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin, VersionRef } from "../../src/api/types.ts";
import { decodeBindingCheckoutRecord, ownBindingCheckout } from "../../src/domain/binding-checkout.ts";
import type { BindingCheckoutRecord, CommittedCheckout } from "../../src/domain/binding-checkout.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { BindingCheckoutGate } from "../../src/storage/binding-checkouts.ts";
import type { CommittedPredecessor } from "../../src/storage/publication-namespace.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { createEvidence } from "./binding-create-fixtures.ts";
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

export function checkoutRecord(root: StoreRoot, input: ReturnType<typeof checkoutInput>) {
	return Promise.try(() => {
		const { operation } = ownBindingCheckout(input, root.identity.storageId);
		const text = createEvidence(root, operation)?.["receipt"];
		if (typeof text !== "string") {
			throw new TypeError("Expected a checkout receipt");
		}
		return decodeBindingCheckoutRecord(JSON.parse(text), operation);
	});
}

export function replaceCheckout(root: StoreRoot, record: BindingCheckoutRecord) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"));
	const text = JSON.stringify(record);
	const checksum = createHash("sha256").update(text).digest("hex");
	database
		.prepare("INSERT OR REPLACE INTO operation (receipt, checksum, operation_key) VALUES (?, ?, ?)")
		.run(text, checksum, operationKeyDigest(record.operation));
}

interface CheckoutHooks {
	readonly beforeCommit?: () => Promise<void> | void;
	readonly afterCommit?: (record: BindingCheckoutRecord) => void;
	readonly afterReserve?: (record: BindingCheckoutRecord) => void;
	readonly beforeRead?: () => void;
}

export function observeCheckouts(root: StoreRoot, hooks: CheckoutHooks) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const commit = queries.commitCheckout.bind(queries);
		const reserve = queries.reserveCheckout.bind(queries);
		const read = queries.read.bind(queries);
		queries.read = (...args) => {
			hooks.beforeRead?.();
			return read(...args);
		};
		queries.reserveCheckout = async (...args) => {
			const record = await reserve(...args);
			hooks.afterReserve?.(record);
			return record;
		};
		queries.commitCheckout = async (...args) => {
			await hooks.beforeCommit?.();
			const record = await commit(...args);
			hooks.afterCommit?.(record);
			return record;
		};
		return queries;
	});
	const restore = () => {
		spy.mockRestore();
	};
	onTestFinished(restore);
	return restore;
}

export function pauseCheckoutCommit(root: StoreRoot) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	observeCheckouts(root, {
		beforeCommit: () => {
			entered.resolve();
			return release.promise;
		},
	});
	return { entered: entered.promise, release: release.resolve };
}
