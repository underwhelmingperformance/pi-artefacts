import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { buildGalleryStylesheet } from "./build-gallery-stylesheet.ts";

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

interface ShellFactory {
	readonly entry: string;
	readonly moduleName: string;
	readonly factoryName: string;
	readonly exportName: string;
}

interface ShellScript {
	readonly entry: string;
	readonly exportName: string;
}

async function buildShellScript(asset: ShellFactory | ShellScript): Promise<void> {
	const { outputFiles } = await build({
		entryPoints: [fileURLToPath(new URL(`../src/browser/${asset.entry}.ts`, import.meta.url))],
		bundle: true,
		write: false,
		platform: "browser",
		format: "iife",
		...("moduleName" in asset ? { globalName: asset.moduleName } : {}),
		minify: true,
	});
	const script = outputFiles[0]?.text;
	if (outputFiles.length !== 1 || script === undefined || script === "" || /<\/script/iu.test(script)) {
		throw new Error(`The ${asset.entry} entry must compile to one script-safe asset.`);
	}
	const content =
		"moduleName" in asset ? `(() => {\n${script}\nreturn ${asset.moduleName}.${asset.factoryName};\n})()` : script;
	const file = "moduleName" in asset ? `${asset.entry}-factory` : `${asset.entry}-script`;
	const output = new URL("../dist/node/server/", import.meta.url);
	await mkdir(output, { recursive: true });
	await Promise.all([
		writeFile(new URL(`${file}.js`, output), `export const ${asset.exportName} = ${JSON.stringify(content)};\n`),
		writeFile(new URL(`${file}.d.ts`, output), `export declare const ${asset.exportName}: string;\n`),
	]);
}

export async function buildShellAssets(): Promise<void> {
	await checkBrowserTypes();
	await Promise.all([
		buildGalleryStylesheet(),
		buildShellScript({ entry: "source-view", exportName: "sourceViewScript" }),
		buildShellScript({
			entry: "viewer-earlier-pins",
			moduleName: "earlierPinsModule",
			factoryName: "createViewerEarlierPins",
			exportName: "viewerEarlierPinsFactory",
		}),
		buildShellScript({
			entry: "viewer-add-submission",
			moduleName: "addSubmissionModule",
			factoryName: "createViewerAddSubmission",
			exportName: "viewerAddSubmissionFactory",
		}),
		buildShellScript({
			entry: "viewer-pairing",
			moduleName: "pairingModule",
			factoryName: "createViewerPairing",
			exportName: "viewerPairingFactory",
		}),
	]);
}

if (import.meta.main) {
	await buildShellAssets();
}
