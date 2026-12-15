import { describe, expect, it, vi } from "vitest";

import { startInertPreview } from "../../src/server/inert-preview.ts";
import { LockedPreviewError, startLockedInertPreview } from "../../src/server/locked-inert-preview.ts";
import type { LockedChromiumLaunch } from "../../src/server/locked-inert-preview.ts";
import { ChromiumOwnershipUnavailableError, launchNodeLockedChromium } from "../../src/server/node-locked-chromium.ts";
import type { OwnedChromiumProcess } from "../../src/server/retained-chromium-process.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

const launchInput: LockedChromiumLaunch = {
	profilePath: "/controlled/profile",
	proxyOrigin: "http://127.0.0.1:4103",
	url: "http://127.0.0.1:4101/viewer",
};

function unavailableLaunch(platform: NodeJS.Platform) {
	const spawn = vi.fn<(executable: string, args: readonly string[]) => OwnedChromiumProcess>(() => {
		throw new Error("Unavailable ownership must not spawn Chromium");
	});
	return {
		spawn,
		launch: (input: LockedChromiumLaunch) => launchNodeLockedChromium("controlled-chromium", input, spawn, platform),
	};
}

describe("owned Chromium launch", () => {
	it("uses the temporary profile without the desktop password store or Keychain", () => {
		const stopped = new Error("Stopped before native launch");
		const spawn = vi.fn<NonNullable<Parameters<typeof launchNodeLockedChromium>[2]>>(() => {
			throw stopped;
		});
		expect(() => launchNodeLockedChromium("chromium", launchInput, spawn, "darwin")).toThrow(stopped);
		const switches: unknown = expect.arrayContaining([
			"--user-data-dir=/controlled/profile",
			"--use-mock-keychain",
			"--password-store=basic",
		]);
		expect(spawn.mock.calls).toStrictEqual([["chromium", switches, { HOME: launchInput.profilePath }]]);
	});

	it.each(["linux", "win32"] as const)("refuses %s before native acquisition", (platform) => {
		const fixture = unavailableLaunch(platform);
		expect(() => fixture.launch(launchInput)).toThrow(new ChromiumOwnershipUnavailableError(platform));
		expect(fixture.spawn.mock.calls).toStrictEqual([]);
	});

	it("preserves the Linux unavailability cause, releases startup resources and leaves ordinary source preview available", async () => {
		const snapshot = publishedPreviewFixture("Benign source fixture");
		const events: string[] = [];
		let port = 4100;
		const fixture = unavailableLaunch("linux");
		const dependencies = {
			readPublished: () => Promise.resolve(snapshot),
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
					path: launchInput.profilePath,
					close: () => {
						events.push("profile");
						return Promise.resolve();
					},
				}),
			startProxy: () =>
				Promise.resolve({
					origin: launchInput.proxyOrigin,
					close: () => {
						events.push("proxy");
						return Promise.resolve();
					},
				}),
			launch: fixture.launch,
		};
		await expect(
			startLockedInertPreview(snapshot.version.ref, new AbortController().signal, dependencies),
		).rejects.toStrictEqual(
			new LockedPreviewError("Could not start the locked inert preview.", {
				cause: new ChromiumOwnershipUnavailableError("linux"),
			}),
		);
		expect({ events, spawns: fixture.spawn.mock.calls }).toStrictEqual({
			events: ["proxy", "listener:4101", "profile"],
			spawns: [],
		});
		const preview = await startInertPreview(snapshot.version.ref, dependencies);
		expect(preview.execution).toStrictEqual({
			status: "inert",
			reason: "Exact source and limited source-derived preview; no authored execution.",
		});
		await preview.close();
		expect(events).toStrictEqual(["proxy", "listener:4101", "profile", "listener:4102"]);
	});
});
