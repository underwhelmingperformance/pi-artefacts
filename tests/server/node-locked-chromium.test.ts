import { once } from "node:events";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { spawnDarwinOwnedChromium } from "../../src/server/darwin-owned-chromium.ts";
import { LockedPreviewError, startLockedInertPreview } from "../../src/server/locked-inert-preview.ts";
import type { LockedChromiumLaunch } from "../../src/server/locked-inert-preview.ts";
import { launchNodeLockedChromium } from "../../src/server/node-locked-chromium.ts";
import type { OwnedChromiumProcess } from "../../src/server/retained-chromium-process.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

async function processFixture(pipes: "held" | "closed", readiness: "held" | "ready" = "held") {
	const connected = Promise.withResolvers<void>();
	const leaderControl = Promise.withResolvers<Socket>();
	const disconnected = Promise.withResolvers<void>();
	const sockets: Socket[] = [];
	const server = createServer((socket) => {
		sockets.push(socket);
		createInterface({ input: socket }).once("line", (line: string) => {
			if (line === "descendant") {
				socket.once("close", () => {
					disconnected.resolve();
				});
				connected.resolve();
			} else if (line === "leader") {
				leaderControl.resolve(socket);
			} else {
				throw new TypeError("Unknown owned process control connection");
			}
		});
	});
	onTestFinished(async () => {
		sockets.forEach((socket) => {
			socket.destroy();
		});
		await server[Symbol.asyncDispose]();
	});
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("Expected fixture listener");
	}
	const { port } = address;
	let drained = false;
	const lifecycle = Promise.withResolvers<OwnedChromiumProcess>();
	function launch(input: LockedChromiumLaunch) {
		const browser = launchNodeLockedChromium(process.execPath, input, () => {
			const owned = spawnDarwinOwnedChromium(
				process.execPath,
				[
					fileURLToPath(new URL("locked-chromium-process.ts", import.meta.url)),
					"leader",
					pipes,
					String(port),
					readiness,
				],
				{},
			);
			lifecycle.resolve(owned);
			return owned;
		});
		onTestFinished(browser.close);
		return {
			...browser,
			close: async () => {
				await browser.close();
				drained = true;
			},
		};
	}
	return {
		launch,
		disconnected: disconnected.promise,
		waitForDescendant: async () => {
			await connected.promise;
			await leaderControl.promise;
		},
		exitLeader: async () => {
			await connected.promise;
			const control = await leaderControl.promise;
			control.write("exit");
			const owned = await lifecycle.promise;
			await owned.exited;
		},
		waitForStdio: async () => {
			const owned = await lifecycle.promise;
			await owned.streamsClosed;
		},
		checkDrained: () => {
			expect(drained).toBe(true);
		},
	};
}

const launchInput: LockedChromiumLaunch = {
	profilePath: "/controlled/profile",
	proxyOrigin: "http://127.0.0.1:4103",
	url: "http://127.0.0.1:4101/viewer",
};

async function rejectedReadiness(ready: Promise<unknown>): Promise<unknown> {
	try {
		await ready;
		return "unexpected readiness";
	} catch (error) {
		return error;
	}
}

describe.runIf(process.platform === "darwin" && process.arch === "arm64")(
	"node locked Chromium native ownership",
	() => {
		it.each(["closed", "held"] as const)(
			"exposes failure after readiness and drains descendants with %s pipes",
			async (pipes) => {
				const fixture = await processFixture(pipes, "ready");
				const browser = fixture.launch(launchInput);
				await browser.ready;
				const failure = rejectedReadiness(browser.closed);
				await fixture.exitLeader();
				// Native exit observation and clean EOF are independent terminal events; neither is drainage.
				await expect(failure).resolves.toBeInstanceOf(LockedPreviewError);
				await Promise.all([browser.close(), browser.close()]);
				fixture.checkDrained();
				await fixture.disconnected;
			},
		);

		it("settles its terminal lifecycle successfully after explicit close", async () => {
			const fixture = await processFixture("held", "ready");
			const browser = fixture.launch(launchInput);
			await browser.ready;
			await fixture.waitForDescendant();
			await browser.close();
			await expect(browser.closed).resolves.toBeUndefined();
			fixture.checkDrained();
			await fixture.disconnected;
		});

		it.each(["closed", "held"] as const)(
			"drains descendants after leader exit with %s control pipes",
			async (pipes) => {
				const fixture = await processFixture(pipes);
				const browser = fixture.launch(launchInput);
				const failure = rejectedReadiness(browser.ready);
				await fixture.exitLeader();
				await fixture.waitForStdio();
				await Promise.all([browser.close(), browser.close()]);
				fixture.checkDrained();
				await fixture.disconnected;
				await expect(failure).resolves.toBeInstanceOf(LockedPreviewError);
			},
		);

		it.each(["closed", "held"] as const)(
			"cancels after leader exit with %s pipes before releasing resources",
			async (pipes) => {
				const fixture = await processFixture(pipes);
				const snapshot = publishedPreviewFixture("Controlled native process cancellation fixture");
				const controller = new AbortController();
				const released: string[] = [];
				let port = 4100;
				const starting = startLockedInertPreview(snapshot.version.ref, controller.signal, {
					readPublished: () => Promise.resolve(snapshot),
					capability: () => "a".repeat(64),
					listen: () => {
						port += 1;
						return Promise.resolve({ origin: `http://127.0.0.1:${port}`, close: () => Promise.resolve() });
					},
					createProfile: () =>
						Promise.resolve({
							path: launchInput.profilePath,
							close: () => {
								fixture.checkDrained();
								released.push("profile");
								return Promise.resolve();
							},
						}),
					startProxy: () =>
						Promise.resolve({
							origin: launchInput.proxyOrigin,
							close: () => {
								fixture.checkDrained();
								released.push("proxy");
								return Promise.resolve();
							},
						}),
					launch: fixture.launch,
				});
				const failure = rejectedReadiness(starting);
				await fixture.exitLeader();
				controller.abort(new Error("Controlled cancellation after native leader exit"));
				await expect(failure).resolves.toBeInstanceOf(LockedPreviewError);
				expect(released).toStrictEqual(["proxy", "profile"]);
				fixture.checkDrained();
				await fixture.disconnected;
			},
		);
	},
);
