import { spawn } from "node:child_process";
import { once } from "node:events";
import type { EventEmitter } from "node:events";
import { cp, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { InputLimitError } from "../../src/domain/input-errors.ts";
import { loadOfflineLibraries, OfflineLibraryAssetError } from "../../src/offline-libraries/catalogue.ts";
import { LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";

const packagedAssets = new URL("../../dist/offline-libraries/", import.meta.url);
const directories: string[] = [];
async function temporary(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-libraries-"));
	directories.push(directory);
	return directory;
}

async function exitInfo(
	child: Readonly<EventEmitter>,
): Promise<{ code: number | undefined; signal: string | undefined }> {
	const values: readonly unknown[] = await once(child, "close");
	const [code, signal] = values;
	if ((code !== null && typeof code !== "number") || (signal !== null && typeof signal !== "string")) {
		throw new Error("Invalid child exit result");
	}
	return { code: code ?? undefined, signal: signal ?? undefined };
}

type CatalogueFailure = "open" | "limit" | "secondary close";

async function assertDrainedCatalogueFailure(kind: CatalogueFailure): Promise<void> {
	const directory = fileURLToPath(packagedAssets);
	const heldPaths = ["chartjs/chart.min.js", "d3/d3.min.js", "highlight/highlight.min.js"];
	const closing = heldPaths.map(() => Promise.withResolvers<void>());
	const release = Promise.withResolvers<void>();
	const failed = Promise.withResolvers<void>();
	const primary = new Error("Asset open failed");
	const secondary = new Error("Sibling close failed");
	const handles: FileHandle[] = [];
	let maximum = 0;
	const active = () => handles.filter((handle) => handle.fd !== -1).length;
	const sizes = await Promise.all(
		["katex/katex.min.css", ...heldPaths].map(async (path) => {
			const info = await stat(join(directory, path));
			return info.size;
		}),
	);
	const versionBytes = sizes.reduce((total, size) => total + size, 0);
	const pending = loadOfflineLibraries({
		directory,
		...(kind === "limit" ? { limits: { files: 200, versionBytes } } : {}),
		io: {
			openRead: async (path) => {
				const failing = path === join(directory, "mermaid/mermaid.min.js");
				if (failing) {
					await Promise.all(closing.map((barrier) => barrier.promise));
					if (kind !== "limit") {
						failed.resolve();
						throw primary;
					}
				}
				const handle = await open(path, "r");
				handles.push(handle);
				maximum = Math.max(maximum, active());
				const close = handle.close.bind(handle);
				const held = heldPaths.findIndex((relative) => path === join(directory, relative));
				vi.spyOn(handle, "close").mockImplementationOnce(async () => {
					if (held !== -1) {
						closing[held]?.resolve();
						await release.promise;
					}
					await close();
					if (failing) {
						failed.resolve();
					}
					if (kind === "secondary close" && held === 0) {
						throw secondary;
					}
				});
				return handle;
			},
		},
	});
	let settled = false;
	async function observe(): Promise<unknown> {
		try {
			await pending;
		} catch (error) {
			return error;
		} finally {
			settled = true;
		}
		throw new Error("Expected catalogue failure");
	}
	const observed = observe();
	try {
		await failed.promise;
		await setImmediate();
		expect({ settled, active: active() }).toStrictEqual({ settled: false, active: 3 });
	} finally {
		release.resolve();
		await observed;
	}
	const failure = await observed;
	const mermaid = await stat(join(directory, "mermaid/mermaid.min.js"));
	const first = new OfflineLibraryAssetError(join(directory, "mermaid/mermaid.min.js"), primary);
	const second = new OfflineLibraryAssetError(join(directory, "chartjs/chart.min.js"), secondary);
	const expected = {
		open: first,
		limit: new InputLimitError("versionBytes", versionBytes, versionBytes + mermaid.size),
		"secondary close": new AggregateError([first, second], "Sealed tree operations failed", { cause: first }),
	};
	expect(failure).toStrictEqual(expected[kind]);
	const failures: readonly unknown[] = failure instanceof AggregateError ? failure.errors : [failure];
	const causes = failures.flatMap((item) => (item instanceof OfflineLibraryAssetError ? [item.cause] : []));
	const expectedCauses = { open: [primary], limit: [], "secondary close": [primary, secondary] }[kind];
	expect(causes.map((cause, index) => cause === expectedCauses[index])).toStrictEqual(expectedCauses.map(() => true));
	expect(failure instanceof AggregateError ? failure.cause === failures[0] : true).toBe(true);
	expect({
		active: active(),
		maximum,
		descriptors: handles.map((handle) => handle.fd),
		opened: handles.length,
	}).toStrictEqual({
		active: 0,
		maximum: kind === "limit" ? 4 : 3,
		descriptors: handles.map(() => -1),
		opened: kind === "limit" ? 5 : 4,
	});
}

describe("the offline library catalogue", () => {
	afterEach(async () => {
		await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
		directories.length = 0;
	});

	it("provides the renderer entrypoint seam", async () => {
		const catalogue = await loadOfflineLibraries();
		expect(catalogue.entrypoints).toStrictEqual({
			mermaid: "mermaid/mermaid.min.js",
			chartjs: "chartjs/chart.min.js",
			d3: "d3/d3.min.js",
			highlight: "highlight/highlight.min.js",
			highlightLightCss: "highlight/github.min.css",
			highlightDarkCss: "highlight/github-dark.min.css",
			katex: "katex/katex.min.js",
			katexCss: "katex/katex.min.css",
		});
	});

	it("loads complete owned assets and local font URLs with repeatable inventory digests", async () => {
		const catalogue = await loadOfflineLibraries();
		const again = await loadOfflineLibraries();
		const files = catalogue.files.readFiles();
		const paths = files.map(({ info }) => info.path);
		const css = files.find(({ info }) => info.path === catalogue.entrypoints.katexCss);
		const urls = [...new TextDecoder().decode(css?.data).matchAll(/url\((?<path>[^)]+)\)/gu)].map(
			(match) => match.groups?.["path"],
		);
		expect({
			entrypointsPresent: Object.values(catalogue.entrypoints).every((path) => paths.includes(path)),
			fontUrls: urls.length,
			fontClosure: urls.every((url) => paths.includes(`katex/${url}`)),
			fonts: paths.filter((path) => path.startsWith("katex/fonts/")).length,
			files: files.length,
			withinDefaultBytes: catalogue.files.totalBytes < 16 * 1024 * 1024,
		}).toStrictEqual({
			entrypointsPresent: true,
			fontUrls: 60,
			fontClosure: true,
			fonts: 60,
			files: 69,
			withinDefaultBytes: true,
		});
		expect(parseCaptureInventory(catalogue.files.inventory)).toStrictEqual(
			parseCaptureInventory(again.files.inventory),
		);
	});

	it("includes upstream JavaScript notices and every shipped font family's embedded OFL records", async () => {
		const catalogue = await loadOfflineLibraries();
		const files = catalogue.files.readFiles();
		const notices = new TextDecoder().decode(files.find(({ info }) => info.path === "NOTICES.txt")?.data);
		const required = [
			"mermaid@11.17.2",
			"chart.js@4.6.1",
			"d3@7.9.2",
			"@highlightjs/cdn-assets@11.11.2",
			"katex@0.16.47",
			"Design Science",
			"Reserved Font Name KaTeX_Main",
			"SIL OPEN FONT LICENSE Version 1.1",
			"dompurify@",
			"fastdom@",
			"Copyright (c) 2016 Wilson Page",
		];
		expect(required.filter((notice) => !notices.includes(notice))).toStrictEqual([]);
		const fontFamilies = files
			.filter(({ info }) => info.path.endsWith(".ttf"))
			.map(({ info }) => info.path.replace(/\.ttf$/u, ".{ttf,woff,woff2}"));
		expect(fontFamilies.filter((family) => !notices.includes(family))).toStrictEqual([]);
		expect(notices.match(/with Reserved Font Name /gu)).toHaveLength(20);
	});

	it("includes exact-version embedded licences, copyrights and third-party notices", async () => {
		const catalogue = await loadOfflineLibraries();
		const files = catalogue.files.readFiles();
		const notices = new TextDecoder().decode(files.find(({ info }) => info.path === "NOTICES.txt")?.data);
		const required = [
			"===== js-yaml@4.3.0 =====",
			"===== langium@4.2.1 =====",
			"Copyright 2021 TypeFox GmbH",
			"===== chevrotain@11.1.2 =====",
			"===== @chevrotain/gast@11.1.2 =====",
			"===== @chevrotain/regexp-to-ast@11.1.2 =====",
			"===== @chevrotain/utils@11.1.2 =====",
			"===== chevrotain-allstar@0.3.1 =====",
			"Copyright 2022 TypeFox GmbH",
			"===== vscode-jsonrpc@8.2.0 =====",
			"===== vscode-languageserver-protocol@3.17.5 =====",
			"===== vscode-languageserver-textdocument@1.0.12 =====",
			"===== vscode-languageserver-types@3.17.5 =====",
			"===== vscode-uri@3.1.0 =====",
			"===== lodash-es@4.17.23 =====",
			"===== path-browserify@1.0.1 =====",
			"Copyright Joyent, Inc. and other Node contributors.",
			"Source Code Compliance Team",
			"===== fmin@0.0.4 =====",
			"Copyright 2016, Ben Frederickson",
			"===== heap@0.2.7 =====",
			"===== gl-matrix@3.4.3 =====",
			"===== @babel/helpers@7.29.10 =====",
			"Copyright (c) 2014-present, Facebook, Inc.",
		];
		expect(required.filter((notice) => !notices.includes(notice))).toStrictEqual([]);
		const embedded = await readFile(
			new URL("../../resources/offline-libraries/embedded-NOTICES.txt", import.meta.url),
			"utf8",
		);
		expect(notices).toContain(embedded);
	});

	it("parses standalone scripts without external or relative module imports", async () => {
		const catalogue = await loadOfflineLibraries();
		const paths = Object.values(catalogue.entrypoints).filter((path) => path.endsWith(".js"));
		const results = await Promise.all(
			paths.map(async (path) => {
				const result = await build({
					stdin: { contents: await readFile(new URL(path, packagedAssets), "utf8"), sourcefile: path, loader: "js" },
					bundle: true,
					write: false,
					metafile: true,
					platform: "browser",
				});
				return {
					inputs: Object.keys(result.metafile.inputs).length,
					imports: Object.values(result.metafile.inputs).flatMap((input) => input.imports),
				};
			}),
		);
		expect(results).toStrictEqual(paths.map(() => ({ inputs: 1, imports: [] })));
	});

	it("installs and reopens the actual catalogue with default bundle and descriptor limits", async () => {
		const catalogue = await loadOfflineLibraries();
		const root = await StoreRoot.open(join(await temporary(), "store"));
		try {
			const info = await root.run(async (scope) => {
				const bundles = new LibraryBundles(root);
				const installed = libraryBundleInfo(await bundles.ensure(catalogue.files, scope));
				expect(libraryBundleInfo(await bundles.open(installed.id, scope))).toStrictEqual(installed);
				return installed;
			});
			const descriptor = await readFile(join(root.paths.libraries, info.id, "sealed.json"));
			expect(descriptor.byteLength).toBeLessThan(1_048_576);
			await writeFile(join(root.paths.libraries, info.id, "files", catalogue.entrypoints.mermaid), "corrupt");
			await expect(root.run((scope) => new LibraryBundles(root).open(info.id, scope))).rejects.toBeInstanceOf(
				TreeVerificationError,
			);
		} finally {
			await root.close();
		}
	});

	it.each(["mermaid/mermaid.min.js", "katex/fonts/KaTeX_Main-Regular.woff2", "NOTICES.txt"])(
		"reports a missing packaged %s with its actual filesystem cause",
		async (path) => {
			const directory = await temporary();
			await cp(packagedAssets, directory, { recursive: true });
			await rm(join(directory, path));
			await expect(loadOfflineLibraries({ directory })).rejects.toMatchObject({
				name: "OfflineLibraryAssetError",
				path: join(directory, path),
				cause: { code: "ENOENT" },
			});
		},
	);

	it.each(["", "body { background: url(https://example.com/font.woff2) }"])(
		"rejects corrupt or nonlocal maths CSS: %s",
		async (css) => {
			const directory = await temporary();
			await cp(packagedAssets, directory, { recursive: true });
			await writeFile(join(directory, "katex/katex.min.css"), css);
			await expect(loadOfflineLibraries({ directory })).rejects.toBeInstanceOf(OfflineLibraryAssetError);
			await expect(loadOfflineLibraries({ directory })).rejects.toMatchObject({
				cause: { name: "InputValidationError" },
			});
		},
	);

	it.each(["katex/katex.min.css", "mermaid/mermaid.min.js"])(
		"rejects a writerless FIFO asset without blocking: %s",
		async (relative) => {
			const directory = await realpath(await temporary());
			await cp(packagedAssets, directory, { recursive: true });
			const path = join(directory, relative);
			await rm(path);
			const fifo = createTestProcess(() => spawn("mkfifo", [path]));
			await expect(exitInfo(fifo)).resolves.toStrictEqual({ code: 0, signal: undefined });
			// Blocking FIFO opens occupy libuv threads even after a test timeout; isolate the real loader.
			const child = createTestProcess(() =>
				spawn(process.execPath, [
					fileURLToPath(new URL("catalogue-fifo-child.ts", import.meta.url)),
					directory,
					relative,
				]),
			);
			const exited = exitInfo(child);
			try {
				const [exit, stdout, stderr] = await Promise.all([exited, text(child.stdout), text(child.stderr)]);
				expect({ exit, stdout, stderr }).toStrictEqual({
					exit: { code: 0, signal: undefined },
					stdout: `${JSON.stringify({ name: "OfflineLibraryAssetError", path, cause: "InputValidationError" })}\n`,
					stderr: "",
				});
			} finally {
				child.kill("SIGKILL");
				await exited;
			}
		},
	);

	it.each<CatalogueFailure>(["open", "limit", "secondary close"])(
		"drains real sibling handles before returning %s failures",
		assertDrainedCatalogueFailure,
	);

	it("enforces file and byte limits without widening storage defaults", async () => {
		await expect(loadOfflineLibraries({ limits: { files: 1, versionBytes: 16 * 1024 * 1024 } })).rejects.toBeInstanceOf(
			InputLimitError,
		);
		await expect(loadOfflineLibraries({ limits: { files: 200, versionBytes: 1 } })).rejects.toBeInstanceOf(
			InputLimitError,
		);
	});
});
