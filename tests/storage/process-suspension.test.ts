import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import type { ProcessSuspensionIo, ProcessSuspensionObserver } from "./process-suspension.ts";
import { waitForSuspension } from "./process-suspension.ts";

describe(waitForSuspension, () => {
	it.for([
		{ kind: "immediate stop", ownerPid: -1, observations: [true] },
		{ kind: "repeated observation", ownerPid: -1, observations: [false, false, true] },
		{ kind: "undefined owner", ownerPid: undefined, observations: [true] },
	])("uses the supplied IO for $kind", async ({ ownerPid, observations }) => {
		const { signal } = new AbortController();
		const isStopped = vi
			.fn<ProcessSuspensionObserver["isStopped"]>()
			.mockRejectedValue(new Error("Unexpected extra observation"));
		for (const stopped of observations) {
			isStopped.mockResolvedValueOnce(stopped);
		}
		const yieldTurn = vi.fn<ProcessSuspensionIo["yield"]>(() => Promise.resolve());
		const io: ProcessSuspensionIo = { isStopped, yield: yieldTurn };

		await expect(waitForSuspension(ownerPid, signal, io)).resolves.toBeUndefined();
		expect(isStopped.mock.calls).toStrictEqual(observations.map(() => [ownerPid]));
		expect(yieldTurn.mock.calls).toStrictEqual(observations.slice(1).map(() => []));
	});

	it("rejects pre-aborted admission with the original reason without observing or yielding", async () => {
		const reason = new Error("Suspension wait cancelled");
		const signal = AbortSignal.abort(reason);
		const isStopped = vi
			.fn<ProcessSuspensionObserver["isStopped"]>()
			.mockRejectedValue(new Error("Unexpected observation"));
		const yieldTurn = vi.fn<ProcessSuspensionIo["yield"]>().mockRejectedValue(new Error("Unexpected yield"));
		const io: ProcessSuspensionIo = { isStopped, yield: yieldTurn };

		await expect(waitForSuspension(-1, signal, io)).rejects.toBe(reason);
		expect(isStopped.mock.calls).toStrictEqual([]);
		expect(yieldTurn.mock.calls).toStrictEqual([]);
	});

	it("preserves the observation error without yielding", async () => {
		const failure = new Error("Native observation failed");
		const { signal } = new AbortController();
		const isStopped = vi.fn<ProcessSuspensionObserver["isStopped"]>().mockRejectedValue(failure);
		const yieldTurn = vi.fn<ProcessSuspensionIo["yield"]>().mockRejectedValue(new Error("Unexpected yield"));
		const io: ProcessSuspensionIo = { isStopped, yield: yieldTurn };

		await expect(waitForSuspension(-1, signal, io)).rejects.toBe(failure);
		expect(isStopped.mock.calls).toStrictEqual([[-1]]);
		expect(yieldTurn.mock.calls).toStrictEqual([]);
	});
});

describe("suspension observation ownership", () => {
	it("awaits a pending yield before observing again", async () => {
		const entered = Promise.withResolvers<void>();
		const completion = Promise.withResolvers<void>();
		const events: string[] = [];
		const { signal } = new AbortController();
		const isStopped = vi
			.fn<ProcessSuspensionObserver["isStopped"]>()
			.mockRejectedValue(new Error("Unexpected extra observation"))
			.mockImplementationOnce(() => {
				events.push("observed-running");
				return Promise.resolve(false);
			})
			.mockImplementationOnce(() => {
				events.push("observed-stopped");
				return Promise.resolve(true);
			});
		async function completeYield(): Promise<void> {
			await completion.promise;
			events.push("yield-completed");
		}
		const yieldFinished = completeYield();
		const yieldTurn = vi
			.fn<ProcessSuspensionIo["yield"]>()
			.mockRejectedValue(new Error("Unexpected extra yield"))
			.mockImplementationOnce(() => {
				events.push("yield-entered");
				entered.resolve();
				return yieldFinished;
			});
		const io: ProcessSuspensionIo = { isStopped, yield: yieldTurn };
		const operation = waitForSuspension(-1, signal, io);
		async function observe(): Promise<void> {
			try {
				await operation;
				events.push("resolved");
			} catch {
				events.push("rejected");
			}
		}
		const settled = observe();
		try {
			await Promise.race([entered.promise, settled]);
			await setImmediate();
			expect({ observations: isStopped.mock.calls, yields: yieldTurn.mock.calls, events }).toStrictEqual({
				observations: [[-1]],
				yields: [[]],
				events: ["observed-running", "yield-entered"],
			});
		} finally {
			completion.resolve();
			await yieldFinished;
			await settled;
		}
		await expect(operation).resolves.toBeUndefined();
		expect({ observations: isStopped.mock.calls, yields: yieldTurn.mock.calls, events }).toStrictEqual({
			observations: [[-1], [-1]],
			yields: [[]],
			events: ["observed-running", "yield-entered", "yield-completed", "observed-stopped", "resolved"],
		});
	});

	it("drains a pending yield before propagating cancellation without observing again", async () => {
		const entered = Promise.withResolvers<void>();
		const completion = Promise.withResolvers<void>();
		const events: string[] = [];
		const controller = new AbortController();
		const failure = new Error("Yield cancelled");
		const isStopped = vi
			.fn<ProcessSuspensionObserver["isStopped"]>()
			.mockRejectedValue(new Error("Unexpected extra observation"))
			.mockImplementationOnce(() => {
				events.push("observed-running");
				return Promise.resolve(false);
			});
		async function completeYield(): Promise<void> {
			await completion.promise;
			events.push("yield-completed");
		}
		const yieldFinished = completeYield();
		const yieldTurn = vi
			.fn<ProcessSuspensionIo["yield"]>()
			.mockRejectedValue(new Error("Unexpected extra yield"))
			.mockImplementationOnce(() => {
				events.push("yield-entered");
				entered.resolve();
				return yieldFinished;
			});
		const io: ProcessSuspensionIo = { isStopped, yield: yieldTurn };
		const operation = waitForSuspension(-1, controller.signal, io);
		async function observe(): Promise<void> {
			try {
				await operation;
				events.push("resolved");
			} catch {
				events.push("rejected");
			}
		}
		const settled = observe();
		try {
			await Promise.race([entered.promise, settled]);
			controller.abort(failure);
			await setImmediate();
			expect({ observations: isStopped.mock.calls, yields: yieldTurn.mock.calls, events }).toStrictEqual({
				observations: [[-1]],
				yields: [[]],
				events: ["observed-running", "yield-entered"],
			});
		} finally {
			completion.resolve();
			await yieldFinished;
			await settled;
		}
		await expect(operation).rejects.toBe(failure);
		expect({ observations: isStopped.mock.calls, yields: yieldTurn.mock.calls, events }).toStrictEqual({
			observations: [[-1]],
			yields: [[]],
			events: ["observed-running", "yield-entered", "yield-completed", "rejected"],
		});
	});

	it.for([true, false])(
		"drains an outstanding native observation returning %s before propagating cancellation",
		async (stopped) => {
			const entered = Promise.withResolvers<void>();
			const completion = Promise.withResolvers<void>();
			const events: string[] = [];
			const controller = new AbortController();
			const failure = new Error("Observation cancelled");
			const isStopped = vi.fn<ProcessSuspensionObserver["isStopped"]>().mockImplementationOnce(async () => {
				entered.resolve();
				await completion.promise;
				events.push("native-completed");
				return stopped;
			});
			const yieldTurn = vi.fn<ProcessSuspensionIo["yield"]>().mockRejectedValue(new Error("Unexpected yield"));
			const io: ProcessSuspensionIo = { isStopped, yield: yieldTurn };
			const operation = waitForSuspension(-1, controller.signal, io);
			async function observe(): Promise<void> {
				try {
					await operation;
					events.push("resolved");
				} catch {
					events.push("rejected");
				}
			}
			const settled = observe();
			try {
				await Promise.race([entered.promise, settled]);
				expect(isStopped.mock.calls).toStrictEqual([[-1]]);
				controller.abort(failure);
				await setImmediate();
				expect([...events]).toStrictEqual([]);
				expect(yieldTurn.mock.calls).toStrictEqual([]);
			} finally {
				completion.resolve();
				await settled;
			}
			await expect(operation).rejects.toBe(failure);
			expect(events).toStrictEqual(["native-completed", "rejected"]);
			expect(isStopped.mock.calls).toStrictEqual([[-1]]);
			expect(yieldTurn.mock.calls).toStrictEqual([]);
		},
	);
});
