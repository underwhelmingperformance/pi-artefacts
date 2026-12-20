import { describe, expect, it, vi } from "vitest";

import { PreviewChecks } from "../../src/service/preview-checks.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const publication = publishedPreviewFixture("<h1>Published</h1>");
const { ref } = publication.version;
const deadline = () => ({ signal: new AbortController().signal, remaining: () => 120_000 });
const source = { publication, readLibraries: () => Promise.reject(new Error("Unexpected library read")) };

describe(PreviewChecks, () => {
	it("cancels preparation before starting the browser", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const events: string[] = [];
		const checks = new PreviewChecks({
			deadline,
			open: async (_source, signal) => {
				started.resolve();
				await release.promise;
				signal.throwIfAborted();
				events.push("launched");
				throw new Error("Unexpected launch");
			},
			save: () => Promise.reject(new Error("Unexpected save")),
		});
		const result = checks.run({ ref }, () => Promise.resolve(source), controller.signal);
		await started.promise;
		controller.abort(new Error("Interrupted"));
		release.resolve();
		await expect(result).rejects.toThrow("Interrupted");
		expect(events).toStrictEqual([]);
	});

	it("closes the browser before returning images and removes them on session shutdown", async () => {
		const events: string[] = [];
		const checks = new PreviewChecks({
			deadline,
			open: () =>
				Promise.resolve({
					capture: ({ viewport, scheme }, scroll) => {
						events.push(`${viewport.width} ${scheme} ${scroll}`);
						return Promise.resolve({ measurement: viewport, png: new Uint8Array([1]) });
					},
					close: () => {
						events.push("closed");
						return Promise.resolve();
					},
				}),
			save: (report) => {
				events.push(report.status);
				return Promise.resolve({
					report: { ...report, shots: [] },
					close: () => {
						events.push("removed");
						return Promise.resolve();
					},
				});
			},
		});
		await checks.run({ ref, scroll: 30 }, () => Promise.resolve(source), new AbortController().signal);
		expect(events).toStrictEqual([
			"1280 light 30",
			"1280 dark 30",
			"390 light 30",
			"390 dark 30",
			"closed",
			"complete",
		]);
		await checks.drain();
		expect(events.at(-1)).toBe("removed");
	});

	it("cancels an active capture and joins its shutdown without starting another viewport", async () => {
		const started = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const close = Promise.withResolvers<void>();
		const events: string[] = [];
		const checks = new PreviewChecks({
			deadline,
			open: () =>
				Promise.resolve({
					capture: async () => {
						events.push("capture");
						started.resolve();
						await done.promise;
						return {};
					},
					close: () => {
						events.push("closing");
						done.resolve();
						close.resolve();
						return Promise.resolve();
					},
				}),
			save: () => Promise.reject(new Error("Unexpected save")),
		});
		const controller = new AbortController();
		const result = checks.run({ ref }, () => Promise.resolve(source), controller.signal);
		await started.promise;
		const error = new Error("Session closed");
		controller.abort(error);
		await close.promise;
		await expect(result).rejects.toBe(error);
		await checks.drain();
		expect(events).toStrictEqual(["capture", "closing"]);
	});

	it("reports a failed browser release during interruption and retries it on the next drain", async () => {
		const started = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const controller = new AbortController();
		const failure = new Error("Browser close failed");
		const close = vi
			.fn<() => Promise<void>>(() => {
				done.resolve();
				return done.promise;
			})
			.mockRejectedValueOnce(failure);
		const checks = new PreviewChecks({
			deadline,
			open: () =>
				Promise.resolve({
					capture: async () => {
						started.resolve();
						await done.promise;
						return {};
					},
					close,
				}),
			save: () => Promise.reject(new Error("Unexpected save")),
		});
		const unpin = vi.fn<() => Promise<void>>(() => Promise.resolve());
		const result = checks.run(
			{ ref },
			(_signal, retain) => {
				retain({ close: unpin });
				return Promise.resolve(source);
			},
			controller.signal,
		);
		await started.promise;
		const draining = checks.drain();
		controller.abort(new Error("Session closed"));
		const [run, drain] = await Promise.allSettled([result, draining]);
		expect(run).toStrictEqual({ status: "rejected", reason: failure });
		expect(drain).toMatchObject({ status: "rejected", reason: { errors: [failure] } });
		expect({ calls: close.mock.calls, releases: unpin.mock.calls, retry: checks.awaitingRetry }).toStrictEqual({
			calls: [[]],
			releases: [],
			retry: true,
		});
		await checks.drain();
		await checks.drain();
		expect({ calls: close.mock.calls, releases: unpin.mock.calls, retry: checks.awaitingRetry }).toStrictEqual({
			calls: [[], []],
			releases: [[]],
			retry: false,
		});
	});

	it("retries failed startup cleanup before releasing the publication", async () => {
		const events: string[] = [];
		const launch = new Error("Launch failed");
		const close = new Error("Listener close failed");
		const stop = vi.fn<() => Promise<void>>(() => Promise.resolve()).mockRejectedValueOnce(close);
		const checks = new PreviewChecks({
			deadline,
			open: (_source, _signal, _remaining, retain) => {
				retain?.({
					close: () => {
						events.push("listener");
						return stop();
					},
				});
				return Promise.reject(launch);
			},
			save: () => Promise.reject(new Error("Unexpected save")),
		});
		const result = checks.run(
			{ ref },
			(_signal, retain) => {
				retain({
					close: () => {
						events.push("pin");
						return Promise.resolve();
					},
				});
				return Promise.resolve(source);
			},
			new AbortController().signal,
		);
		await expect(result).rejects.toMatchObject({ errors: [launch, close], cause: launch });
		expect(events).toStrictEqual(["listener"]);
		await checks.drain();
		expect(events).toStrictEqual(["listener", "listener", "pin"]);
	});

	it("retries removal of partial screenshots when saving and cleanup both fail", async () => {
		const write = new Error("Could not write the second screenshot");
		const remove = new Error("Could not remove the first screenshot");
		const close = vi.fn<() => Promise<void>>(() => Promise.resolve()).mockRejectedValueOnce(remove);
		const checks = new PreviewChecks({
			deadline,
			open: () =>
				Promise.resolve({
					capture: ({ viewport }) => Promise.resolve({ measurement: viewport, png: new Uint8Array([1]) }),
					close: () => Promise.resolve(),
				}),
			save: (_report, retain) => {
				retain({ close });
				return Promise.reject(write);
			},
		});
		const result = checks.run({ ref }, () => Promise.resolve(source), new AbortController().signal);
		await expect(result).rejects.toMatchObject({ errors: [write, remove], cause: write });
		expect({ calls: close.mock.calls, retry: checks.awaitingRetry }).toStrictEqual({ calls: [[]], retry: true });
		await checks.drain();
		await checks.drain();
		expect({ calls: close.mock.calls, retry: checks.awaitingRetry }).toStrictEqual({ calls: [[], []], retry: false });
	});

	it("reports both capture and release failures", async () => {
		const captureError = new Error("Capture failed");
		const closeError = new Error("Browser close failed");
		const close = vi.fn<() => Promise<void>>(() => Promise.resolve()).mockRejectedValueOnce(closeError);
		const checks = new PreviewChecks({
			deadline,
			open: () => Promise.resolve({ capture: () => Promise.reject(captureError), close }),
			save: () => Promise.reject(new Error("Unexpected save")),
		});
		const result = checks.run({ ref }, () => Promise.resolve(source), new AbortController().signal);
		await expect(result).rejects.toMatchObject({ errors: [captureError, closeError], cause: captureError });
		await checks.drain();
		expect(close.mock.calls).toStrictEqual([[], []]);
	});
});
