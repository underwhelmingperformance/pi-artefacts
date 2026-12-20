import { mkdir, mkdtempDisposable } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { isolateTests } from "./test-profile.ts";

function configuredPath(key: string): string | undefined {
	const value = process.env[key];
	return value === "" ? undefined : value;
}

export default async function setup() {
	const cache =
		process.platform === "darwin"
			? join(homedir(), "Library", "Caches")
			: (configuredPath("XDG_CACHE_HOME") ?? join(homedir(), ".cache"));
	const browsers = configuredPath("PLAYWRIGHT_BROWSERS_PATH") ?? join(cache, "ms-playwright");
	if (browsers !== "0") {
		process.env["PLAYWRIGHT_BROWSERS_PATH"] = resolve(configuredPath("INIT_CWD") ?? process.cwd(), browsers);
	}

	// Interactive runners reuse global setup after a source edit.
	if (
		configuredPath("PWTEST_WATCH") !== undefined ||
		process.argv.some((arg) => /^--ui(?:$|-(?:host|port)(?:=|$))/u.test(arg))
	) {
		return isolateTests();
	}

	await using resources = new AsyncDisposableStack();
	resources.defer(await isolateTests());
	const results = fileURLToPath(new URL("../../test-results/", import.meta.url));
	await mkdir(results, { recursive: true });
	const terminals = resources.use(await mkdtempDisposable(join(results, "review-terminals-")));
	await build({
		entryPoints: ["command", "form"].map((entry) =>
			fileURLToPath(new URL(`../browser/private-review-${entry}-terminal.ts`, import.meta.url)),
		),
		outdir: terminals.path,
		bundle: true,
		platform: "node",
		target: "node24",
		format: "esm",
		external: ["fs-native-extensions", "koffi", "playwright-core"],
		banner: {
			js: 'import { createRequire as requireForBundle } from "node:module"; const require = requireForBundle(import.meta.url);',
		},
	});
	process.env["ARTEFACTS_REVIEW_TERMINALS"] = terminals.path;
	const active = resources.move();
	return () => active.disposeAsync();
}
