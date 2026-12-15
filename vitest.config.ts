import { defineConfig } from "vitest/config";

export default defineConfig({
	envDir: false,
	test: {
		setupFiles: ["./tests/harness/setup.ts"],
		include: ["tests/**/*.test.ts"],
		environment: "node",
		testTimeout: 120_000,
	},
});
