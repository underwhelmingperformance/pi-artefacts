import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { relative } from "node:path";
import { text } from "node:stream/consumers";

import { browserRuns, selectChecks } from "./staged-checks.ts";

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
		include: ["tests/**/*.test.ts"],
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

const files = await readdir("tests", { recursive: true });
const inventory = files
	.filter((file) => file.endsWith(".test.ts"))
	.map((file) => `tests/${file}`)
	.toSorted();
const diff = await text(process.stdin);
const checks = selectChecks(diff, inventory);
await run("pnpm", "format:check");
await run("pnpm", "lint:markdown");
if (checks.tests.length > 0 || checks.browser.length > 0 || checks.packed || checks.demos) {
	await run("pnpm", "typecheck");
	await run("pnpm", "lint");
}
if (checks.tests.length > 0) {
	const tests = checks.tests === "all" ? [] : await relatedTests(checks.tests);
	await run("vitest", "run", ...tests);
}
const { smoke, full } = browserRuns(checks.browser, diff);
if (smoke.length > 0) {
	await run("playwright", "test", ...smoke.map((spec) => RegExp.escape(spec)), "--grep", "@smoke");
}
if (full.length > 0) {
	const specs = full === "all" ? [] : full.map((spec) => RegExp.escape(spec));
	await run("playwright", "test", ...specs);
}
if (checks.packed) {
	await run("vitest", "run", "--config", "vitest.package.config.ts");
}
if (checks.demos) {
	await run("pnpm", "demos", "--check");
}
