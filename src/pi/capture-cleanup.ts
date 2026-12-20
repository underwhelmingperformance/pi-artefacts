import { createHash } from "node:crypto";

import type { OperationId, Page } from "../api/types.ts";
import type { CaptureCleanupPlan, CaptureCleanupCandidate } from "../domain/capture-cleanup.ts";
import { operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { CaptureCleanup, CaptureCleanupConflictError } from "../storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../storage/capture-cleanup.ts";
import { errorCause } from "../storage/errors.ts";
import type { PublicationOperationLimits } from "../storage/publication-namespace.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { UNPUBLISHED_INHERITANCE_CONSUMER } from "./binding-inheritance.ts";

interface CleanupOrigin {
	readonly signal: Readonly<AbortSignal>;
	readonly requireOrigin: () => void;
}

export interface AdmittedCaptureCleanup extends CleanupOrigin {
	readonly candidates: (limit: number, after?: string) => Promise<Page<CaptureCleanupCandidate>>;
	readonly run: (
		copyOperationId: OperationId,
		confirm: (plan: CaptureCleanupPlan) => Promise<string | false>,
	) => Promise<CaptureCleanupOutcome | undefined>;
}

interface CaptureCleanupHost extends CleanupOrigin {
	readonly root: Promise<StoreRoot>;
	readonly limits: PublicationOperationLimits;
	readonly sessionId: string;
}

function captureCleanupOperationKey(target: OperationKey): OperationKey {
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
	const { signal, requireOrigin } = host;
	requireOrigin();

	const scope = { sessionId: host.sessionId, consumerId: UNPUBLISHED_INHERITANCE_CONSUMER };
	const candidates: AdmittedCaptureCleanup["candidates"] = async (limit, after) => {
		requireOrigin();
		const root = await host.root;
		requireOrigin();
		const cleanup = new CaptureCleanup(root, { operationLimits: host.limits });
		const page = await cleanup.candidates(scope, limit, after, signal);
		requireOrigin();
		return page;
	};

	const run: AdmittedCaptureCleanup["run"] = async (copyOperationId, confirm) => {
		requireOrigin();
		const root = await host.root;
		requireOrigin();

		const target: OperationKey = {
			storageId: root.identity.storageId,
			...scope,
			operationId: copyOperationId,
		};
		const cleanup = new CaptureCleanup(root, { operationLimits: host.limits });
		const recovered = await cleanup.recover(target, requireOrigin, signal);
		if (recovered !== undefined) {
			return recovered;
		}

		const recoverConflict = async (
			error: unknown,
			reason: "target" | "competing-target",
		): Promise<CaptureCleanupOutcome> => {
			if (!(error instanceof CaptureCleanupConflictError) || error.reason !== reason) {
				throw error;
			}

			let replay: CaptureCleanupOutcome | undefined = undefined;
			try {
				requireOrigin();
				replay = await cleanup.recover(target, requireOrigin, signal);
			} catch (recoveryError) {
				const cause = errorCause(recoveryError);
				const combined = new AggregateError([error, cause], "Competing capture cleanup and receipt recovery failed", {
					cause,
				});
				throw combined;
			}
			if (replay === undefined) {
				throw error;
			}
			return replay;
		};

		requireOrigin();
		const plan = await cleanup
			.plan({ operation: captureCleanupOperationKey(target), target }, signal)
			.catch((error: unknown) => recoverConflict(error, "target"));
		if ("receipt" in plan) {
			return plan;
		}

		requireOrigin();
		try {
			return await cleanup.apply(
				plan,
				async (proposal) => {
					requireOrigin();
					const approval = await confirm(proposal);
					requireOrigin();
					return approval;
				},
				signal,
				requireOrigin,
			);
		} catch (error) {
			return recoverConflict(error, "competing-target");
		}
	};

	return { signal, requireOrigin, candidates, run };
}
