import { access } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin, RegistryStatus, VersionRef } from "../../src/api/types.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { CommittedPredecessor } from "../../src/storage/publication-namespace.ts";
import type { PublicationGate } from "../../src/storage/publications.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";

export async function publicationEnvelopeInstalled(root: StoreRoot, ref: VersionRef): Promise<boolean> {
	try {
		await access(join(root.versionPath(ref), "installed.json"));
		return true;
	} catch (error) {
		if (!hasFileErrorCode(error, "ENOENT")) {
			throw errorCause(error);
		}
		return false;
	}
}

export function publicationInput() {
	const files = [{ path: "index.html", content: { kind: "utf8", text: "<h1>Original</h1>" } }] as const;
	const bundleFiles = [{ path: "runtime.js", content: { kind: "utf8", text: "export {};" } }] as const;
	const inventory = OwnedFiles.inventoryOf(new OwnedFiles(bundleFiles));
	return {
		operationId: newOperationId(),
		origin: {
			sessionId: "session",
			consumerId: "consumer",
			anchorEntryId: "anchor",
			bindingId: binding.id,
			bindingGeneration: binding.generation,
		},
		request: {
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			versionDescription: "First",
			source: { kind: "files", files },
		},
		initialArtefact: {
			format: "html",
			title: "Title",
			description: "Description",
			workspaceId: "workspace",
			sessionId: "session",
		},
		bundle: { files: bundleFiles, digest: parseCaptureInventory(inventory).digest },
	} as const;
}

/** Controlled branch protocol, not a Pi implementation or a registry receipt. */
export class PublicationProtocol implements PublicationGate {
	binding: BindingSnapshot = binding;
	anchor = "anchor";
	active = true;
	readonly consumed: { readonly origin: OperationOrigin; readonly result: CommittedPublication }[] = [];
	eligible(candidate: CommittedPredecessor): boolean {
		return (
			this.active &&
			candidate.origin.sessionId === this.binding.feedback.sessionId &&
			candidate.origin.anchorEntryId === this.anchor
		);
	}
	validate(origin: OperationOrigin): BindingSnapshot | undefined {
		if (
			!this.active ||
			origin.anchorEntryId !== this.anchor ||
			origin.bindingId !== this.binding.id ||
			origin.bindingGeneration !== this.binding.generation
		) {
			return undefined;
		}
		return structuredClone(this.binding);
	}
	consume(origin: OperationOrigin, result: CommittedPublication): void {
		if (this.binding.generation === result.successorBinding.generation) {
			return;
		}
		this.binding = structuredClone(result.successorBinding);
		this.consumed.push({ origin, result });
	}
}

/** Controlled branch recorder: recorded outcomes refer to checked fixture entries, never session-disk persistence. */
export class RecordingPublicationProtocol extends PublicationProtocol {
	transition = true;
	readonly entries: {
		readonly recordId: string;
		readonly origin: OperationOrigin;
		readonly result: CommittedPublication;
	}[] = [];
	readonly attempts: string[] = [];
	record(origin: OperationOrigin, recordId: string, result: CommittedPublication): RegistryStatus {
		this.attempts.push(recordId);
		if (
			!this.active ||
			this.anchor !== origin.anchorEntryId ||
			origin.sessionId !== this.binding.feedback.sessionId ||
			this.binding.id !== origin.bindingId ||
			JSON.stringify(this.binding) !== JSON.stringify(result.successorBinding)
		) {
			return { status: "pending", recordId, reason: "stale-branch" };
		}
		if (this.transition) {
			return { status: "pending", recordId, reason: "transition" };
		}
		if (!this.entries.some((entry) => entry.recordId === recordId)) {
			this.entries.push(structuredClone({ recordId, origin, result }));
		}
		const recorded = this.entries.find((entry) => entry.recordId === recordId);
		if (JSON.stringify(recorded) !== JSON.stringify({ recordId, origin, result })) {
			throw new Error("Fixture registry entry disagrees with the publication");
		}
		return { status: "recorded", recordId, persistence: "session-managed" };
	}
}

export function nextPublication(previous: ReturnType<typeof publicationInput>, result: CommittedPublication) {
	return {
		...previous,
		operationId: newOperationId(),
		origin: { ...previous.origin, bindingGeneration: result.successorBinding.generation },
		request: {
			...previous.request,
			expectedBindingGeneration: result.successorBinding.generation,
			base_version: result.version.ref.version,
		},
	};
}
