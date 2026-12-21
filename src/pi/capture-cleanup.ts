import { createHash } from "node:crypto";

import type { OperationId, Page } from "../api/types.ts";
import type { CaptureCleanupPlan, CaptureCleanupCandidate, CaptureCleanupReceipt } from "../domain/capture-cleanup.ts";
import { operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { removeCapture } from "../service/library-removal.ts";
import { CaptureCleanup, CaptureCleanupConflictError } from "../storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../storage/capture-cleanup.ts";
import type { PublicationOperationLimits } from "../storage/publication-namespace.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { UNPUBLISHED_INHERITANCE_CONSUMER } from "./binding-inheritance.ts";

interface CleanupOrigin {
	readonly signal: Readonly<AbortSignal>;
	readonly requireOrigin: () => void;
}

export interface AdmittedCaptureCleanup extends CleanupOrigin {
	readonly candidates: (limit: number, after?: string) => Promise<Page<CaptureCleanupCandidate>>;
	readonly status: (operationId: OperationId) => Promise<CaptureCleanupReceipt["deletion"] | undefined>;
	readonly run: (
		operationId: OperationId,
		confirm: (plan: CaptureCleanupPlan) => Promise<string | false>,
	) => Promise<CaptureCleanupOutcome | undefined>;
}

export interface PublicationCleanupSource {
	readonly consumerId: "artefact-tool";
	readonly newOperationId: () => OperationId;
}

interface CaptureCleanupHost extends CleanupOrigin {
	readonly root: Promise<StoreRoot>;
	readonly limits: PublicationOperationLimits;
	readonly sessionId: string;
	readonly publication: PublicationCleanupSource | undefined;
}

function inheritedCopyCleanupKey(target: OperationKey): OperationKey {
	const hash = createHash("sha256")
		.update("pi-artefacts:native-capture-cleanup-operation:v1\0")
		.update(operationKeyDigest(target))
		.digest();
	hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x80, 6);
	hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8);
	const hex = hash.toString("hex", 0, 16);
	const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	return parseOperationKey({ ...target, operationId: `operation_${uuid}` });
}

export function admitCaptureCleanup(host: CaptureCleanupHost): AdmittedCaptureCleanup {
	const { signal, requireOrigin, publication } = host;
	requireOrigin();

	const scope = { sessionId: host.sessionId, consumerId: publication?.consumerId ?? UNPUBLISHED_INHERITANCE_CONSUMER };
	const candidates: AdmittedCaptureCleanup["candidates"] = async (limit, after) => {
		requireOrigin();
		const root = await host.root;
		requireOrigin();
		const cleanup = new CaptureCleanup(root, { operationLimits: host.limits });
		const page = await cleanup.candidates(scope, limit, after, signal);
		requireOrigin();
		return page;
	};

	const resolveTarget = async (operationId: OperationId) => {
		requireOrigin();
		const root = await host.root;
		requireOrigin();

		const target: OperationKey = {
			storageId: root.identity.storageId,
			...scope,
			operationId,
		};
		return { root, target };
	};

	const status: AdmittedCaptureCleanup["status"] = async (operationId) => {
		const { root, target } = await resolveTarget(operationId);
		const receipt = await root.run((lock) => root.publications(lock).cleanupForTarget(target), signal);
		requireOrigin();
		if (receipt && receipt.root !== root.path) {
			throw new CaptureCleanupConflictError("target");
		}
		return receipt?.deletion;
	};

	const run: AdmittedCaptureCleanup["run"] = async (operationId, confirm) => {
		const { root, target } = await resolveTarget(operationId);
		const cleanup = new CaptureCleanup(root, { operationLimits: host.limits });
		const operation = publication
			? { ...target, operationId: publication.newOperationId() }
			: inheritedCopyCleanupKey(target);
		return removeCapture(cleanup, { operation, target }, { signal, requireAuthority: requireOrigin, confirm });
	};

	return { signal, requireOrigin, candidates, status, run };
}
