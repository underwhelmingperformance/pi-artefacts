import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { buildGalleryStylesheet } from "./build-gallery-stylesheet.ts";

async function buildViewerEarlierPins(): Promise<void> {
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
	const { outputFiles } = await build({
		entryPoints: [fileURLToPath(new URL("../src/browser/viewer-earlier-pins.ts", import.meta.url))],
		bundle: true,
		write: false,
		platform: "browser",
		format: "iife",
		globalName: "earlierPinsModule",
		minify: true,
	});
	const script = outputFiles[0]?.text;
	if (outputFiles.length !== 1 || script === undefined || script === "" || /<\/script/iu.test(script)) {
		throw new Error("Earlier pins must compile to one inline script-safe asset.");
	}
	const factory = `(() => {\n${script}\nreturn earlierPinsModule.createViewerEarlierPins;\n})()`;
	const output = new URL("../dist/node/server/", import.meta.url);
	await mkdir(output, { recursive: true });
	await Promise.all([
		writeFile(
			new URL("viewer-earlier-pins-factory.js", output),
			`export const viewerEarlierPinsFactory = ${JSON.stringify(factory)};\n`,
		),
		writeFile(
			new URL("viewer-earlier-pins-factory.d.ts", output),
			"export declare const viewerEarlierPinsFactory: string;\n",
		),
	]);
}

export async function buildShellAssets(): Promise<void> {
	await Promise.all([buildGalleryStylesheet(), buildViewerEarlierPins()]);
}

if (import.meta.main) {
	await buildShellAssets();
}
