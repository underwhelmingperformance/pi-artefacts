import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { CaptureCleanupConflictError } from "../../src/domain/capture-cleanup.ts";
import { removeCapture } from "../../src/service/library-removal.ts";
import { operation } from "../domain/storage-model-fixtures.ts";

function competingCleanup(phase: "plan" | "apply", reason: CaptureCleanupConflictError["reason"]) {
	const { signal } = new AbortController();
	const target = { ...operation, operationId: newOperationId() };
	const request = { operation, target };
	const plan = { ...request, root: "/store", bytes: 10, captureDigest: "a".repeat(64), digest: "b".repeat(64) };
	const receipt = {
		...plan,
		operation: { ...operation, operationId: newOperationId() },
		deletion: "complete",
	} as const;
	const conflict = new CaptureCleanupConflictError(reason);
	let committed = false;
	const compete = () => {
		committed = true;
		return Promise.reject(conflict);
	};
	const result = removeCapture(
		{
			recover: () => Promise.resolve(committed ? { receipt } : undefined),
			plan: () => (phase === "plan" ? compete() : Promise.resolve(plan)),
			apply: compete,
		},
		request,
		{
			signal,
			requireAuthority: () => {
				signal.throwIfAborted();
			},
			confirm: () => Promise.resolve(false),
		},
	);

	return { result, conflict, receipt };
}

describe("library capture removal", () => {
	it.each([
		{ phase: "plan", reason: "target" },
		{ phase: "apply", reason: "competing-target" },
	] as const)("recovers the competing receipt after a $reason conflict during $phase", async ({ phase, reason }) => {
		const { result, receipt } = competingCleanup(phase, reason);
		await expect(result).resolves.toStrictEqual({ receipt });
	});

	it.each([
		{ phase: "plan", reason: "competing-target" },
		{ phase: "apply", reason: "target" },
	] as const)("preserves a $reason conflict during $phase even if a receipt appears", async ({ phase, reason }) => {
		const { result, conflict } = competingCleanup(phase, reason);
		await expect(result).rejects.toBe(conflict);
	});
});
