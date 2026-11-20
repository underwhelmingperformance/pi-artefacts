import { Socket } from "node:net";

import type { ReadonlyDeep } from "type-fest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { acquireDarwinChromium, ChromiumPreparationError } from "../../src/server/darwin-owned-chromium.ts";
import type { DarwinChromiumAcquisitionOperations } from "../../src/server/darwin-owned-chromium.ts";
import { ChromiumUnavailableError, LockedPreviewError } from "../../src/server/locked-inert-preview.ts";
import { createRetainedChromiumProcess } from "../../src/server/retained-chromium-process.ts";
import type { ChromiumExit } from "../../src/server/retained-chromium-process.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { NativeSyscallError } from "../../src/storage/native-integer.ts";

class ControlledSocket extends Socket {
	override destroy = vi.fn<() => this>(() => this);

	finishClose(): void {
		this.emit("close");
	}
}

function fixture(fault?: {
	readonly operation: keyof DarwinChromiumAcquisitionOperations;
	readonly nth: number;
	readonly failure: Readonly<Error>;
}) {
	let calls = 0;
	function check(operation: keyof DarwinChromiumAcquisitionOperations): void {
		if (fault?.operation === operation && ++calls === fault.nth) {
			throw errorCause(fault.failure);
		}
	}
	let nextRaw = 20;
	let nextDuplicate = 5;
	const input = new ControlledSocket();
	const output = new ControlledSocket();
	const operations = {
		allocate: vi.fn<(size: number) => Buffer>((size) => {
			check("allocate");
			return Buffer.alloc(size);
		}),
		pipe: vi.fn<DarwinChromiumAcquisitionOperations["pipe"]>((bytes) => {
			check("pipe");
			bytes.writeInt32LE(nextRaw++, 0);
			bytes.writeInt32LE(nextRaw++, 4);
		}),
		duplicate: vi.fn<DarwinChromiumAcquisitionOperations["duplicate"]>(() => {
			check("duplicate");
			return nextDuplicate++;
		}),
		close: vi.fn<DarwinChromiumAcquisitionOperations["close"]>(),
		suppressSigpipe: vi.fn<DarwinChromiumAcquisitionOperations["suppressSigpipe"]>(() => {
			check("suppressSigpipe");
		}),
		initAttributes: vi.fn<DarwinChromiumAcquisitionOperations["initAttributes"]>(() => {
			check("initAttributes");
		}),
		setAttributes: vi.fn<DarwinChromiumAcquisitionOperations["setAttributes"]>(() => {
			check("setAttributes");
		}),
		destroyAttributes: vi.fn<DarwinChromiumAcquisitionOperations["destroyAttributes"]>(),
		initActions: vi.fn<DarwinChromiumAcquisitionOperations["initActions"]>(() => {
			check("initActions");
		}),
		openNull: vi.fn<DarwinChromiumAcquisitionOperations["openNull"]>(() => {
			check("openNull");
		}),
		duplicateAction: vi.fn<DarwinChromiumAcquisitionOperations["duplicateAction"]>(() => {
			check("duplicateAction");
		}),
		destroyActions: vi.fn<DarwinChromiumAcquisitionOperations["destroyActions"]>(),
		openStream: vi.fn<DarwinChromiumAcquisitionOperations["openStream"]>((_fd, readable) =>
			readable ? output : input,
		),
		spawn: vi.fn<DarwinChromiumAcquisitionOperations["spawn"]>(),
		requireRetainedChildren: vi.fn<DarwinChromiumAcquisitionOperations["requireRetainedChildren"]>(),
	};
	function pendingSpawn() {
		const [call] = operations.spawn.mock.calls;
		if (call === undefined) {
			throw new Error("Expected pending native spawn");
		}
		return call;
	}
	function complete(error?: unknown, value: unknown = 0, pid = 1234): void {
		const [request, finish] = pendingSpawn();
		request.pidBytes.writeInt32LE(pid, 0);
		finish(error, value);
	}
	function acquire() {
		return acquireDarwinChromium("/controlled", ["argument"], ["A=value"], operations);
	}
	function failCleanup(operation: CleanupOperation, failure: Readonly<Error>): void {
		if (operation === "close") {
			operations.close.mockImplementation((fd) => {
				if (fd === 5) {
					throw errorCause(failure);
				}
			});
			return;
		}
		operations[operation].mockImplementation(() => {
			throw errorCause(failure);
		});
	}
	function uncertainAcquisition(source: UncertainCompletion) {
		let cause: Error = new Error("Controlled uncertain spawn completion");
		if (source === "throw") {
			const failure = cause;
			operations.spawn.mockImplementationOnce(() => {
				throw failure;
			});
		}
		const resources = acquire();
		switch (source) {
			case "callback": {
				complete(cause);
				break;
			}
			case "invalid-result": {
				complete(undefined, "invalid");
				cause = new TypeError("posix_spawn returned an invalid native result");
				break;
			}
			case "invalid-pid": {
				complete(undefined, 0, 1);
				cause = new TypeError("Native spawn returned an invalid child identity");
				break;
			}
			case "throw": {
				break;
			}
		}
		return { resources, failure: new ChromiumUnavailableError({ cause }) };
	}
	return { operations, input, output, acquire, complete, failCleanup, uncertainAcquisition, pendingSpawn };
}

function preparation(acquire: () => unknown): ChromiumPreparationError {
	try {
		acquire();
	} catch (error) {
		if (error instanceof ChromiumPreparationError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected preparation failure");
}

function retain(resources: ReadonlyDeep<ReturnType<typeof acquireDarwinChromium>>) {
	const observeExit = vi.fn<() => ChromiumExit>(() => ({ code: 37, signal: undefined }));
	const signalGroup = vi.fn<(pid: number) => void>();
	const reap = vi.fn<(pid: number, exit: Readonly<ChromiumExit>) => void>();
	const owned = createRetainedChromiumProcess({
		...resources,
		observeExit,
		signalGroup,
		reap,
		hasLiveMembers: () => Promise.resolve(false),
		scheduleObservation: () => {
			throw new Error("Unexpected non-terminal observation");
		},
	});
	return { owned, observeExit, signalGroup, reap };
}

type CleanupOperation = "destroyActions" | "destroyAttributes" | "close";
type UncertainCompletion = "throw" | "callback" | "invalid-result" | "invalid-pid";

const rawCloses = [20, 21, 22, 23];
const allCloses = [...rawCloses, 5, 6, 7, 8];

const preparationCases = [
	...([1, 2, 3, 4, 5] as const).map((nth) => ({
		operation: "allocate" as const,
		nth,
		closes: nth === 5 ? [20, 21, 5, 6] : [],
		attributes: 0,
		actions: 0,
	})),
	...([1, 2] as const).map((nth) => ({
		operation: "pipe" as const,
		nth,
		closes: nth === 2 ? [20, 21, 5, 6] : [],
		attributes: 0,
		actions: 0,
	})),
	...[
		[20, 21],
		[20, 21, 5],
		[20, 21, 5, 6, 22, 23],
		[20, 21, 22, 5, 6, 23, 7],
	].map((closes, index) => ({ operation: "duplicate" as const, nth: index + 1, closes, attributes: 0, actions: 0 })),
	{ operation: "initAttributes" as const, nth: 1, closes: allCloses, attributes: 0, actions: 0 },
	{ operation: "initActions" as const, nth: 1, closes: allCloses, attributes: 1, actions: 0 },
	...(
		[
			{ operation: "setAttributes", calls: 1 },
			{ operation: "openNull", calls: 3 },
			{ operation: "duplicateAction", calls: 2 },
		] as const
	).flatMap(({ operation, calls }) =>
		Array.from({ length: calls }, (_, index) => ({
			operation,
			nth: index + 1,
			closes: allCloses,
			attributes: 1,
			actions: 1,
		})),
	),
	{ operation: "suppressSigpipe" as const, nth: 1, closes: allCloses, attributes: 0, actions: 0 },
];

describe("darwin Chromium native acquisition faults", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each(preparationCases)(
		"drains allocation/action failure at $operation call $nth exactly once",
		async ({ operation, nth, closes, attributes, actions }) => {
			const failure = new Error(`Controlled ${operation} failure`);
			const state = fixture({ operation, nth, failure });
			const error = preparation(state.acquire);
			expect(error.cause).toBe(failure);
			const draining = error.drain();
			expect(error.drain()).toBe(draining);
			await draining;
			expect({
				closes: state.operations.close.mock.calls,
				attributes: state.operations.destroyAttributes.mock.calls.length,
				actions: state.operations.destroyActions.mock.calls.length,
				streams: state.operations.openStream.mock.calls,
				spawns: state.operations.spawn.mock.calls,
			}).toStrictEqual({ closes: closes.map((fd) => [fd]), attributes, actions, streams: [], spawns: [] });
		},
	);

	it("never raw-closes a possibly consumed socket descriptor after partial transfer", async () => {
		const state = fixture();
		const failure = new Error("Controlled second socket transfer failure");
		state.operations.openStream.mockReturnValueOnce(state.input).mockImplementationOnce(() => {
			throw failure;
		});
		const error = preparation(state.acquire);
		expect(error.cause).toBe(failure);
		const draining = error.drain();
		let settled = false;
		void (async () => {
			await Promise.allSettled([draining]);
			settled = true;
		})();
		await vi.advanceTimersByTimeAsync(0);
		expect({
			transfers: state.operations.openStream.mock.calls,
			closes: state.operations.close.mock.calls,
			destroys: [state.input.destroy.mock.calls, state.output.destroy.mock.calls],
			settled,
		}).toStrictEqual({
			transfers: [
				[6, false],
				[7, true],
			],
			closes: [...rawCloses, 5, 8].map((fd) => [fd]),
			destroys: [[[]], []],
			settled: false,
		});
		// FD 7 might now belong to another owner. Neither drain nor a repeated call may close that number.
		state.input.finishClose();
		await expect(draining).rejects.toBeInstanceOf(LockedPreviewError);
		expect({
			sameDrain: error.drain() === draining,
			closes: state.operations.close.mock.calls,
			destroys: state.input.destroy.mock.calls,
		}).toStrictEqual({
			sameDrain: true,
			closes: [...rawCloses, 5, 8].map((fd) => [fd]),
			destroys: [[]],
		});
	});

	it("retains a synchronous preparation stream destroy failure without retrying it", async () => {
		const state = fixture();
		const failure = new Error("Controlled socket transfer failure");
		const destroyFailure = new Error("Controlled owned socket destroy failure");
		state.operations.openStream.mockReturnValueOnce(state.input).mockImplementationOnce(() => {
			throw failure;
		});
		state.input.destroy.mockImplementation(() => {
			throw destroyFailure;
		});
		const error = preparation(state.acquire);
		const draining = error.drain();
		await expect(draining).rejects.toStrictEqual(
			new AggregateError([destroyFailure], "Chromium preparation stream closure failed", { cause: failure }),
		);
		expect(error.drain()).toBe(draining);
		expect({ destroys: state.input.destroy.mock.calls, closes: state.operations.close.mock.calls }).toStrictEqual({
			destroys: [[]],
			closes: [...rawCloses, 5, 8].map((fd) => [fd]),
		});
	});

	it("keeps a failed raw close uncertain and never retries the consumed number", async () => {
		const state = fixture();
		const failure = new NativeSyscallError("close", 4);
		state.operations.close.mockImplementationOnce(() => {
			throw failure;
		});
		const error = preparation(state.acquire);
		expect(error.cause).toBe(failure);
		await expect(error.drain()).rejects.toBeInstanceOf(LockedPreviewError);
		await expect(error.drain()).rejects.toBeInstanceOf(LockedPreviewError);
		expect(state.operations.close.mock.calls).toStrictEqual([[20], [21], [5]]);
		expect(state.operations.spawn.mock.calls).toStrictEqual([]);
	});

	it.each(["destroyActions", "destroyAttributes", "close"] as const)(
		"retains a preparation cleanup %s failure without retrying it",
		async (operation) => {
			const state = fixture();
			const failure = new Error("Controlled action failure");
			const cleanupFailure = new NativeSyscallError(operation, 4);
			state.operations.duplicateAction.mockImplementationOnce(() => {
				throw failure;
			});
			state.failCleanup(operation, cleanupFailure);
			const error = preparation(state.acquire);
			expect(error.cause).toBe(failure);
			const draining = error.drain();
			await expect(draining).rejects.toStrictEqual(
				new AggregateError([cleanupFailure], "Native Chromium resource drainage failed"),
			);
			expect(error.drain()).toBe(draining);
			expect({
				closes: state.operations.close.mock.calls,
				attributes: state.operations.destroyAttributes.mock.calls.length,
				actions: state.operations.destroyActions.mock.calls.length,
			}).toStrictEqual({
				closes: allCloses.map((fd) => [fd]),
				attributes: 1,
				actions: 1,
			});
		},
	);

	it.each(["throw", "callback", "invalid-result", "invalid-pid"] as const)(
		"retains uncertain %s completion and ignores any later success",
		async (source) => {
			const state = fixture();
			const { resources, failure } = state.uncertainAcquisition(source);
			const owner = retain(resources);
			await expect(resources.acquired).resolves.toStrictEqual({ kind: "uncertain", failure });
			await expect(owner.owned.exited).rejects.toStrictEqual(failure);
			const closing = owner.owned.terminateAndDrain();
			await expect(closing).rejects.toStrictEqual(failure);
			state.complete();
			expect(() => {
				resources.drainNativeResources();
			}).toThrow(new LockedPreviewError("Native Chromium resources are still owned."));
			expect({
				sameClose: owner.owned.terminateAndDrain() === closing,
				closes: state.operations.close.mock.calls,
				attributes: state.operations.destroyAttributes.mock.calls,
				actions: state.operations.destroyActions.mock.calls,
				destroys: [state.input.destroy.mock.calls, state.output.destroy.mock.calls],
				waits: owner.observeExit.mock.calls,
				signals: owner.signalGroup.mock.calls,
				reaps: owner.reap.mock.calls,
			}).toStrictEqual({
				sameClose: true,
				closes: rawCloses.map((fd) => [fd]),
				attributes: [],
				actions: [],
				destroys: [[], []],
				waits: [],
				signals: [],
				reaps: [],
			});
		},
	);

	it("retains the asynchronous request and source descriptors until actual completion", async () => {
		const state = fixture();
		const resources = state.acquire();
		const [request] = state.pendingSpawn();
		expect({
			pidBytes: request.pidBytes.toString("hex"),
			attributes: request.attr.cell.toString("hex"),
			actions: request.actions.cell.toString("hex"),
			argv: request.argv,
			envp: request.envp,
			closes: state.operations.close.mock.calls,
		}).toStrictEqual({
			pidBytes: "00000000",
			attributes: "0000000000000000",
			actions: "0000000000000000",
			argv: ["/controlled", "argument", undefined],
			envp: ["A=value", undefined],
			closes: rawCloses.map((fd) => [fd]),
		});
		state.complete();
		await expect(resources.acquired).resolves.toStrictEqual({ kind: "spawned", pid: 1234, resourceFailure: undefined });
		expect(state.operations.close.mock.calls).toStrictEqual([...rawCloses, 5, 8].map((fd) => [fd]));
		const owner = retain(resources);
		const closing = owner.owned.terminateAndDrain();
		await vi.advanceTimersByTimeAsync(0);
		state.input.finishClose();
		state.output.finishClose();
		await closing;
		expect(owner.reap.mock.calls).toStrictEqual([[1234, { code: 37, signal: undefined }]]);
	});

	it("has only the retained owner close transferred streams after definite spawn failure", async () => {
		const state = fixture();
		const resources = state.acquire();
		const owner = retain(resources);
		state.complete(undefined, 2);
		await expect(resources.acquired).resolves.toStrictEqual({
			kind: "failed",
			failure: new ChromiumUnavailableError({ cause: new NativeSyscallError("posix_spawn", 2) }),
			resourceFailure: undefined,
		});
		expect([state.input.destroy.mock.calls, state.output.destroy.mock.calls]).toStrictEqual([[], []]);
		await expect(owner.owned.exited).rejects.toMatchObject({ cause: { code: "ENOENT" } });
		const closing = owner.owned.terminateAndDrain();
		await vi.advanceTimersByTimeAsync(0);
		state.input.finishClose();
		state.output.finishClose();
		await closing;
		expect(owner.owned.terminateAndDrain()).toBe(closing);
		expect({
			destroys: [state.input.destroy.mock.calls, state.output.destroy.mock.calls],
			closes: state.operations.close.mock.calls,
			waits: owner.observeExit.mock.calls,
			signals: owner.signalGroup.mock.calls,
			reaps: owner.reap.mock.calls,
		}).toStrictEqual({
			destroys: [[[]], [[]]],
			closes: [...rawCloses, 5, 8].map((fd) => [fd]),
			waits: [],
			signals: [],
			reaps: [],
		});
	});

	it.each(["destroyActions", "destroyAttributes", "close"] as const)(
		"prevents final reap after post-spawn owned %s failure",
		async (operation) => {
			const state = fixture();
			const resources = state.acquire();
			const failure = new NativeSyscallError(operation, 4);
			state.failCleanup(operation, failure);
			const owner = retain(resources);
			state.complete();
			const resourceFailure = new AggregateError([failure], "Native Chromium resource drainage failed");
			await expect(resources.acquired).resolves.toStrictEqual({ kind: "spawned", pid: 1234, resourceFailure });
			await expect(owner.owned.exited).rejects.toStrictEqual(resourceFailure);
			const closing = owner.owned.terminateAndDrain();
			await vi.advanceTimersByTimeAsync(0);
			state.input.finishClose();
			state.output.finishClose();
			await expect(closing).rejects.toStrictEqual(new LockedPreviewError("Native Chromium resources are still owned."));
			expect(owner.owned.terminateAndDrain()).toBe(closing);
			expect({
				closes: state.operations.close.mock.calls,
				attributes: state.operations.destroyAttributes.mock.calls.length,
				actions: state.operations.destroyActions.mock.calls.length,
				signals: owner.signalGroup.mock.calls,
				destroys: [state.input.destroy.mock.calls, state.output.destroy.mock.calls],
				reaps: owner.reap.mock.calls,
			}).toStrictEqual({
				closes: [...rawCloses, 5, 8].map((fd) => [fd]),
				attributes: 1,
				actions: 1,
				signals: [[1234]],
				destroys: [[[]], [[]]],
				reaps: [],
			});
		},
	);

	it("attempts both owned stream destroys once and retains all synchronous closure errors", async () => {
		const state = fixture();
		const resources = state.acquire();
		const owner = retain(resources);
		state.complete();
		await owner.owned.exited;
		const inputFailure = new Error("Controlled input destroy failure");
		const outputFailure = new Error("Controlled output destroy failure");
		state.input.destroy.mockImplementation(() => {
			throw inputFailure;
		});
		state.output.destroy.mockImplementation(() => {
			throw outputFailure;
		});
		const closing = owner.owned.terminateAndDrain();
		await expect(closing).rejects.toStrictEqual(
			new AggregateError([inputFailure, outputFailure], "Chromium stream closure failed"),
		);
		expect(owner.owned.terminateAndDrain()).toBe(closing);
		expect({
			destroys: [state.input.destroy.mock.calls, state.output.destroy.mock.calls],
			reaps: owner.reap.mock.calls,
			closes: state.operations.close.mock.calls,
		}).toStrictEqual({ destroys: [[[]], [[]]], reaps: [], closes: [...rawCloses, 5, 8].map((fd) => [fd]) });
	});

	it("preserves a transferred socket error through close and refuses final reap", async () => {
		const state = fixture();
		const resources = state.acquire();
		const owner = retain(resources);
		state.complete();
		await owner.owned.exited;
		const failure = new Error("Controlled owned socket close failure");
		const closing = owner.owned.terminateAndDrain();
		await vi.advanceTimersByTimeAsync(0);
		state.input.emit("error", failure);
		state.input.finishClose();
		state.output.finishClose();
		await expect(closing).rejects.toStrictEqual(new AggregateError([failure], "Chromium stream closure failed"));
		expect(owner.reap.mock.calls).toStrictEqual([]);
	});
});
