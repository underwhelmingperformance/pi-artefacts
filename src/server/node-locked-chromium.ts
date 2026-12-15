import { mkdtemp, rm } from "node:fs/promises";
import { Readable, Writable } from "node:stream";

import type { ReadonlyDeep } from "type-fest";

import { ChromiumPreparationError, spawnDarwinOwnedChromium } from "./darwin-owned-chromium.ts";
import { LockedPreviewError } from "./locked-inert-preview.ts";
import type { LockedChromium, LockedChromiumLaunch, OwnedChromiumProfile } from "./locked-inert-preview.ts";
import type { OwnedChromiumProcess } from "./retained-chromium-process.ts";

export async function createNodeChromiumProfile(temporaryRoot: string): Promise<OwnedChromiumProfile> {
	const path = await mkdtemp(`${temporaryRoot}/pi-artefacts-chromium-`);
	return { path, close: () => rm(path, { recursive: true, force: true }) };
}

/** Browser routing restrictions are defence in depth, not OS confinement or permission to execute authored code. */
function lockedChromiumArguments(input: LockedChromiumLaunch): readonly string[] {
	const proxy = new URL(input.proxyOrigin);
	const viewer = new URL(input.url);
	if (
		proxy.origin !== input.proxyOrigin ||
		proxy.protocol !== "http:" ||
		proxy.hostname !== "127.0.0.1" ||
		proxy.port === "" ||
		viewer.protocol !== "http:" ||
		viewer.hostname !== "127.0.0.1" ||
		viewer.port === "" ||
		viewer.username !== "" ||
		viewer.password !== "" ||
		!input.profilePath.startsWith("/")
	) {
		throw new LockedPreviewError("Invalid owned Chromium launch configuration.");
	}
	return [
		`--user-data-dir=${input.profilePath}`,
		`--proxy-server=${input.proxyOrigin}`,
		"--proxy-bypass-list=<-loopback>",
		// Chromium applies resolver rules to the numeric proxy too; only its loopback address is excepted.
		"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
		"--webrtc-ip-handling-policy=disable_non_proxied_udp",
		"--disable-quic",
		"--disable-background-networking",
		"--disable-component-update",
		"--disable-sync",
		"--disable-extensions",
		"--use-mock-keychain",
		"--password-store=basic",
		"--no-first-run",
		"--no-default-browser-check",
		"--remote-debugging-pipe",
		"--headless=new",
		"about:blank",
	];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Readonly<Record<string, unknown>> {
	if (!isRecord(value)) {
		throw new LockedPreviewError("Invalid Chromium control message.");
	}
	return value;
}

export interface OwnedChromiumProcessTree {
	/** Resolves only after owned-tree termination and verified drainage; rejection retains ownership. */
	readonly terminateAndDrain: () => Promise<void>;
}

export function startOwnedPipeBrowser(process: ReadonlyDeep<OwnedChromiumProcess>, url: string): LockedChromium {
	const { input: inputStream, output: outputStream } = process;
	if (!(inputStream instanceof Writable) || !(outputStream instanceof Readable)) {
		throw new LockedPreviewError("Chromium control pipes are unavailable.");
	}
	const input = inputStream;
	const output = outputStream;
	const ready = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	void (async () => {
		try {
			await closed.promise;
		} catch {
			/* The owner can observe the retained terminal result. */
		}
	})();
	const pending = new Map<number, ReturnType<typeof Promise.withResolvers<Readonly<Record<string, unknown>>>>>();
	const loaded = new Set<string>();
	const responses = new Map<string, { readonly url: unknown; readonly status: unknown }>();
	const navigation = Promise.withResolvers<void>();
	let expectedLoader: string | undefined = undefined;
	let session: string | undefined = undefined;
	let nextId = 0;
	let buffer = "";
	let failure: Error | undefined = undefined;
	let closing: Promise<void> | undefined = undefined;
	let terminalFailure: Error | undefined = undefined;
	function rejectCommands(error: Readonly<Error>): void {
		failure ??= error;
		ready.reject(error);
		navigation.resolve();
		pending.forEach((completion) => {
			completion.reject(error);
		});
		pending.clear();
	}
	function close(): Promise<void> {
		closing ??= (async () => {
			rejectCommands(new LockedPreviewError("Owned Chromium is closing."));
			const treeDrained = (async () => {
				await process.terminateAndDrain();
			})();
			try {
				// Success needs both barriers; uncertain termination can deliberately retain open streams.
				await Promise.all([treeDrained, process.streamsClosed]);
			} catch (error) {
				closed.reject(error);
				throw error;
			}
			if (terminalFailure === undefined) {
				closed.resolve();
			} else {
				closed.reject(terminalFailure);
			}
		})();
		return closing;
	}
	function fail(error: Readonly<Error>): void {
		if (closing === undefined) {
			terminalFailure = error;
		}
		rejectCommands(error);
		void (async () => {
			try {
				await close();
			} catch {
				/* The terminal and close promises retain the drainage failure. */
			}
		})();
	}
	void (async () => {
		try {
			const { code, signal } = await process.exited;
			fail(new LockedPreviewError(`Owned Chromium exited (${String(code)}, ${String(signal)}).`));
		} catch (error) {
			fail(error instanceof Error ? error : new LockedPreviewError("Chromium ownership failed.", { cause: error }));
		}
	})();
	input.on("error", (cause) => {
		fail(new LockedPreviewError("Chromium control pipe failed.", { cause }));
	});
	output.on("error", (cause) => {
		fail(new LockedPreviewError("Chromium control pipe failed.", { cause }));
	});
	function onPipeClosed(): void {
		if (closing === undefined) {
			fail(new LockedPreviewError("Chromium control pipe closed unexpectedly."));
		}
	}
	input.once("close", onPipeClosed);
	output.once("end", onPipeClosed);
	output.once("close", onPipeClosed);
	function receive(value: unknown): void {
		const message = record(value);
		if (typeof message["id"] === "number") {
			const completion = pending.get(message["id"]);
			if (message["error"] === undefined) {
				completion?.resolve(record(message["result"]));
			} else {
				completion?.reject(new LockedPreviewError("Chromium refused a control command."));
			}
			pending.delete(message["id"]);
		}
		if (message["sessionId"] !== session || message["params"] === undefined) {
			return;
		}
		const params = record(message["params"]);
		if (
			message["method"] === "Network.responseReceived" &&
			params["type"] === "Document" &&
			typeof params["loaderId"] === "string"
		) {
			const response = record(params["response"]);
			responses.set(params["loaderId"], { url: response["url"], status: response["status"] });
		}
		if (
			message["method"] === "Page.lifecycleEvent" &&
			params["name"] === "load" &&
			typeof params["loaderId"] === "string"
		) {
			loaded.add(params["loaderId"]);
			if (params["loaderId"] === expectedLoader) {
				navigation.resolve();
			}
		}
	}
	output.setEncoding("utf8");
	output.on("data", (chunk: string) => {
		buffer += chunk;
		if (buffer.length > 1024 * 1024) {
			fail(new LockedPreviewError("Chromium control message exceeded its bound."));
			return;
		}
		const messages = buffer.split("\0");
		buffer = messages.pop() ?? "";
		for (const message of messages) {
			try {
				const value: unknown = JSON.parse(message);
				receive(value);
			} catch (error) {
				fail(new LockedPreviewError("Invalid Chromium control message.", { cause: error }));
			}
		}
	});
	function command(
		method: string,
		params: Readonly<Record<string, unknown>> = {},
		sessionId?: string,
	): Promise<Readonly<Record<string, unknown>>> {
		if (failure !== undefined) {
			throw failure;
		}
		nextId += 1;
		const completion = Promise.withResolvers<Readonly<Record<string, unknown>>>();
		pending.set(nextId, completion);
		input.write(`${JSON.stringify({ id: nextId, method, params, sessionId })}\0`);
		return completion.promise;
	}
	void (async () => {
		try {
			const target = await command("Target.createTarget", { url: "about:blank" });
			if (typeof target["targetId"] !== "string") {
				throw new LockedPreviewError("Chromium did not create the owned viewer.");
			}
			const attached = await command("Target.attachToTarget", { targetId: target["targetId"], flatten: true });
			if (typeof attached["sessionId"] !== "string") {
				throw new LockedPreviewError("Chromium did not attach the owned viewer.");
			}
			session = attached["sessionId"];
			await command("Page.enable", {}, session);
			await command("Network.enable", {}, session);
			await command("Page.setLifecycleEventsEnabled", { enabled: true }, session);
			const result = await command("Page.navigate", { url }, session);
			if (result["errorText"] !== undefined || typeof result["loaderId"] !== "string") {
				throw new LockedPreviewError("Chromium could not navigate to the inert viewer.");
			}
			expectedLoader = result["loaderId"];
			if (!loaded.has(expectedLoader)) {
				await navigation.promise;
			}
			const response = responses.get(expectedLoader);
			if (response?.status !== 200 || response.url !== url) {
				throw new LockedPreviewError("Chromium did not load the exact inert viewer successfully.");
			}
			ready.resolve();
		} catch (error) {
			fail(new LockedPreviewError("Chromium viewer readiness failed.", { cause: error }));
		}
	})();
	return {
		ready: ready.promise,
		closed: closed.promise,
		close,
	};
}

export class ChromiumOwnershipUnavailableError extends Error {
	constructor(platform: NodeJS.Platform) {
		super(
			platform === "linux"
				? "Locked Chromium is unavailable on Linux until a verified dedicated cgroup v2 backend is provided."
				: `Locked Chromium ownership is unavailable on ${platform}.`,
		);
		this.name = "ChromiumOwnershipUnavailableError";
	}
}

/** No executable discovery or download. Native spawn retains sole wait ownership; Linux remains unavailable. */
export function launchNodeLockedChromium(
	executablePath: string,
	input: LockedChromiumLaunch,
	spawnProcess: (
		executablePath: string,
		args: readonly string[],
		environment: Readonly<NodeJS.ProcessEnv>,
	) => OwnedChromiumProcess = spawnDarwinOwnedChromium,
	platform: NodeJS.Platform = process.platform,
): LockedChromium {
	if (platform !== "darwin") {
		throw new ChromiumOwnershipUnavailableError(platform);
	}
	try {
		return startOwnedPipeBrowser(
			spawnProcess(executablePath, lockedChromiumArguments(input), { HOME: input.profilePath }),
			input.url,
		);
	} catch (preparationError) {
		if (!(preparationError instanceof ChromiumPreparationError)) {
			throw preparationError;
		}
		const preparation = preparationError;
		const ready = Promise.reject<void>(preparation);
		const closed = Promise.withResolvers<void>();
		void Promise.allSettled([ready, closed.promise]);
		let closing: Promise<void> | undefined = undefined;
		return {
			ready,
			closed: closed.promise,
			close: () => {
				closing ??= (async () => {
					try {
						await preparation.drain();
						closed.resolve();
					} catch (error) {
						closed.reject(error);
						throw error;
					}
				})();
				return closing;
			},
		};
	}
}
