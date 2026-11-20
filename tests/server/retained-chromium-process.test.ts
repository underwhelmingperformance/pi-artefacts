import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LockedPreviewError } from "../../src/server/locked-inert-preview.ts";
import { createRetainedChromiumProcess } from "../../src/server/retained-chromium-process.ts";
import type { ChromiumAcquisition, ChromiumExit } from "../../src/server/retained-chromium-process.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { NativeSyscallError } from "../../src/storage/native-integer.ts";

const terminal: ChromiumExit = { code: 37, signal: undefined };

function fixture(schedule?: (check: () => void, delayMilliseconds: number) => void) {
	const acquired = Promise.withResolvers<ChromiumAcquisition>();
	const streamsClosed = Promise.withResolvers<void>();
	const scheduled: (() => void)[] = [];
	const input = new PassThrough();
	const output = new PassThrough();
	const observeExit = vi.fn<(pid: number) => ChromiumExit | undefined>();
	observeExit.mockReturnValue(terminal);
	const signalGroup = vi.fn<(pid: number) => void>();
	const hasLiveMembers = vi.fn<(pid: number) => Promise<boolean>>(() => Promise.resolve(false));
	const reap = vi.fn<(pid: number, exit: ChromiumExit) => void>();
	const drainNativeResources = vi.fn<() => void>();
	const scheduleObservation = vi.fn<(check: () => void, delayMilliseconds: number) => void>(
		(check, delayMilliseconds) => {
			scheduled.push(check);
			schedule?.(check, delayMilliseconds);
		},
	);
	const process = createRetainedChromiumProcess({
		input,
		output,
		acquired: acquired.promise,
		streamsClosed: streamsClosed.promise,
		observeExit,
		signalGroup,
		hasLiveMembers,
		reap,
		drainNativeResources,
		scheduleObservation,
	});
	return {
		acquired,
		streamsClosed,
		scheduled,
		scheduleObservation,
		input,
		output,
		observeExit,
		signalGroup,
		hasLiveMembers,
		reap,
		drainNativeResources,
		process,
		fail: {
			signal: (error: Readonly<Error>) => {
				signalGroup.mockImplementation(() => {
					throw errorCause(error);
				});
			},
			observation: (error: Readonly<Error>) => {
				hasLiveMembers.mockRejectedValue(error);
			},
			native: (error: Readonly<Error>) => {
				drainNativeResources.mockImplementation(() => {
					throw errorCause(error);
				});
			},
			reap: (error: Readonly<Error>) => {
				reap.mockImplementation(() => {
					throw errorCause(error);
				});
			},
		},
	};
}

async function flush(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
}

describe("retained Chromium process ownership", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("bounds observation while open and preserves the unreaped leader through ordered drainage", async () => {
		const state = fixture((check, delayMilliseconds) => {
			setTimeout(check, delayMilliseconds);
		});
		state.observeExit.mockReset();
		state.acquired.resolve({ kind: "spawned", pid: 1234 });
		await flush();
		expect({
			observations: state.observeExit.mock.calls,
			schedules: state.scheduleObservation.mock.calls,
		}).toStrictEqual({
			observations: [[1234]],
			schedules: [[expect.any(Function), 100]],
		});
		await vi.advanceTimersByTimeAsync(99);
		expect(state.observeExit.mock.calls).toStrictEqual([[1234]]);
		await vi.advanceTimersByTimeAsync(1);
		expect(state.observeExit.mock.calls).toStrictEqual([[1234], [1234]]);
		await vi.advanceTimersByTimeAsync(99);
		expect({
			observations: state.observeExit.mock.calls,
			signals: state.signalGroup.mock.calls,
			reaps: state.reap.mock.calls,
		}).toStrictEqual({
			observations: [[1234], [1234]],
			signals: [],
			reaps: [],
		});
		state.observeExit.mockReturnValue(terminal);
		await vi.advanceTimersByTimeAsync(1);
		const exit = await state.process.exited;
		const closing = state.process.terminateAndDrain();
		await flush();
		const beforeStreams = {
			native: [...state.drainNativeResources.mock.calls],
			reaps: [...state.reap.mock.calls],
		};
		state.streamsClosed.resolve();
		await closing;
		await vi.advanceTimersByTimeAsync(1000);
		expect({
			exit,
			beforeStreams,
			observations: state.observeExit.mock.calls,
			signals: state.signalGroup.mock.calls,
			scans: state.hasLiveMembers.mock.calls,
			native: state.drainNativeResources.mock.calls,
			reaps: state.reap.mock.calls,
			nativeBeforeReap:
				Number(state.drainNativeResources.mock.invocationCallOrder[0]) < Number(state.reap.mock.invocationCallOrder[0]),
		}).toStrictEqual({
			exit: terminal,
			beforeStreams: { native: [], reaps: [] },
			observations: [[1234], [1234], [1234], [1234]],
			signals: [[1234]],
			scans: [[1234]],
			native: [[]],
			reaps: [[1234, terminal]],
			nativeBeforeReap: true,
		});
	});

	it("waits for actual acquisition after cancellation, then signals only its exact unreaped group", async () => {
		const state = fixture();
		const closing = state.process.terminateAndDrain();
		expect(state.process.terminateAndDrain()).toBe(closing);
		state.acquired.resolve({ kind: "spawned", pid: 1234 });
		await expect(state.process.exited).resolves.toStrictEqual(terminal);
		await flush();
		expect({ signals: state.signalGroup.mock.calls, reaps: state.reap.mock.calls }).toStrictEqual({
			signals: [[1234]],
			reaps: [],
		});
		state.streamsClosed.resolve();
		await closing;
		expect({ reaps: state.reap.mock.calls, scheduled: state.scheduled.length }).toStrictEqual({
			reaps: [[1234, terminal]],
			scheduled: 0,
		});
		await state.process.terminateAndDrain();
		expect(state.signalGroup.mock.calls).toStrictEqual([[1234]]);
	});

	it("retains an already-exited leader while a descendant is still live and reaps after streams/native resources", async () => {
		const state = fixture((check, delayMilliseconds) => {
			setTimeout(check, delayMilliseconds);
		});
		const queried = Promise.withResolvers<void>();
		state.hasLiveMembers.mockImplementationOnce(() => {
			queried.resolve();
			return Promise.resolve(true);
		});
		state.acquired.resolve({ kind: "spawned", pid: 1234 });
		await state.process.exited;
		const closing = state.process.terminateAndDrain();
		await queried.promise;
		await flush();
		expect(state.reap.mock.calls).toStrictEqual([]);
		state.streamsClosed.resolve();
		expect(state.scheduleObservation.mock.calls).toStrictEqual([[expect.any(Function), 100]]);
		await vi.advanceTimersByTimeAsync(99);
		expect({ scans: state.hasLiveMembers.mock.calls, reaps: state.reap.mock.calls }).toStrictEqual({
			scans: [[1234]],
			reaps: [],
		});
		await vi.advanceTimersByTimeAsync(1);
		await closing;
		expect({
			signals: state.signalGroup.mock.calls,
			scans: state.hasLiveMembers.mock.calls,
			native: state.drainNativeResources.mock.calls,
			reaps: state.reap.mock.calls,
		}).toStrictEqual({
			signals: [[1234]],
			scans: [[1234], [1234]],
			native: [[]],
			reaps: [[1234, terminal]],
		});
		expect(state.reap.mock.invocationCallOrder).toStrictEqual([expect.any(Number)]);
	});

	it("waits for terminal exit as well as terminal-only group observation", async () => {
		const state = fixture();
		state.observeExit.mockReset();
		state.acquired.resolve({ kind: "spawned", pid: 1234 });
		await flush();
		const closing = state.process.terminateAndDrain();
		await flush();
		expect({ signals: state.signalGroup.mock.calls, scans: state.hasLiveMembers.mock.calls }).toStrictEqual({
			signals: [[1234]],
			scans: [],
		});
		state.observeExit.mockReturnValue(terminal);
		state.scheduled.shift()?.();
		state.streamsClosed.resolve();
		await closing;
		expect(state.reap.mock.calls).toStrictEqual([[1234, terminal]]);
	});

	it("exposes a post-spawn resource failure without shortcutting leader, group, stream or native barriers", async () => {
		const state = fixture();
		const failure = new Error("Controlled post-spawn resource failure");
		const group = Promise.withResolvers<boolean>();
		state.observeExit.mockReset();
		state.hasLiveMembers.mockReturnValue(group.promise);
		state.acquired.resolve({ kind: "spawned", pid: 1234, resourceFailure: failure });
		const [external] = await Promise.allSettled([state.process.exited]);
		const closing = state.process.terminateAndDrain();
		let settled = false;
		void (async () => {
			await Promise.allSettled([closing]);
			settled = true;
		})();
		await flush();
		expect({
			external,
			signals: state.signalGroup.mock.calls,
			groups: state.hasLiveMembers.mock.calls,
			destroyed: [state.input.destroyed, state.output.destroyed],
			native: state.drainNativeResources.mock.calls,
			reaps: state.reap.mock.calls,
			settled,
		}).toStrictEqual({
			external: { status: "rejected", reason: failure },
			signals: [[1234]],
			groups: [],
			destroyed: [false, false],
			native: [],
			reaps: [],
			settled: false,
		});
		state.observeExit.mockReturnValue(terminal);
		state.scheduled.shift()?.();
		await flush();
		expect({
			groups: state.hasLiveMembers.mock.calls,
			destroyed: [state.input.destroyed, state.output.destroyed],
			native: state.drainNativeResources.mock.calls,
			reaps: state.reap.mock.calls,
			settled,
		}).toStrictEqual({
			groups: [[1234]],
			destroyed: [false, false],
			native: [],
			reaps: [],
			settled: false,
		});
		group.resolve(false);
		await flush();
		expect({
			destroyed: [state.input.destroyed, state.output.destroyed],
			native: state.drainNativeResources.mock.calls,
			reaps: state.reap.mock.calls,
			settled,
		}).toStrictEqual({
			destroyed: [true, true],
			native: [],
			reaps: [],
			settled: false,
		});
		state.streamsClosed.resolve();
		await expect(closing).rejects.toBe(failure);
		expect({
			sameClose: state.process.terminateAndDrain() === closing,
			native: state.drainNativeResources.mock.calls,
			reaps: state.reap.mock.calls,
			signals: state.signalGroup.mock.calls,
		}).toStrictEqual({ sameClose: true, native: [[]], reaps: [], signals: [[1234]] });
	});

	it.each([3, 1])("still proves drainage after zombie-only signal errno %s", async (number) => {
		const state = fixture();
		state.signalGroup.mockImplementation(() => {
			throw new NativeSyscallError("kill", number);
		});
		state.acquired.resolve({ kind: "spawned", pid: 1234 });
		state.streamsClosed.resolve();
		await state.process.terminateAndDrain();
		expect({ scans: state.hasLiveMembers.mock.calls, reaps: state.reap.mock.calls }).toStrictEqual({
			scans: [[1234]],
			reaps: [[1234, terminal]],
		});
	});

	it("does not signal or reap after loss of exclusive wait ownership", async () => {
		const state = fixture();
		const cause = new NativeSyscallError("waitid", 10);
		state.observeExit.mockImplementation(() => {
			throw cause;
		});
		state.acquired.resolve({ kind: "spawned", pid: 1234 });
		await expect(state.process.exited).rejects.toStrictEqual(
			new LockedPreviewError("Could not retain Chromium leader ownership.", { cause }),
		);
		await expect(state.process.terminateAndDrain()).rejects.toStrictEqual(
			new LockedPreviewError("Could not retain Chromium leader ownership.", { cause }),
		);
		expect({
			signals: state.signalGroup.mock.calls,
			reaps: state.reap.mock.calls,
			inputDestroyed: state.input.destroyed,
			outputDestroyed: state.output.destroyed,
		}).toStrictEqual({
			signals: [],
			reaps: [],
			inputDestroyed: false,
			outputDestroyed: false,
		});
	});

	it.each([
		{
			source: "signal" as const,
			expected: (cause: Readonly<Error>) =>
				new LockedPreviewError("Could not terminate retained Chromium group.", { cause }),
			reaps: [],
		},
		{
			source: "observation" as const,
			expected: (cause: Readonly<Error>) =>
				new LockedPreviewError("Could not observe Chromium group drainage.", { cause }),
			reaps: [],
		},
		{ source: "native" as const, expected: (error: Readonly<Error>) => error, reaps: [] },
		{ source: "reap" as const, expected: (error: Readonly<Error>) => error, reaps: [[1234, terminal]] },
	])("retains uncertain $source failure without retrying signals or waits", async ({ source, expected, reaps }) => {
		const state = fixture();
		const cause = new Error(`Controlled ${source} failure`);
		state.fail[source](cause);
		state.acquired.resolve({ kind: "spawned", pid: 1234 });
		state.streamsClosed.resolve();
		const closing = state.process.terminateAndDrain();
		await expect(closing).rejects.toStrictEqual(expected(cause));
		expect(state.process.terminateAndDrain()).toBe(closing);
		expect({ signals: state.signalGroup.mock.calls, reaps: state.reap.mock.calls }).toStrictEqual({
			signals: [[1234]],
			reaps,
		});
	});

	it("retains uncertain acquisition without closing descriptors or signalling an unproven identity", async () => {
		const state = fixture();
		const failure = new Error("Controlled uncertain native completion");
		state.acquired.resolve({ kind: "uncertain", failure });
		await expect(state.process.exited).rejects.toBe(failure);
		await expect(state.process.terminateAndDrain()).rejects.toBe(failure);
		expect({
			signals: state.signalGroup.mock.calls,
			waits: state.observeExit.mock.calls,
			reaps: state.reap.mock.calls,
			input: state.input.destroyed,
			output: state.output.destroyed,
		}).toStrictEqual({ signals: [], waits: [], reaps: [], input: false, output: false });
	});

	it("refuses to signal after an already-observed leader unexpectedly loses wait ownership", async () => {
		const state = fixture();
		state.acquired.resolve({ kind: "spawned", pid: 1234 });
		await state.process.exited;
		const cause = new NativeSyscallError("waitid", 10);
		state.observeExit.mockImplementation(() => {
			throw cause;
		});
		await expect(state.process.terminateAndDrain()).rejects.toStrictEqual(
			new LockedPreviewError("Could not terminate retained Chromium group.", { cause }),
		);
		expect({ signals: state.signalGroup.mock.calls, reaps: state.reap.mock.calls }).toStrictEqual({
			signals: [],
			reaps: [],
		});
	});

	it.each([0, 1, -1, 1.5, 0x80_00_00_00])("refuses malformed native leader ID %s without signalling", async (pid) => {
		const state = fixture();
		state.acquired.resolve({ kind: "spawned", pid });
		const error = new LockedPreviewError("Invalid native Chromium leader identity.");
		await expect(state.process.exited).rejects.toStrictEqual(error);
		await expect(state.process.terminateAndDrain()).rejects.toStrictEqual(error);
		expect({
			signals: state.signalGroup.mock.calls,
			waits: state.observeExit.mock.calls,
			reaps: state.reap.mock.calls,
		}).toStrictEqual({ signals: [], waits: [], reaps: [] });
	});

	it("drains a failed spawn without ever signalling or waiting for a nonexistent child", async () => {
		const state = fixture();
		const failure = new NativeSyscallError("posix_spawn", 2);
		const closing = state.process.terminateAndDrain();
		state.acquired.resolve({ kind: "failed", failure });
		await expect(state.process.exited).rejects.toBe(failure);
		state.streamsClosed.resolve();
		await closing;
		expect({
			signals: state.signalGroup.mock.calls,
			observations: state.observeExit.mock.calls,
			reaps: state.reap.mock.calls,
		}).toStrictEqual({ signals: [], observations: [], reaps: [] });
	});
});
