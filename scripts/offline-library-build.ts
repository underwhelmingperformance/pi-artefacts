import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import pMap from "p-map";

import { InputValidationError } from "../src/domain/input-errors.ts";
import { localMathsFonts, OFFLINE_LIBRARY_ENTRYPOINTS } from "../src/offline-libraries/assets.ts";
import { loadOfflineLibraries, OfflineLibraryAssetError } from "../src/offline-libraries/catalogue.ts";
import { errorCause } from "../src/storage/errors.ts";
import { trueTypeNotices } from "./font-notices.ts";

const repository = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

interface PackageIdentity {
	readonly name: string;
	readonly version: string;
	readonly dependencies: readonly string[];
}

async function packageAt(directory: string): Promise<PackageIdentity | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
		if (
			typeof value === "object" &&
			value !== null &&
			"name" in value &&
			typeof value.name === "string" &&
			"version" in value &&
			typeof value.version === "string"
		) {
			const dependencies =
				"dependencies" in value && typeof value.dependencies === "object" && value.dependencies !== null
					? Object.keys(value.dependencies)
					: [];
			return { name: value.name, version: value.version, dependencies };
		}
		return undefined;
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
			return undefined;
		}
		throw errorCause(error);
	}
}
async function packageDirectory(path: string): Promise<string> {
	const directory = dirname(path);
	if (directory === path) {
		throw new InputValidationError(`No package identity for ${path}`);
	}
	return (await packageAt(directory)) ? directory : packageDirectory(directory);
}

async function requiredBytes(path: string): Promise<Uint8Array> {
	try {
		return await readFile(path);
	} catch (error) {
		throw new OfflineLibraryAssetError(path, errorCause(error));
	}
}

export async function readPackageNotices(directory: string): Promise<string> {
	const identity = await packageAt(directory);
	const entries = await readdir(directory);
	const names = entries
		.filter((name) => /^(?:licen[cs]e|copying|notice|thirdpartynotices)(?:\.|$)/iu.test(name))
		.toSorted();
	const notices = await pMap(names, async (name) => {
		const path = join(directory, name);
		const text = new TextDecoder().decode(await requiredBytes(path));
		if (text.trim().length === 0) {
			throw new OfflineLibraryAssetError(path, new InputValidationError("Empty upstream licence or notice."));
		}
		return `${name}\n${text}`;
	});
	let hasLicence = names.some((name) => /^(?:licen[cs]e|copying)(?:\.|$)/iu.test(name));
	if (!hasLicence) {
		const readme = new TextDecoder().decode(await requiredBytes(join(directory, "README.md")));
		const marker = readme.indexOf("## License");
		if (marker !== -1 && readme.slice(marker).includes("Permission is hereby granted")) {
			notices.push(readme.slice(marker));
			hasLicence = true;
		}
	}
	if (identity === undefined || !hasLicence) {
		throw new OfflineLibraryAssetError(
			directory,
			new InputValidationError("Bundled code must include upstream licence text, not only an SPDX identifier."),
		);
	}
	return `\n===== ${identity.name}@${identity.version} =====\n${notices.join("\n\n")}`;
}

async function includeDependencies(directory: string, included: Set<string>): Promise<void> {
	if (included.has(directory)) {
		return;
	}
	included.add(directory);
	const identity = await packageAt(directory);
	const from = createRequire(join(directory, "package.json"));
	await pMap(identity?.dependencies ?? [], async (dependency) => {
		const candidates = await pMap(from.resolve.paths(dependency) ?? [], async (path) => {
			const candidate = join(path, dependency);
			const found = await packageAt(candidate);
			return found?.name === dependency ? realpath(candidate) : undefined;
		});
		const found = candidates.find((candidate) => candidate !== undefined);
		if (found === undefined) {
			throw new OfflineLibraryAssetError(
				dependency,
				new InputValidationError("Missing installed dependency licence source."),
			);
		}
		await includeDependencies(found, included);
	});
}

export async function buildOfflineLibraries(): Promise<void> {
	const output = join(repository, "dist/offline-libraries");
	await rm(output, { recursive: true, force: true });
	await mkdir(output, { recursive: true });
	async function put(path: string, bytes: Readonly<Uint8Array> | string): Promise<void> {
		await mkdir(dirname(join(output, path)), { recursive: true });
		await writeFile(join(output, path), bytes);
	}
	const packageDirectories = new Set<string>();
	await pMap(
		[
			{
				entry: "mermaid",
				path: OFFLINE_LIBRARY_ENTRYPOINTS.mermaid,
				global: "artefactMermaid",
				footer: "globalThis.mermaid = artefactMermaid.default;",
			},
			{
				entry: "chart.js/auto",
				path: OFFLINE_LIBRARY_ENTRYPOINTS.chartjs,
				global: "artefactChart",
				footer: "globalThis.Chart = artefactChart.default;",
			},
			{ entry: "d3", path: OFFLINE_LIBRARY_ENTRYPOINTS.d3, global: "d3", footer: "" },
		],
		async (asset) => {
			const result = await build({
				absWorkingDir: repository,
				entryPoints: [asset.entry],
				bundle: true,
				write: false,
				format: "iife",
				globalName: asset.global,
				platform: "browser",
				target: "es2022",
				minify: true,
				metafile: true,
				legalComments: "inline",
				footer: { js: asset.footer },
			});
			const [file] = result.outputFiles;
			if (file === undefined || result.outputFiles.length !== 1) {
				throw new InputValidationError("Expected one standalone browser bundle.");
			}
			await put(asset.path, file.contents);
			await pMap(
				Object.keys(result.metafile.inputs),
				async (input) => {
					packageDirectories.add(await packageDirectory(resolve(repository, input)));
				},
				{ concurrency: 16 },
			);
		},
	);
	const cdn = dirname(require.resolve("@highlightjs/cdn-assets/package.json"));
	const katex = dirname(require.resolve("katex/package.json"));
	packageDirectories.add(cdn);
	packageDirectories.add(katex);
	await pMap(
		[
			[OFFLINE_LIBRARY_ENTRYPOINTS.highlight, join(cdn, "highlight.min.js")],
			[OFFLINE_LIBRARY_ENTRYPOINTS.highlightLightCss, join(cdn, "styles/github.min.css")],
			[OFFLINE_LIBRARY_ENTRYPOINTS.highlightDarkCss, join(cdn, "styles/github-dark.min.css")],
			[OFFLINE_LIBRARY_ENTRYPOINTS.katex, join(katex, "dist/katex.min.js")],
			[OFFLINE_LIBRARY_ENTRYPOINTS.katexCss, join(katex, "dist/katex.min.css")],
		] as const,
		async ([path, source]) => put(path, await requiredBytes(source)),
	);
	const css = new TextDecoder().decode(await requiredBytes(join(output, OFFLINE_LIBRARY_ENTRYPOINTS.katexCss)));
	const fonts = localMathsFonts(css);
	await pMap(fonts, async (path) => {
		const source = join(katex, "dist", path.slice("katex/".length));
		await put(path, await requiredBytes(source));
	});
	const fontNotices = await pMap(
		fonts.filter((path) => path.endsWith(".ttf")),
		async (path) => {
			const absolute = join(output, path);
			const bytes = await requiredBytes(absolute);
			let notices: readonly string[] = [];
			try {
				notices = trueTypeNotices(bytes);
			} catch (error) {
				throw new OfflineLibraryAssetError(absolute, errorCause(error));
			}
			return `\n===== ${path.replace(/\.ttf$/u, ".{ttf,woff,woff2}")} =====\n${notices.join("\n\n")}`;
		},
	);
	// Installed dependencies do not identify code already embedded by upstream release builds.
	const noticeDirectories = new Set<string>();
	await pMap([...packageDirectories], (directory) => includeDependencies(directory, noticeDirectories));
	const notices = await pMap([...noticeDirectories].toSorted(), readPackageNotices);
	const embedded = await requiredBytes(join(repository, "resources/offline-libraries/embedded-NOTICES.txt"));
	const ofl = await requiredBytes(join(repository, "resources/offline-libraries/OFL-1.1.txt"));
	await put(
		"NOTICES.txt",
		`Bundled JavaScript and CSS: upstream licences and notices\n${notices.join("\n")}\n\n${new TextDecoder().decode(embedded)}\n\nKaTeX fonts: shipped TrueType name-table notices (all families and styles)\n${fontNotices.join("\n")}\n\n${new TextDecoder().decode(ofl)}`,
	);
	// Exercise the same bounded loader and OwnedFiles validation used by installed consumers.
	const catalogue = await loadOfflineLibraries();
	console.log(`Offline libraries: ${catalogue.files.inventory.length} files, ${catalogue.files.totalBytes} bytes`);
}
