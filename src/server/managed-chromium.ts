import { access, constants } from "node:fs/promises";
import { env } from "node:process";

import { CheckUnavailableError } from "../service/preview-checks.ts";

export function managedChromium(
	operation: "browser check" | "export",
	executablePath?: string,
	environment: () => Readonly<NodeJS.ProcessEnv> = () => env,
) {
	const requireHeadlessLocalBrowser = () => {
		const settings = environment();
		const remote = settings["SELENIUM_REMOTE_URL"];
		if (remote !== undefined && remote !== "") {
			throw new CheckUnavailableError(`Unset SELENIUM_REMOTE_URL to run the ${operation} locally.`);
		}
		const debug = settings["PWDEBUG"] ?? settings["npm_config_pwdebug"] ?? settings["npm_package_config_pwdebug"];
		if (debug !== undefined && !["", "0", "false", "console"].includes(debug)) {
			throw new CheckUnavailableError(`Disable the Playwright inspector to run the ${operation} headlessly.`);
		}
	};

	return {
		requireHeadlessLocalBrowser,
		deadline: () => {
			const duration = 120_000;
			const start = performance.now();
			return {
				signal: AbortSignal.timeout(duration),
				remaining: () => Math.max(1, Math.ceil(duration - (performance.now() - start))),
			};
		},
		async launch(home: string, signal: Readonly<AbortSignal>, remaining: () => number) {
			requireHeadlessLocalBrowser();
			const { chromium } = await import("playwright-core");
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
			try {
				return await chromium.launch({
					...(executablePath === undefined ? { channel: "chromium" } : { executablePath }),
					timeout: remaining(),
					handleSIGINT: false,
					handleSIGTERM: false,
					handleSIGHUP: false,
					chromiumSandbox: true,
					headless: true,
					env: { HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home, TMPDIR: home },
					args: ["--use-mock-keychain", "--password-store=basic"],
				});
			} catch (error) {
				throw new CheckUnavailableError(
					"Could not launch managed Chromium. Install the matching Playwright browser and try again.",
					{ cause: error },
				);
			}
		},
	};
}
