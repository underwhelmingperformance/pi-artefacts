import { PassThrough } from "node:stream";

import type { ReadonlyDeep } from "type-fest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChromiumPreparationError } from "../../src/server/darwin-owned-chromium.ts";
import { LockedPreviewError, startLockedInertPreview } from "../../src/server/locked-inert-preview.ts";
import { launchNodeLockedChromium, startOwnedPipeBrowser } from "../../src/server/node-locked-chromium.ts";
import { createRetainedChromiumProcess } from "../../src/server/retained-chromium-process.ts";
import type {
	ChromiumAcquisition,
	ChromiumExit,
	OwnedChromiumProcess,
} from "../../src/server/retained-chromium-process.ts";
import { NativeSyscallError } from "../../src/storage/native-integer.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

async function outcome(completion: Promise<unknown>): Promise<unknown> {
	try {
		await completion;
		return "completed";
	} catch (error) {
		return error;
	}
}

function recordedOutcome(completion: Promise<unknown>): unknown[] {
	const results: unknown[] = [];
	void (async () => {
		results.push(await outcome(completion));
	})();
	return results;
}

function fixture(
	createProcess?: (input: ReadonlyDeep<PassThrough>, output: ReadonlyDeep<PassThrough>) => OwnedChromiumProcess,
) {
	const input = new PassThrough();
	const output = new PassThrough();
	const exited = Promise.withResolvers<ChromiumExit>();
	const streamsClosed = Promise.withResolvers<void>();
	const terminating = Promise.withResolvers<void>();
	const drained = Promise.withResolvers<void>();
	const terminateAndDrain = vi.fn<() => Promise<void>>(() => {
		terminating.resolve();
		return drained.promise;
	});
	const browser = startOwnedPipeBrowser(
		createProcess?.(input, output) ?? {
			input,
			output,
			exited: exited.promise,
			streamsClosed: streamsClosed.promise,
			terminateAndDrain,
		},
		"http://127.0.0.1:4101/viewer",
	);
	const readiness = outcome(browser.ready);
	const cause = new Error("Controlled pipe failure");
	return {
		input,
		output,
		makeReady: async () => {
			input.on("data", (chunk: Readonly<Buffer>) => {
				const command: unknown = JSON.parse(chunk.toString().slice(0, -1));
				if (
					command === null ||
					typeof command !== "object" ||
					!("id" in command) ||
					typeof command.id !== "number" ||
					!("method" in command) ||
					typeof command.method !== "string"
				) {
					throw new Error("Expected a controlled browser command");
				}
				let result: Readonly<Record<string, unknown>> = {};
				if (command.method === "Target.createTarget") {
					result = { targetId: "viewer" };
				} else if (command.method === "Target.attachToTarget") {
					result = { sessionId: "session" };
				} else if (command.method === "Page.navigate") {
					result = { loaderId: "loader" };
					for (const event of [
						{
							method: "Network.responseReceived",
							params: {
								type: "Document",
								loaderId: "loader",
								response: { url: "http://127.0.0.1:4101/viewer", status: 200 },
							},
						},
						{ method: "Page.lifecycleEvent", params: { name: "load", loaderId: "loader" } },
					]) {
						output.write(`${JSON.stringify({ ...event, sessionId: "session" })}\0`);
					}
				}
				output.write(`${JSON.stringify({ id: command.id, result })}\0`);
			});
			await browser.ready;
		},
		terminating,
		terminateAndDrain,
		browser,
		readiness,
		complete: {
			tree: () => {
				drained.resolve();
			},
			child: () => {
				streamsClosed.resolve();
			},
		},
		rejectTree: (error: Readonly<Error>) => {
			drained.reject(error);
		},
		rejectStreams: (error: Readonly<Error>) => {
			streamsClosed.reject(error);
		},
		fail: {
			exit: () => {
				exited.resolve({ code: 1, signal: undefined });
			},
			input: () => input.emit("error", cause),
			output: () => output.emit("error", cause),
			outputEnd: () => output.emit("end"),
			outputClose: () => output.emit("close"),
			inputClose: () => input.emit("close"),
		},
		failures: {
			exit: new LockedPreviewError("Owned Chromium exited (1, undefined)."),
			input: new LockedPreviewError("Chromium control pipe failed.", { cause }),
			output: new LockedPreviewError("Chromium control pipe failed.", { cause }),
			outputEnd: new LockedPreviewError("Chromium control pipe closed unexpectedly."),
			outputClose: new LockedPreviewError("Chromium control pipe closed unexpectedly."),
			inputClose: new LockedPreviewError("Chromium control pipe closed unexpectedly."),
		},
	};
}

async function assertPending(completion: Promise<unknown>): Promise<void> {
	let settled = false;
	const observed = (async () => {
		await outcome(completion);
		settled = true;
	})();
	// Flush promise jobs using the controlled scheduler, without elapsed wall-clock time.
	await vi.advanceTimersByTimeAsync(0);
	expect(settled).toBe(false);
	void observed;
}

const orders = [
	{ first: "tree", last: "child" },
	{ first: "child", last: "tree" },
] as const;

const completionCases = [
	{ state: "pending", prepare: (_complete: () => void, _closing: Promise<void>) => Promise.resolve() },
	{
		state: "complete",
		prepare: async (complete: () => void, closing: Promise<void>) => {
			complete();
			await assertPending(closing);
		},
	},
] as const;

const readinessCases = [
	{
		readiness: "before",
		prepare: (_state: Readonly<{ makeReady: () => Promise<void> }>) => Promise.resolve(),
		expected: (error: Readonly<Error>) => error,
	},
	{
		readiness: "after",
		prepare: (state: Readonly<{ makeReady: () => Promise<void> }>) => state.makeReady(),
		expected: (_error: Readonly<Error>) => "completed",
	},
] as const;

describe("owned Chromium drainage barrier", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each(orders)("waits for both completions when $first drains first", async ({ first, last }) => {
		const state = fixture();
		const closing = state.browser.close();
		expect(state.browser.close()).toBe(closing);
		await state.terminating.promise;
		state.complete[first]();
		await assertPending(closing);
		state.complete[last]();
		await closing;
		await expect(state.browser.closed).resolves.toBeUndefined();
		await expect(state.readiness).resolves.toStrictEqual(new LockedPreviewError("Owned Chromium is closing."));
		expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
	});

	it.each(completionCases)("reports drainage failure with $state streams", async ({ prepare }) => {
		const state = fixture();
		const cause = new Error("Controlled ownership observation failure");
		const failure = new LockedPreviewError("Could not observe Chromium group drainage.", { cause });
		const closing = state.browser.close();
		const results = recordedOutcome(closing);
		await state.terminating.promise;
		await prepare(state.complete.child, closing);
		state.rejectTree(failure);
		await vi.advanceTimersByTimeAsync(0);
		expect(results).toStrictEqual([failure]);
		await expect(state.browser.closed).rejects.toStrictEqual(failure);
		expect(state.browser.close()).toBe(closing);
		expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
		await state.readiness;
	});

	it.each(completionCases)("reports stream closure failure with a $state tree", async ({ prepare }) => {
		const state = fixture();
		const failure = new Error("Controlled stream closure failure");
		const closing = state.browser.close();
		const results = recordedOutcome(closing);
		await state.terminating.promise;
		await prepare(state.complete.tree, closing);
		state.rejectStreams(failure);
		await vi.advanceTimersByTimeAsync(0);
		expect(results).toStrictEqual([failure]);
		await expect(state.browser.closed).rejects.toBe(failure);
		expect(state.browser.close()).toBe(closing);
		await state.readiness;
	});

	it.each(orders)("retains unexpected child loss when $first drains first", async ({ first, last }) => {
		const state = fixture();
		state.fail.exit();
		await state.terminating.promise;
		state.complete[first]();
		await assertPending(state.browser.closed);
		state.complete[last]();
		await expect(state.browser.closed).rejects.toStrictEqual(state.failures.exit);
		await state.browser.close();
		await expect(state.readiness).resolves.toStrictEqual(state.failures.exit);
		expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
	});

	it("reports synchronous termination failure without waiting for retained streams", async () => {
		const state = fixture();
		const cause = new Error("Controlled termination failure");
		const failure = new LockedPreviewError("Could not terminate Chromium process group.", { cause });
		state.terminateAndDrain.mockImplementation(() => {
			throw failure;
		});
		const closing = state.browser.close();
		const results = recordedOutcome(closing);
		await vi.advanceTimersByTimeAsync(0);
		expect(results).toStrictEqual([failure]);
		await expect(state.browser.closed).rejects.toStrictEqual(failure);
		await state.readiness;
		expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
	});

	it.each(["exit", "input", "output"] as const)(
		"automatically stops on %s failure before readiness",
		async (source) => {
			const state = fixture();
			state.fail[source]();
			await state.terminating.promise;
			await expect(state.readiness).resolves.toStrictEqual(state.failures[source]);
			state.complete.tree();
			state.complete.child();
			await expect(state.browser.closed).rejects.toStrictEqual(state.failures[source]);
			await state.browser.close();
			expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
		},
	);

	it.each(
		(["outputEnd", "outputClose", "inputClose"] as const).flatMap((source) =>
			readinessCases.flatMap(({ readiness, prepare, expected }) =>
				orders.map(({ first, last }) => ({ source, readiness, prepare, expected, first, last })),
			),
		),
	)(
		"stops on $source $readiness readiness and waits for $first then $last",
		async ({ source, prepare, expected, first, last }) => {
			const state = fixture();
			await prepare(state);
			state.fail[source]();
			expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
			await state.terminating.promise;
			const closing = state.browser.close();
			// Subsequent pipe and child events must not replace the first terminal error.
			state.fail.output();
			state.fail.outputEnd();
			state.fail.outputClose();
			state.fail.inputClose();
			state.fail.exit();
			state.complete[first]();
			await assertPending(closing);
			await assertPending(state.browser.closed);
			state.complete[last]();
			await closing;
			await expect(state.browser.closed).rejects.toStrictEqual(state.failures[source]);
			await expect(state.readiness).resolves.toStrictEqual(expected(state.failures[source]));
			expect(state.browser.close()).toBe(closing);
			expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
		},
	);

	it.each(readinessCases)(
		"ignores pipe closure during intentional close $readiness readiness",
		async ({ prepare, expected }) => {
			const state = fixture();
			await prepare(state);
			const closing = state.browser.close();
			await state.terminating.promise;
			state.fail.outputEnd();
			state.fail.outputClose();
			state.fail.inputClose();
			state.fail.output();
			state.fail.exit();
			state.complete.tree();
			await assertPending(closing);
			state.complete.child();
			await closing;
			await expect(state.browser.closed).resolves.toBeUndefined();
			await expect(state.readiness).resolves.toStrictEqual(
				expected(new LockedPreviewError("Owned Chromium is closing.")),
			);
			expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
		},
	);

	it("retains a clean pipe failure for delayed terminal observation", async () => {
		const state = fixture();
		await state.makeReady();
		state.fail.outputEnd();
		await state.terminating.promise;
		state.complete.tree();
		state.complete.child();
		// Let the unobserved terminal promise reject before the owner subscribes.
		await vi.advanceTimersByTimeAsync(0);
		await expect(state.browser.closed).rejects.toStrictEqual(state.failures.outputEnd);
		await state.browser.close();
	});

	it("retains a typed drainage failure after pipe closure without an immediate observer", async () => {
		const state = fixture();
		await state.makeReady();
		const cause = new Error("Controlled ownership observation failure");
		const failure = new LockedPreviewError("Could not observe Chromium group drainage.", { cause });
		state.fail.inputClose();
		await state.terminating.promise;
		state.rejectTree(failure);
		state.complete.child();
		await vi.advanceTimersByTimeAsync(0);
		await expect(state.browser.closed).rejects.toBe(failure);
		await expect(state.browser.close()).rejects.toBe(failure);
		expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
	});

	it("composes ownership failure with pending streams and retains every preview dependency", async () => {
		const acquired = Promise.withResolvers<ChromiumAcquisition>();
		const streamsClosed = Promise.withResolvers<void>();
		const cause = new NativeSyscallError("waitid", 10);
		const failure = new LockedPreviewError("Could not retain Chromium leader ownership.", { cause });
		const signalGroup = vi.fn<(pid: number) => void>();
		const reap = vi.fn<(pid: number, exit: ChromiumExit) => void>();
		const drainNativeResources = vi.fn<() => void>();
		const state = fixture((input, output) =>
			createRetainedChromiumProcess({
				input,
				output,
				acquired: acquired.promise,
				streamsClosed: streamsClosed.promise,
				observeExit: () => {
					throw cause;
				},
				signalGroup,
				hasLiveMembers: () => Promise.resolve(false),
				reap,
				drainNativeResources,
				scheduleObservation: () => {
					throw new Error("Unexpected observation scheduling after ownership failure");
				},
			}),
		);
		const snapshot = publishedPreviewFixture("<h1>Controlled source</h1>");
		const cleanup: string[] = [];
		const dispose = (name: string) => () => {
			cleanup.push(name);
			return Promise.resolve();
		};
		const preview = await startLockedInertPreview(snapshot.version.ref, new AbortController().signal, {
			readPublished: () => Promise.resolve(snapshot),
			capability: () => "a".repeat(64),
			createProfile: () => Promise.resolve({ path: "/controlled/profile", close: dispose("profile") }),
			listen: () => Promise.resolve({ origin: "http://127.0.0.1:4101", close: dispose("listener") }),
			startProxy: () => Promise.resolve({ origin: "http://127.0.0.1:4103", close: dispose("proxy") }),
			launch: () => {
				void state.makeReady();
				return state.browser;
			},
		});
		const terminal = recordedOutcome(preview.closed);
		const streamCompletion = recordedOutcome(streamsClosed.promise);
		acquired.resolve({ kind: "spawned", pid: 1234 });
		await vi.advanceTimersByTimeAsync(0);
		expect(terminal).toStrictEqual([failure]);
		await expect(preview.close()).rejects.toStrictEqual(failure);
		await expect(state.browser.closed).rejects.toStrictEqual(failure);
		expect({
			cleanup,
			streamCompletion,
			destroyed: [state.input.destroyed, state.output.destroyed],
			signals: signalGroup.mock.calls,
			reaps: reap.mock.calls,
			native: drainNativeResources.mock.calls,
		}).toStrictEqual({
			cleanup: [],
			streamCompletion: [],
			destroyed: [false, false],
			signals: [],
			reaps: [],
			native: [],
		});
	});

	it("retains preparation drainage rejection for delayed terminal observation", async () => {
		const failure = new Error("Controlled native preparation drainage failure");
		const drain = vi.fn<() => Promise<void>>(() => Promise.reject(failure));
		const preparation = new ChromiumPreparationError(new Error("Controlled native preparation failure"), drain);
		const browser = launchNodeLockedChromium(
			"/controlled",
			{
				url: "http://127.0.0.1:4101/viewer",
				profilePath: "/controlled/profile",
				proxyOrigin: "http://127.0.0.1:4103",
			},
			() => {
				throw preparation;
			},
			"darwin",
		);
		const closing = browser.close();
		const closed = outcome(closing);
		await vi.advanceTimersByTimeAsync(0);
		await expect(browser.ready).rejects.toBe(preparation);
		await expect(browser.closed).rejects.toBe(failure);
		await expect(closed).resolves.toBe(failure);
		expect(browser.close()).toBe(closing);
		expect(drain.mock.calls).toStrictEqual([[]]);
	});

	it("automatically stops after a refused readiness command", async () => {
		const state = fixture();
		state.output.write(`${JSON.stringify({ id: 1, error: { code: -1 } })}\0`);
		await state.terminating.promise;
		await expect(state.readiness).resolves.toStrictEqual(
			new LockedPreviewError("Chromium viewer readiness failed.", {
				cause: new LockedPreviewError("Chromium refused a control command."),
			}),
		);
		state.complete.tree();
		state.complete.child();
		await state.browser.close();
		expect(state.terminateAndDrain.mock.calls).toStrictEqual([[]]);
	});
});
