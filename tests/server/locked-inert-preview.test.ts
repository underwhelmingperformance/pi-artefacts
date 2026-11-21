import { describe, expect, it } from "vitest";

import { DEFAULT_FILE_INPUT_LIMITS } from "../../src/domain/owned-files.ts";
import type { CheckedPublishedReader } from "../../src/server/inert-preview.ts";
import { LockedPreviewError, startLockedInertPreview } from "../../src/server/locked-inert-preview.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

function fixture() {
	const snapshot = publishedPreviewFixture("<h1>Published source fixture</h1>");
	const events: string[] = [];
	const ready = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	const launched = Promise.withResolvers<void>();
	let port = 4100;
	const dependencies = {
		readPublished: ((_input) => Promise.resolve(snapshot)) satisfies CheckedPublishedReader["readPublished"],
		capability: () => "a".repeat(64),
		listen: () => {
			port += 1;
			const current = port;
			return Promise.resolve({
				origin: `http://127.0.0.1:${current}`,
				close: () => {
					events.push(`listener:${current}`);
					return Promise.resolve();
				},
			});
		},
		createProfile: () =>
			Promise.resolve({
				path: "/owned/profile",
				close: () => {
					events.push("profile");
					return Promise.resolve();
				},
			}),
		startProxy: (origin: string) => {
			expect(origin).toBe("http://127.0.0.1:4101");
			return Promise.resolve({
				origin: "http://127.0.0.1:4103",
				close: () => {
					events.push("proxy");
					return Promise.resolve();
				},
			});
		},
		launch: (input: { readonly profilePath: string; readonly proxyOrigin: string; readonly url: string }) => {
			expect(input).toStrictEqual({
				profilePath: "/owned/profile",
				proxyOrigin: "http://127.0.0.1:4103",
				url: `http://127.0.0.1:4101/p/${"a".repeat(64)}/viewer`,
			});
			launched.resolve();
			return {
				ready: ready.promise,
				closed: closed.promise,
				close: () => {
					closed.resolve();
					events.push("browser");
					return Promise.resolve();
				},
			};
		},
	};
	return { snapshot, dependencies, events, ready, closed, launched };
}

describe("locked inert preview lifecycle", () => {
	it("waits for readiness and closes the owned browser before its transport and profile, once", async () => {
		const state = fixture();
		const controller = new AbortController();
		let returned = false;
		const starting = (async () => {
			const preview = await startLockedInertPreview(state.snapshot.version.ref, controller.signal, state.dependencies);
			returned = true;
			return preview;
		})();
		await state.launched.promise;
		expect(returned).toBe(false);
		expect(state.events).toStrictEqual([]);
		state.ready.resolve();
		const preview = await starting;
		expect(preview.execution).toStrictEqual({
			status: "inert",
			reason: "Exact source and limited source-derived preview; no authored execution.",
		});
		await Promise.all([preview.close(), preview.close()]);
		await expect(preview.closed).resolves.toBeUndefined();
		expect(state.events).toStrictEqual(["browser", "proxy", "listener:4101", "profile"]);
	});

	it("automatically drains a browser lost after readiness and exposes its terminal failure", async () => {
		const state = fixture();
		state.ready.resolve();
		const controller = new AbortController();
		const preview = await startLockedInertPreview(state.snapshot.version.ref, controller.signal, state.dependencies);
		const failure = new Error("Leader lost after readiness");
		const terminal = (async () => {
			await expect(preview.closed).rejects.toStrictEqual(failure);
		})();
		state.closed.reject(failure);
		await terminal;
		controller.abort();
		await Promise.all([preview.close(), preview.close()]);
		expect(state.events).toStrictEqual(["browser", "proxy", "listener:4101", "profile"]);
	});

	it("observes a terminal result already settled at launch", async () => {
		const state = fixture();
		const failure = new Error("Leader lost before launch returned");
		state.ready.resolve();
		state.closed.reject(failure);
		await expect(
			startLockedInertPreview(state.snapshot.version.ref, new AbortController().signal, state.dependencies),
		).rejects.toMatchObject({ name: "LockedPreviewError", cause: failure });
		expect(state.events).toStrictEqual(["browser", "proxy", "listener:4101", "profile"]);
	});

	it("observes loss settled alongside readiness before handing ownership to the caller", async () => {
		const state = fixture();
		const failure = new Error("Leader lost at readiness");
		const starting = startLockedInertPreview(
			state.snapshot.version.ref,
			new AbortController().signal,
			state.dependencies,
		);
		const rejected = (async () => {
			await expect(starting).rejects.toMatchObject({ name: "LockedPreviewError", cause: failure });
		})();
		await state.launched.promise;
		state.ready.resolve();
		state.closed.reject(failure);
		await rejected;
		expect(state.events).toStrictEqual(["browser", "proxy", "listener:4101", "profile"]);
	});

	it("retains dependencies and exposes uncertain drainage after live browser loss", async () => {
		const state = fixture();
		const disposing = Promise.withResolvers<void>();
		const drained = Promise.withResolvers<void>();
		const observationError = new Error("Process observation failed after exit");
		const original = state.dependencies.launch;
		state.dependencies.launch = (input) => ({
			...original(input),
			close: async () => {
				disposing.resolve();
				await drained.promise;
				throw observationError;
			},
		});
		state.ready.resolve();
		const controller = new AbortController();
		const preview = await startLockedInertPreview(state.snapshot.version.ref, controller.signal, state.dependencies);
		const failure = new Error("Leader lost");
		const terminal = (async () => {
			await expect(preview.closed).rejects.toStrictEqual(
				new AggregateError([failure, observationError], "Locked preview termination and cleanup failed"),
			);
		})();
		state.closed.reject(failure);
		await disposing.promise;
		expect(state.events).toStrictEqual([]);
		controller.abort();
		const closing = (async () => {
			await expect(preview.close()).rejects.toStrictEqual(observationError);
		})();
		drained.resolve();
		await Promise.all([terminal, closing]);
		expect(state.events).toStrictEqual([]);
	});

	it("retains resources when started browser drainage fails", async () => {
		const state = fixture();
		const observationError = new Error("Process observation failed");
		const original = state.dependencies.launch;
		state.dependencies.launch = (input) => ({
			...original(input),
			close: () => Promise.reject(observationError),
		});
		const starting = startLockedInertPreview(
			state.snapshot.version.ref,
			new AbortController().signal,
			state.dependencies,
		);
		state.ready.resolve();
		const preview = await starting;
		await expect(preview.close()).rejects.toStrictEqual(observationError);
		expect(state.events).toStrictEqual([]);
	});

	it("retains resources when cancelled browser drainage fails", async () => {
		const state = fixture();
		const controller = new AbortController();
		const observationError = new Error("Process observation failed");
		const original = state.dependencies.launch;
		state.dependencies.launch = (input) => ({
			...original(input),
			close: () => Promise.reject(observationError),
		});
		const starting = startLockedInertPreview(state.snapshot.version.ref, controller.signal, state.dependencies);
		await state.launched.promise;
		controller.abort();
		await expect(starting).rejects.toMatchObject({ name: "LockedPreviewError" });
		expect(state.events).toStrictEqual([]);
	});

	it("cancels a browser held before readiness without waiting for readiness", async () => {
		const state = fixture();
		const controller = new AbortController();
		const starting = startLockedInertPreview(state.snapshot.version.ref, controller.signal, state.dependencies);
		const cancellation = new Error("cancelled by host");
		const rejected = (async () => {
			await expect(starting).rejects.toMatchObject({ name: "LockedPreviewError", cause: cancellation });
		})();
		await state.launched.promise;
		controller.abort(cancellation);
		await rejected;
		expect(state.events).toStrictEqual(["browser", "proxy", "listener:4101", "profile"]);
	});

	it("drains an acquisition before cleaning up cancellation", async () => {
		const state = fixture();
		const acquired = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const controller = new AbortController();
		const original = state.dependencies.createProfile;
		state.dependencies.createProfile = async () => {
			acquired.resolve();
			await release.promise;
			return original();
		};
		const starting = startLockedInertPreview(state.snapshot.version.ref, controller.signal, state.dependencies);
		const cancellation = new Error("cancel acquisition");
		const rejected = (async () => {
			await expect(starting).rejects.toMatchObject({ name: "LockedPreviewError", cause: cancellation });
		})();
		await acquired.promise;
		controller.abort(cancellation);
		expect(state.events).toStrictEqual([]);
		release.resolve();
		await rejected;
		expect(state.events).toStrictEqual(["profile"]);
	});

	it("detaches the version reference before acquiring its profile", async () => {
		const state = fixture();
		const acquired = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = state.dependencies.createProfile;
		state.dependencies.createProfile = async () => {
			acquired.resolve();
			await release.promise;
			return original();
		};
		const reads: Parameters<CheckedPublishedReader["readPublished"]>[0][] = [];
		state.dependencies.readPublished = (input) => {
			reads.push(input);
			return Promise.resolve(state.snapshot);
		};
		const ref = { ...state.snapshot.version.ref };
		const starting = startLockedInertPreview(ref, new AbortController().signal, state.dependencies);
		await acquired.promise;
		ref.version += 1;
		release.resolve();
		state.ready.resolve();
		const preview = await starting;
		await preview.close();
		expect(reads).toStrictEqual([
			{ ref: state.snapshot.version.ref, limitBytes: DEFAULT_FILE_INPUT_LIMITS.versionBytes },
		]);
		expect(preview.ref).toStrictEqual(state.snapshot.version.ref);
	});

	it("rejects an invalid reference before acquiring any resources", async () => {
		const state = fixture();
		let acquired = false;
		const original = state.dependencies.createProfile;
		state.dependencies.createProfile = () => {
			acquired = true;
			return original();
		};
		await expect(
			startLockedInertPreview({ version: 0 }, new AbortController().signal, state.dependencies),
		).rejects.toMatchObject({ name: "LockedPreviewError" });
		expect(acquired).toBe(false);
		expect(state.events).toStrictEqual([]);
	});

	it("cancels an already ready preview and waits for browser disposal before removing transport", async () => {
		const state = fixture();
		const disposing = Promise.withResolvers<void>();
		const disposed = Promise.withResolvers<void>();
		const original = state.dependencies.launch;
		state.dependencies.launch = (input) => {
			const browser = original(input);
			return {
				...browser,
				close: async () => {
					disposing.resolve();
					await disposed.promise;
					await browser.close();
				},
			};
		};
		state.ready.resolve();
		const controller = new AbortController();
		const preview = await startLockedInertPreview(state.snapshot.version.ref, controller.signal, state.dependencies);
		controller.abort();
		await disposing.promise;
		expect(state.events).toStrictEqual([]);
		disposed.resolve();
		await preview.close();
		await expect(preview.closed).resolves.toBeUndefined();
		expect(state.events).toStrictEqual(["browser", "proxy", "listener:4101", "profile"]);
	});

	it("releases the one owned source listener and profile when its proxy cannot start", async () => {
		const state = fixture();
		const failure = new Error("Proxy unavailable");
		const configured: string[] = [];
		state.dependencies.startProxy = (origin) => {
			configured.push(origin);
			return Promise.reject(failure);
		};
		await expect(
			startLockedInertPreview(state.snapshot.version.ref, new AbortController().signal, state.dependencies),
		).rejects.toStrictEqual(new LockedPreviewError("Could not start the locked inert preview.", { cause: failure }));
		expect(configured).toStrictEqual(["http://127.0.0.1:4101"]);
		expect(state.events).toStrictEqual(["listener:4101", "profile"]);
	});

	it("preserves launch failure and cleans every acquired resource", async () => {
		const state = fixture();
		const failure = new Error("launch refused");
		state.ready.reject(failure);
		await expect(
			startLockedInertPreview(state.snapshot.version.ref, new AbortController().signal, state.dependencies),
		).rejects.toMatchObject({ name: "LockedPreviewError", cause: failure });
		expect(state.events).toStrictEqual(["browser", "proxy", "listener:4101", "profile"]);
	});
});
