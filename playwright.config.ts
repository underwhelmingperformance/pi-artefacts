import { defineConfig } from "@playwright/test";

const executablePath = process.env["ARTEFACTS_TEST_BROWSER_EXECUTABLE"];

export default defineConfig({
	globalSetup: "./tests/harness/browser-setup.ts",
	testDir: "./tests/browser",
	testMatch: "**/*.spec.ts",
	fullyParallel: true,
	forbidOnly: true,
	retries: 0,
	workers: 2,
	reporter: "list",
	outputDir: "test-results/browser",
	use: {
		browserName: "chromium",
		headless: true,
		serviceWorkers: "block",
		viewport: { width: 800, height: 600 },
		launchOptions: executablePath === undefined ? { channel: "chromium" } : { executablePath },
	},
});
