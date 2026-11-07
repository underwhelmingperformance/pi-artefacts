import assert from "node:assert/strict";
import { getEventListeners } from "node:events";

import pMap from "p-map";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PendingReconciliationScheduler } from "../../src/service/pending-reconciliation-scheduler.ts";
import { LeaseClosedError } from "../../src/storage/errors.ts";

function stopRuntime(
	stop: "abort" | "dispose",
	value: PendingReconciliationScheduler,
	controller: Readonly<Pick<AbortController, "abort">>,
): void {
	if (stop === "abort") {
		controller.abort();
	} else {
		value.dispose();
	}
}

function diagnosticResult(kind: "throw" | "reject" | "pending", pending: Promise<void>): void | Promise<void> {
	if (kind === "throw") {
		throw new Error("Diagnostic failed");
	}
	if (kind === "reject") {
		return Promise.reject(new Error("Diagnostic failed"));
	}
	return pending;
}

describe(PendingReconciliationScheduler, () => {
	const schedulers: PendingReconciliationScheduler[] = [];

	function scheduler(pass: () => Promise<boolean>, onError?: (error: Readonly<Error>) => void | Promise<void>) {
		const controller = new AbortController();
		const value = new PendingReconciliationScheduler({
			signal: controller.signal,
			pass,
			...(onError === undefined ? {} : { onError }),
		});
		schedulers.push(value);
		return { value, controller };
	}

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(async () => {
		const active = schedulers.splice(0);
		for (const value of active) {
			value.dispose();
		}
		await Promise.all(active.map((value) => value.drain()));
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("stays dormant until requested, coalesces triggers and stops when the pass has no eligible work", async () => {
		const pass = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
		const { value } = scheduler(pass);
		expect(vi.getTimerCount()).toBe(0);
		value.request();
		value.request();
		value.request();
		expect({ calls: pass.mock.calls, timers: vi.getTimerCount() }).toStrictEqual({ calls: [], timers: 1 });
		await vi.advanceTimersByTimeAsync(0);
		expect(pass).toHaveBeenCalledExactlyOnceWith();
		expect(vi.getTimerCount()).toBe(0);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		expect({ calls: pass.mock.calls, timers: vi.getTimerCount() }).toStrictEqual({ calls: [[], []], timers: 0 });
	});

	it("retries eligible work with exponential delay capped at one second", async () => {
		const delays = [25, 50, 100, 200, 400, 800, 1000, 1000];
		let calls = 0;
		const { value } = scheduler(() => {
			calls += 1;
			return Promise.resolve(calls <= delays.length);
		});
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		expect(calls).toBe(1);
		await pMap(
			delays,
			async (delay, index) => {
				await vi.advanceTimersByTimeAsync(delay - 1);
				expect(calls).toBe(index + 1);
				await vi.advanceTimersByTimeAsync(1);
				expect(calls).toBe(index + 2);
			},
			{ concurrency: 1 },
		);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("expedites new work and resets its retry delay", async () => {
		const pass = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
		const { value } = scheduler(pass);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(25);
		await vi.advanceTimersByTimeAsync(50);
		expect(pass).toHaveBeenCalledTimes(3);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		expect(pass).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(24);
		expect(pass).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(1);
		expect(pass).toHaveBeenCalledTimes(5);
		expect(vi.getTimerCount()).toBe(1);
	});

	it("starts a completed batch's next retry sequence at the initial delay", async () => {
		const pass = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
		const { value } = scheduler(pass);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(25);
		pass.mockResolvedValueOnce(false);
		await vi.advanceTimersByTimeAsync(50);
		expect(vi.getTimerCount()).toBe(0);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(24);
		expect(pass).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(1);
		expect(pass).toHaveBeenCalledTimes(5);
	});

	it("lets the driver recheck eligibility on every pass without caching authority", async () => {
		let eligible = true;
		const pass = vi.fn<() => Promise<boolean>>(() => Promise.resolve(eligible));
		const { value } = scheduler(pass);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		eligible = false;
		await vi.advanceTimersByTimeAsync(25);
		expect(pass).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("never overlaps passes and preserves coalesced requests made during an active pass", async () => {
		const barrier = Promise.withResolvers<boolean>();
		const pass = vi.fn<() => Promise<boolean>>().mockResolvedValue(false).mockReturnValueOnce(barrier.promise);
		const { value } = scheduler(pass);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		value.request();
		value.request();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(pass).toHaveBeenCalledExactlyOnceWith();
		expect(vi.getTimerCount()).toBe(0);
		const drained = value.drain();
		barrier.resolve(false);
		await drained;
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(0);
		expect(pass).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("coalesces a request made synchronously inside the pass", async () => {
		const pass = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValue(false)
			.mockImplementationOnce(() => {
				value.request();
				value.request();
				return Promise.resolve(false);
			});
		const { value } = scheduler(pass);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(pass).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["abort", "dispose"] as const)("clears waiting timers and listeners on %s", async (stop) => {
		const pass = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
		const { value, controller } = scheduler(pass);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(1);
		stopRuntime(stop, value, controller);
		value.dispose();
		value.dispose();
		value.request();
		await value.drain();
		expect(getEventListeners(controller.signal, "abort")).toStrictEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(pass).toHaveBeenCalledExactlyOnceWith();
	});

	it("does not start work or register a listener on an already aborted runtime", async () => {
		const controller = new AbortController();
		controller.abort();
		const pass = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
		const value = new PendingReconciliationScheduler({ signal: controller.signal, pass });
		schedulers.push(value);
		value.request();
		await value.drain();
		expect(getEventListeners(controller.signal, "abort")).toStrictEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		expect(pass).not.toHaveBeenCalled();
	});

	it.each(["abort", "dispose"] as const)("does not enter a deferred pass after %s", async (stop) => {
		const pass = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
		const { value, controller } = scheduler(pass);
		value.request();
		vi.advanceTimersByTime(0);
		stopRuntime(stop, value, controller);
		await value.drain();
		expect(pass).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["abort", "dispose"] as const)("drains an active pass after %s without rearming", async (stop) => {
		const barrier = Promise.withResolvers<boolean>();
		const pass = vi.fn<() => Promise<boolean>>(() => barrier.promise);
		const { value, controller } = scheduler(pass);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		value.request();
		stopRuntime(stop, value, controller);
		let released = false;
		async function releaseLease(): Promise<void> {
			await value.drain();
			released = true;
		}
		const drained = releaseLease();
		await Promise.resolve();
		expect(released).toBe(false);
		barrier.resolve(true);
		await drained;
		value.request();
		expect(released).toBe(true);
		expect(getEventListeners(controller.signal, "abort")).toStrictEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		expect(pass).toHaveBeenCalledExactlyOnceWith();
	});

	it("reports the original typed failure and retries without an unhandled rejection", async () => {
		const failure = new LeaseClosedError();
		const pass = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(failure).mockResolvedValue(false);
		const onError = vi.fn<(error: Readonly<Error>) => void>();
		const { value } = scheduler(pass, onError);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(25);
		expect(pass).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("settles a failure after disposal without scheduling even when its diagnostic requests a retry", async () => {
		const barrier = Promise.withResolvers<boolean>();
		const failure = new LeaseClosedError();
		const pass = vi.fn<() => Promise<boolean>>(() => barrier.promise);
		const onError = vi.fn<() => void>(() => {
			value.request();
		});
		const { value } = scheduler(pass, onError);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		value.dispose();
		const drained = value.drain();
		barrier.reject(failure);
		await drained;
		expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
		expect(pass).toHaveBeenCalledExactlyOnceWith();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("preserves an explicit retry requested before a failed pass settles", async () => {
		const barrier = Promise.withResolvers<boolean>();
		const pass = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(barrier.promise).mockResolvedValue(false);
		const { value } = scheduler(pass);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		value.request();
		const drained = value.drain();
		barrier.reject(new LeaseClosedError());
		await drained;
		await vi.advanceTimersByTimeAsync(0);
		expect(pass).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("accepts an explicit retry from a diagnostic callback", async () => {
		const failure = new LeaseClosedError();
		const pass = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(failure).mockResolvedValue(false);
		const { value } = scheduler(pass, () => {
			value.request();
		});
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(pass).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["throw", "reject", "pending"] as const)("isolates a diagnostic that will %s", async (kind) => {
		const failure = new LeaseClosedError();
		const diagnostic = Promise.withResolvers<void>();
		const pass = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(failure).mockResolvedValue(false);
		const onError = vi.fn<() => void | Promise<void>>(() => diagnosticResult(kind, diagnostic.promise));
		const { value } = scheduler(pass, onError);
		value.request();
		await vi.advanceTimersByTimeAsync(0);
		await value.drain();
		expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
		await vi.advanceTimersByTimeAsync(25);
		expect(pass).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
		diagnostic.resolve();
	});

	it("uses an actual unreferenced Node timeout and clears it on disposal", () => {
		vi.useRealTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
		const pass = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
		const { value } = scheduler(pass);
		value.request();
		const [result] = setTimeoutSpy.mock.results;
		assert.ok(result?.type === "return", "Expected a Node timeout");
		const timeout = result.value;
		expect(timeout.hasRef()).toBe(false);
		value.dispose();
		expect(clearTimeoutSpy).toHaveBeenCalledExactlyOnceWith(timeout);
		expect(pass).not.toHaveBeenCalled();
	});
});
