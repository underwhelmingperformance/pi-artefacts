import { mkdir, readFile, writeFile } from "node:fs/promises";

import { transform } from "esbuild";
import { compile } from "tailwindcss";

export async function buildShellStylesheet(view: "gallery" | "viewer" | "review"): Promise<void> {
	const input = await readFile(new URL(`../src/server/${view}-view.css`, import.meta.url), "utf8");
	const theme =
		view === "gallery" ? "" : await readFile(new URL("../src/server/viewer-theme.css", import.meta.url), "utf8");
	const compiler = await compile(theme + input);
	const { code: stylesheet } = await transform(compiler.build([]), { loader: "css", minify: true });
	const output = new URL("../dist/node/server/", import.meta.url);
	await mkdir(output, { recursive: true });
	await Promise.all([
		writeFile(
			new URL(`${view}-stylesheet.js`, output),
			`export const ${view}Stylesheet = ${JSON.stringify(stylesheet)};\n`,
		),
		writeFile(new URL(`${view}-stylesheet.d.ts`, output), `export declare const ${view}Stylesheet: string;\n`),
	]);
}
