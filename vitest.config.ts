import { defineConfig } from "vitest/config";

export const testDefaults = {
	setupFiles: ["./tests/harness/setup.ts"],
	environment: "node",
	testTimeout: 120_000,
};

export default defineConfig({
	envDir: false,
	test: {
		...testDefaults,
		include: ["tests/**/*.test.ts"],
		exclude: ["tests/package/**"],
	},
});
