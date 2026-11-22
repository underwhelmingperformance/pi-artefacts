import { mkdir, readFile, writeFile } from "node:fs/promises";

import { compile } from "tailwindcss";

export async function buildGalleryStylesheet(): Promise<void> {
	const input = await readFile(new URL("../src/server/gallery-view.css", import.meta.url), "utf8");
	const compiler = await compile(input);
	const stylesheet = compiler.build([]);
	const output = new URL("../dist/node/server/", import.meta.url);
	await mkdir(output, { recursive: true });
	await Promise.all([
		writeFile(
			new URL("gallery-stylesheet.js", output),
			`export const galleryStylesheet = ${JSON.stringify(stylesheet)};\n`,
		),
		writeFile(new URL("gallery-stylesheet.d.ts", output), "export declare const galleryStylesheet: string;\n"),
	]);
}

if (import.meta.main) {
	await buildGalleryStylesheet();
}
