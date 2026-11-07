import { describe, expect, it, vi } from "vitest";

import type { ProcessSuspensionObserver } from "./process-suspension.ts";
import { waitForSuspension } from "./process-suspension.ts";

describe(waitForSuspension, () => {
	it.for([
		{ kind: "immediate stop", observations: [true] },
		{ kind: "repeated observation", observations: [false, false, true] },
	])("uses the supplied observer for $kind", async ({ observations }) => {
		const ownerPid = -1;
		const { signal } = new AbortController();
		const isStopped = vi
			.fn<ProcessSuspensionObserver["isStopped"]>()
			.mockRejectedValue(new Error("Unexpected extra observation"));
		for (const stopped of observations) {
			isStopped.mockResolvedValueOnce(stopped);
		}
		const observer: ProcessSuspensionObserver = { isStopped };

		await expect(waitForSuspension(ownerPid, signal, observer)).resolves.toBeUndefined();
		expect(isStopped.mock.calls).toStrictEqual(observations.map(() => [ownerPid]));
	});

	it("rejects pre-aborted admission with the original reason without observing", async () => {
		const reason = new Error("Suspension wait cancelled");
		const signal = AbortSignal.abort(reason);
		const isStopped = vi
			.fn<ProcessSuspensionObserver["isStopped"]>()
			.mockRejectedValue(new Error("Unexpected observation"));
		const observer: ProcessSuspensionObserver = { isStopped };

		await expect(waitForSuspension(-1, signal, observer)).rejects.toBe(reason);
		expect(isStopped.mock.calls).toStrictEqual([]);
	});
});
