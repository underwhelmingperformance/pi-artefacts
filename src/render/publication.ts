import { isDeepStrictEqual } from "node:util";

import type { ReadonlyDeep } from "type-fest";

import type { ReadSnapshot } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles } from "../domain/owned-files.ts";
import { localMathsFonts, OFFLINE_LIBRARY_ENTRYPOINTS } from "../offline-libraries/assets.ts";
import { renderDocument } from "./document.ts";
import { RenderError } from "./types.ts";
import type { RenderResult } from "./types.ts";

interface PublicationAsset {
	readonly mediaType: string;
	readonly data: Uint8Array;
}

export interface RenderedPublication extends RenderResult {
	readonly libraryNotices?: Readonly<Uint8Array>;
	readonly lookup: (path: string) => PublicationAsset | undefined;
}

function assetPath(directory: "files" | "libraries", path: string): string {
	const segments = path.split("/").map((segment) => encodeURIComponent(segment));
	return `${directory}/${segments.join("/")}`;
}

const resources = Object.fromEntries(
	Object.entries(OFFLINE_LIBRARY_ENTRYPOINTS).map(([key, path]) => [key, `../${assetPath("libraries", path)}`]),
);

function authoredFiles(snapshot: ReadonlyDeep<ReadSnapshot>) {
	const files = new Map(snapshot.files.map((file) => [file.info.path, file]));
	if (snapshot.truncated || files.size !== snapshot.version.files.length || files.size !== snapshot.files.length) {
		throw new RenderError("invalid-input", "Rendering requires a complete published version");
	}
	const entry = files.get("index.html");
	if (entry?.info.mediaType !== "text/html") {
		throw new RenderError("invalid-input", "The published version requires an HTML entry at index.html");
	}
	const assets = new Map<string, PublicationAsset>();
	for (const info of snapshot.version.files) {
		const file = files.get(info.path);
		if (file === undefined || !isDeepStrictEqual(info, file.info) || file.data.byteLength !== info.bytes) {
			throw new RenderError("invalid-input", "Published files must match the version inventory");
		}
		if (info.mediaType !== "text/html") {
			assets.set(assetPath("files", info.path), { mediaType: info.mediaType, data: new Uint8Array(file.data) });
		}
	}
	return { source: entry.data, assets };
}

function mathsFonts(css: Readonly<Uint8Array>): readonly string[] {
	try {
		return localMathsFonts(new TextDecoder("utf-8", { fatal: true }).decode(css));
	} catch (error) {
		throw new RenderError("invalid-input", "The pinned KaTeX stylesheet must reference local fonts", { cause: error });
	}
}

type ReadLibraries = (id: string) => Promise<OwnedFiles>;

async function libraryAssets(result: RenderResult, id: string, readLibraries: ReadLibraries) {
	const assets = new Map<string, PublicationAsset>();
	if (result.requiredResources.length === 0) {
		return { assets };
	}

	const libraries = await readLibraries(id);
	if (parseCaptureInventory(OwnedFiles.inventoryOf(libraries)).digest !== id) {
		throw new RenderError("invalid-input", "The library bundle does not match the published version");
	}

	const files = new Map(OwnedFiles.filesOf(libraries).map(({ info, data }) => [info.path, data]));
	function add(path: string, mediaType: string): Uint8Array {
		const data = files.get(path);
		if (data === undefined) {
			throw new RenderError("missing-resource", `The pinned library bundle lacks ${path}`);
		}
		assets.set(assetPath("libraries", path), { mediaType, data });
		return data;
	}
	for (const resource of result.requiredResources) {
		const path = OFFLINE_LIBRARY_ENTRYPOINTS[resource.name];
		const data = add(path, resource.kind === "script" ? "text/javascript" : "text/css");
		if (resource.name === "katexCss") {
			for (const font of mathsFonts(data)) {
				add(font, `font/${font.slice(font.lastIndexOf(".") + 1)}`);
			}
		}
	}
	return { assets, notices: files.get("NOTICES.txt") };
}

export async function renderPublication(
	snapshot: ReadonlyDeep<ReadSnapshot>,
	readLibraries: ReadLibraries,
	signal?: Readonly<AbortSignal>,
): Promise<RenderedPublication> {
	signal?.throwIfAborted();
	const { libraryBundleId } = snapshot.version;
	const { source, assets } = authoredFiles(snapshot);
	const hasBom = source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf;
	const sourceBytes = DEFAULT_FILE_INPUT_LIMITS.versionBytes;
	const result = await renderDocument(
		{
			format: "html",
			title: snapshot.version.title,
			source: hasBom ? new Uint8Array(source).subarray(3) : source,
			resources,
			limits: { sourceBytes, outputBytes: 2 * sourceBytes },
		},
		signal,
		"srcdoc",
	);
	const { assets: bundled, notices } = await libraryAssets(result, libraryBundleId, readLibraries);
	signal?.throwIfAborted();
	return {
		...result,
		...(notices && { libraryNotices: notices }),
		lookup(path) {
			// Browser URLs leave punctuation such as + and @ unescaped in path segments.
			const key = path.replaceAll(/[$&+,:;=@[\]\\^|]/gu, (character) => encodeURIComponent(character));
			const asset = assets.get(key) ?? bundled.get(key);
			return asset && { mediaType: asset.mediaType, data: new Uint8Array(asset.data) };
		},
	};
}
