import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { buildShellStylesheet } from "./build-shell-stylesheet.ts";

async function checkBrowserTypes(): Promise<void> {
	const compiler = spawn(
		process.execPath,
		[
			fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
			"-p",
			fileURLToPath(new URL("../src/browser/tsconfig.json", import.meta.url)),
		],
		{ stdio: "inherit" },
	);
	const status: readonly unknown[] = await once(compiler, "close");
	const [code] = status;
	if (code !== 0) {
		throw new Error(`Browser shell typecheck failed with status ${String(code)}.`);
	}
}

interface ShellScript {
	readonly entry: string;
	readonly exportName: string;
}

async function buildShellScript(asset: ShellScript): Promise<void> {
	const { outputFiles } = await build({
		entryPoints: [fileURLToPath(new URL(`../src/browser/${asset.entry}.ts`, import.meta.url))],
		bundle: true,
		write: false,
		platform: "browser",
		format: "iife",
		minify: true,
	});
	const script = outputFiles[0]?.text;
	if (outputFiles.length !== 1 || script === undefined || script === "" || /<\/script/iu.test(script)) {
		throw new Error(`The ${asset.entry} entry must compile to one script-safe asset.`);
	}
	const file = `${asset.entry}-script`;
	const output = new URL("../dist/node/server/", import.meta.url);
	await mkdir(output, { recursive: true });
	await Promise.all([
		writeFile(new URL(`${file}.js`, output), `export const ${asset.exportName} = ${JSON.stringify(script)};\n`),
		writeFile(new URL(`${file}.d.ts`, output), `export declare const ${asset.exportName}: string;\n`),
	]);
}

export async function buildShellAssets(): Promise<void> {
	await checkBrowserTypes();
	await Promise.all([
		buildShellStylesheet("gallery"),
		buildShellStylesheet("viewer"),
		buildShellStylesheet("review"),
		buildShellScript({ entry: "following-view", exportName: "followingView" }),
		buildShellScript({ entry: "following-bridge", exportName: "followingBridge" }),
		buildShellScript({ entry: "page-data-view", exportName: "pageDataView" }),
		buildShellScript({ entry: "page-data-api", exportName: "pageDataApi" }),
		buildShellScript({ entry: "interactive-export", exportName: "interactiveExport" }),
		buildShellScript({ entry: "interactive-bootstrap", exportName: "interactiveBootstrap" }),
		buildShellScript({ entry: "rendition-review-bridge", exportName: "renditionReviewBridge" }),
		buildShellScript({ entry: "viewer", exportName: "sourceViewScript" }),
		buildShellScript({ entry: "viewer-comments", exportName: "reviewScript" }),
		buildShellScript({ entry: "viewer-export", exportName: "exportView" }),
	]);
}

if (import.meta.main) {
	await buildShellAssets();
}
