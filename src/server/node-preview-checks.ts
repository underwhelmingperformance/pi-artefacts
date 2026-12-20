import { access, constants, mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";

import { CheckUnavailableError } from "../service/preview-checks.ts";
import type { PreviewCheckHost } from "../service/preview-checks.ts";
import { CheckResources, startCheckPreview } from "./check-preview.ts";
import { InteractivePreviewUnavailableError } from "./inert-preview.ts";
import { saveCheckImages } from "./node-check-images.ts";

export function nodePreviewChecks(
	temporaryRoot: string,
	executablePath?: string,
	environment: () => Readonly<NodeJS.ProcessEnv> = () => env,
): PreviewCheckHost {
	const requireHeadlessLocalBrowser = () => {
		const settings = environment();
		const remote = settings["SELENIUM_REMOTE_URL"];
		if (remote !== undefined && remote !== "") {
			throw new CheckUnavailableError("Unset SELENIUM_REMOTE_URL to run the browser check locally.");
		}
		const debug = settings["PWDEBUG"] ?? settings["npm_config_pwdebug"] ?? settings["npm_package_config_pwdebug"];
		if (debug !== undefined && !["", "0", "false", "console"].includes(debug)) {
			throw new CheckUnavailableError("Disable the Playwright inspector to run the browser check headlessly.");
		}
	};

	return {
		deadline: () => {
			const duration = 120_000;
			const start = performance.now();
			return {
				signal: AbortSignal.timeout(duration),
				remaining: () => Math.max(1, Math.ceil(duration - (performance.now() - start))),
			};
		},
		async open({ publication, readLibraries }, signal, remaining, retain) {
			signal.throwIfAborted();
			requireHeadlessLocalBrowser();
			await using resources = new CheckResources(retain);
			const preview = await startCheckPreview(publication, readLibraries, undefined, (resource) => {
				resources.add(resource);
			}).catch((error: unknown) => {
				if (error instanceof InteractivePreviewUnavailableError) {
					throw new CheckUnavailableError(error.message, { cause: error });
				}
				throw error;
			});
			const profile = await mkdtempDisposable(join(temporaryRoot, "pi-artefacts-browser-"));
			resources.add({ close: () => profile.remove() });
			requireHeadlessLocalBrowser();
			const [{ chromium }, { capturePreview }] = await Promise.all([
				import("playwright-core"),
				import("./capture-preview.ts"),
			]);
			const home = profile.path;
			signal.throwIfAborted();
			try {
				await access(executablePath ?? chromium.executablePath(), constants.X_OK);
			} catch (error) {
				throw new CheckUnavailableError(
					"Managed Chromium is missing or cannot run. Install the matching Playwright browser and try again.",
					{ cause: error },
				);
			}
			signal.throwIfAborted();
			requireHeadlessLocalBrowser();
			const browser = await chromium
				.launch({
					...(executablePath === undefined ? { channel: "chromium" } : { executablePath }),
					timeout: remaining(),
					handleSIGINT: false,
					handleSIGTERM: false,
					handleSIGHUP: false,
					chromiumSandbox: true,
					headless: true,
					env: { HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home, TMPDIR: home },
					args: ["--use-mock-keychain", "--password-store=basic"],
				})
				.catch((error: unknown) => {
					throw new CheckUnavailableError(
						"Could not launch managed Chromium. Install the matching Playwright browser and try again.",
						{ cause: error },
					);
				});
			const release = resources.transfer();
			let stopped = false;
			return {
				capture: (view, scroll) => capturePreview(browser, preview.url, view, scroll),
				async close() {
					if (!stopped) {
						await browser.close();
						stopped = true;
					}
					await release();
				},
			};
		},
		save: (report, retain) => saveCheckImages(report, temporaryRoot, retain),
	};
}
