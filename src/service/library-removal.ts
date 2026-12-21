import { CaptureCleanupConflictError, parseCaptureCleanupRequest } from "../domain/capture-cleanup.ts";
import type { CaptureCleanupPlan, CaptureCleanupRequest } from "../domain/capture-cleanup.ts";
import type { CaptureCleanup, CaptureCleanupOutcome } from "../storage/capture-cleanup.ts";
import { errorCause } from "../storage/errors.ts";

interface CaptureRemovalContext {
	readonly signal: Readonly<AbortSignal>;
	readonly requireAuthority: () => void;
	readonly confirm: (plan: CaptureCleanupPlan) => Promise<string | false>;
}

export async function removeCapture(
	cleanup: Pick<CaptureCleanup, "recover" | "plan" | "apply">,
	input: CaptureCleanupRequest,
	context: CaptureRemovalContext,
): Promise<CaptureCleanupOutcome | undefined> {
	const request = parseCaptureCleanupRequest(input);
	const { signal, requireAuthority, confirm } = context;
	const recover = () => cleanup.recover(request.target, requireAuthority, signal);
	const recovered = await recover();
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
			requireAuthority();
			replay = await recover();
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

	requireAuthority();
	const plan = await cleanup.plan(request, signal).catch((error: unknown) => recoverConflict(error, "target"));
	if ("receipt" in plan) {
		return plan;
	}

	requireAuthority();
	try {
		return await cleanup.apply(
			plan,
			async (proposal) => {
				requireAuthority();
				const approval = await confirm(proposal);
				requireAuthority();
				return approval;
			},
			signal,
			requireAuthority,
		);
	} catch (error) {
		return recoverConflict(error, "competing-target");
	}
}
