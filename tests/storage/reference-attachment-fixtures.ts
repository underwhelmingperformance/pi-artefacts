import { newOperationId } from "../../src/api/identifiers.ts";
import type { VersionRef } from "../../src/api/types.ts";
import { decodeReferenceAttachmentRecord, ownReferenceAttachment } from "../../src/domain/reference-attachment.ts";
import type { AttachmentOrigin, CommittedAttachment } from "../../src/domain/reference-attachment.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { ReferenceAttachmentGate } from "../../src/storage/reference-attachments.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { attachmentEvidence } from "./attachment-evidence.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";

export function attachmentInput(ref: VersionRef, feedback: "pi" | "consumer" = "pi") {
	return {
		operationId: newOperationId(),
		origin: { sessionId: "attached-session", consumerId: "attached-consumer", anchorEntryId: "attached-anchor" },
		workspaceId: "attached-workspace",
		request: { mode: "reference", ref, feedback },
	} as const;
}

export class AttachmentProtocol implements ReferenceAttachmentGate {
	active = true;
	anchor = "attached-anchor";
	readonly consumed: { readonly origin: AttachmentOrigin; readonly result: CommittedAttachment }[] = [];
	validate(origin: AttachmentOrigin): boolean {
		return this.active && origin.sessionId === "attached-session" && origin.anchorEntryId === this.anchor;
	}
	consume(origin: AttachmentOrigin, result: CommittedAttachment): void {
		if (!this.consumed.some((entry) => entry.result.binding.id === result.binding.id)) {
			this.consumed.push(structuredClone({ origin, result }));
		}
	}
}

export function attachmentRecord(root: StoreRoot, input: ReturnType<typeof attachmentInput>) {
	return Promise.try(() => {
		const owned = ownReferenceAttachment(input, root.identity.storageId);
		const raw: unknown = attachmentEvidence(root, owned.operation);
		return decodeReferenceAttachmentRecord(raw, owned.operation);
	});
}

export async function attachmentSource(root: StoreRoot) {
	const original = publicationInput();
	const entry = "index.html";
	const files = [
		{ path: "assets/binary.bin", content: { kind: "bytes", data: new Uint8Array([0, 255, 1, 128]) } },
		{ path: entry, content: { kind: "utf8", text: "<h1>Original immutable version</h1>" } },
	] as const;
	const input = {
		...original,
		request: { ...original.request, source: { kind: "files", files } },
	};
	const gate = new PublicationProtocol();
	const publications = new Publications(root, gate, { now: () => new Date("2026-01-01T00:00:00.000Z") });
	const first = await root.run((scope) => publications.publish(input, scope));
	const next = nextPublication(original, first);
	const second = await root.run((scope) =>
		publications.publish(
			{
				...next,
				request: {
					...next.request,
					source: { kind: "files", files: [{ path: entry, content: { kind: "utf8", text: "<h1>New head</h1>" } }] },
				},
			},
			scope,
		),
	);
	return { first, second, files, entry, input };
}
