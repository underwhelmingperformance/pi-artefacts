import { spawn } from "node:child_process";
import { once } from "node:events";
import { relative } from "node:path";
import { text } from "node:stream/consumers";

import { selectChecks } from "./staged-checks.ts";

async function run(command: string, ...args: readonly string[]): Promise<void> {
	process.stdout.write(`$ ${[command, ...args].join(" ")}\n`);
	const child = spawn(command, args, { stdio: "inherit" });
	const status: readonly unknown[] = await once(child, "close");
	const [code] = status;
	if (code !== 0) {
		throw new Error(`Staged check failed with status ${String(code)}: ${command}`);
	}
}

async function relatedTests(paths: readonly string[]): Promise<readonly string[]> {
	if (paths.every((path) => path.endsWith(".test.ts"))) {
		return paths;
	}
	const { createVitest } = await import("vitest/node");
	const vitest = await createVitest({
		include: ["tests/**/*.test.ts", "tests/browser/**/*.spec.ts", "tests/browser/private-review-terminal.ts"],
		related: [...paths],
		watch: false,
	});
	try {
		const affected = await vitest.getRelevantTestSpecifications();
		// Vitest treats an empty related selection as success. Run the full suite in that case.
		return affected.map(({ moduleId }) => relative(process.cwd(), moduleId));
	} finally {
		await vitest.close();
	}
}

const checks = selectChecks(await text(process.stdin));
await run("pnpm", "format:check");
await run("pnpm", "lint:markdown");
if (checks.tests.length > 0 || checks.browser.length > 0 || checks.packed) {
	await run("pnpm", "typecheck");
	await run("pnpm", "lint");
}
const browser = new Set(checks.browser === "all" ? [] : checks.browser);
if (checks.tests.length > 0) {
	const related = checks.tests === "all" ? [] : await relatedTests(checks.tests);
	const tests = new Set<string>();
	for (const path of related) {
		if (path === "tests/browser/private-review-terminal.ts") {
			browser.add("tests/browser/private-review-form.spec.ts");
		} else if (path.endsWith(".spec.ts")) {
			browser.add(path);
		} else {
			tests.add(path);
		}
	}
	await run("vitest", "run", ...tests);
}
if (checks.browser === "all" || browser.size > 0) {
	const specs = checks.browser === "all" ? [] : [...browser].map((spec) => RegExp.escape(spec));
	await run("playwright", "test", ...specs);
}
if (checks.packed) {
	await run("vitest", "run", "--config", "vitest.package.config.ts");
}
