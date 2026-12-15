import { defineConfig } from "vitest/config";

import { testDefaults } from "./vitest.config.ts";

export default defineConfig({
	envDir: false,
	test: { ...testDefaults, include: ["tests/package/**/*.test.ts"] },
});
