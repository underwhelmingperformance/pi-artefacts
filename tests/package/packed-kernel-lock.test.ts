import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createTestProcess } from "../harness/process.ts";

async function execute(
	command: string,
	args: readonly string[],
	options: { readonly cwd?: string; readonly env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<{ stdout: string; stderr: string }> {
	const child = createTestProcess(() => spawn(command, args, options));
	const exited: Promise<readonly unknown[]> = once(child, "close");
	const [status, stdout, stderr] = await Promise.all([exited, text(child.stdout), text(child.stderr)]);
	const [code] = status;
	if (code !== 0) {
		throw new Error(`${command} exited with ${String(code)}\n${stdout}\n${stderr}`);
	}
	return { stdout, stderr };
}

function runningPnpm(): string {
	// The pinned pnpm 12 exports its running native executable, not the Corepack shim.
	const executable = process.env["npm_execpath"];
	if (executable === undefined || executable === "") {
		throw new Error("Run the packed test through the pinned pnpm executable");
	}
	return executable;
}

const repository = fileURLToPath(new URL("../../", import.meta.url));

describe("packed kernel locks", () => {
	it("loads production-installed storage primitives offline with an empty Corepack cache", async () => {
		const temporary = await mkdtemp(join(tmpdir(), "artefacts-packed-"));
		const directory = await realpath(temporary);
		const corepackHome = join(directory, "corepack");
		const environment = {
			...process.env,
			COREPACK_HOME: corepackHome,
			COREPACK_ENABLE_NETWORK: "0",
			NODE_PATH: "",
			NODE_OPTIONS: "",
			PI_PACKAGE_DIR: "",
		};
		try {
			const pnpm = runningPnpm();
			await mkdir(corepackHome);
			const version = await execute(pnpm, ["--version"], { cwd: repository, env: environment });
			expect({ stdout: version.stdout.trim(), stderr: version.stderr }).toStrictEqual({
				stdout: "12.11.2",
				stderr: "",
			});
			const archives = join(directory, "archives");
			const unpacked = join(directory, "unpacked");
			const storage = join(directory, "storage");
			await Promise.all([mkdir(archives), mkdir(unpacked), mkdir(storage)]);
			// The pretest build owns output; packing here must not rebuild beneath parallel asset readers.
			await execute(pnpm, ["--config.ignore-scripts=true", "pack", "--pack-destination", archives], {
				cwd: repository,
				env: environment,
			});
			const tarballs = await readdir(archives);
			expect(tarballs).toStrictEqual(["pi-artefacts-0.0.0.tgz"]);
			const inventory = await execute("tar", ["-tzf", join(archives, "pi-artefacts-0.0.0.tgz")]);
			const entries = inventory.stdout.trim().split("\n");
			const entryMatcher: unknown = expect.stringMatching(
				/^package\/(?:src\/.+|resources\/skills\/artefacts-authoring\/SKILL\.md|dist\/(?:offline-libraries|node)\/.+|package\.json|README\.md|CHANGELOG\.md|LICENSE)$/u,
			);
			await execute("tar", ["-xzf", join(archives, "pi-artefacts-0.0.0.tgz"), "-C", unpacked]);
			const packaged = join(unpacked, "package");
			const packedManifest: unknown = JSON.parse(await readFile(join(packaged, "package.json"), "utf8"));
			const manifestMatcher: unknown = expect.objectContaining({
				pi: {
					extensions: ["./src/extension.ts"],
					skills: ["./resources/skills/artefacts-authoring"],
					prompts: [],
					themes: [],
				},
			});
			expect({
				entries,
				skillEntries: entries.filter((entry) => entry.startsWith("package/resources/")),
				changelogEntries: entries.filter((entry) => entry === "package/CHANGELOG.md"),
				manifest: packedManifest,
			}).toStrictEqual({
				entries: entries.map(() => entryMatcher),
				skillEntries: ["package/resources/skills/artefacts-authoring/SKILL.md"],
				changelogEntries: ["package/CHANGELOG.md"],
				manifest: manifestMatcher,
			});
			const driverDirectory = join(packaged, "tests", "package");
			await mkdir(driverDirectory, { recursive: true });
			await Promise.all(
				[
					"kernel-lock-smoke.ts",
					"sealed-captures-smoke.ts",
					"version-envelopes-smoke.ts",
					"library-bundles-smoke.ts",
					"retained-references-smoke.ts",
					"publications-smoke.ts",
					"authoring-smoke.ts",
					"render-smoke.ts",
				].map((file) => copyFile(join(repository, "tests", "package", file), join(driverDirectory, file))),
			);
			// The repository lockfile is the frozen install fixture; pnpm omits it from the tarball.
			await copyFile(join(repository, "pnpm-lock.yaml"), join(packaged, "pnpm-lock.yaml"));
			const preparedStore = await execute(pnpm, ["store", "path"], {
				cwd: repository,
				env: environment,
			});
			const store = dirname(preparedStore.stdout.trim());
			await execute(
				pnpm,
				["install", "--prod", "--offline", "--frozen-lockfile", "--ignore-scripts", "--store-dir", store],
				{ cwd: packaged, env: environment },
			);
			const installed = await readdir(join(packaged, "node_modules"));
			// Direct storage drivers use Node's TypeScript support outside node_modules.
			const result = await execute(process.execPath, ["tests/package/kernel-lock-smoke.ts", storage], {
				cwd: packaged,
				env: environment,
			});
			expect({
				stdout: result.stdout.trim(),
				stderr: result.stderr,
				corepackCache: await readdir(corepackHome),
				productionDependencies: installed.filter((entry) => !entry.startsWith(".")),
			}).toStrictEqual({
				stdout: JSON.stringify({
					nativeVersion: "1.5.3",
					exclusion: true,
					probes: ["held", "free"],
					strictProbes: ["missing", "held", "free"],
				}),
				stderr: "",
				corepackCache: [],
				productionDependencies: ["fs-native-extensions", "koffi", "p-map", "parse5"],
			});
			const consumer = join(directory, "consumer");
			await mkdir(consumer);
			await Promise.all(
				["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"].map((file) =>
					copyFile(join(repository, "tests", "package", "consumer", file), join(consumer, file)),
				),
			);
			await copyFile(join(repository, "tests/package/offline-library-import-smoke.mjs"), join(consumer, "smoke.mjs"));
			await execute(
				pnpm,
				["install", "--prod", "--offline", "--frozen-lockfile", "--ignore-scripts", "--store-dir", store],
				{
					cwd: consumer,
					env: environment,
				},
			);
			const consumerModules = await readdir(join(consumer, "node_modules"));
			const consumerInstallation = {
				dependencies: consumerModules.filter((entry) => !entry.startsWith(".")),
				independent: (await realpath(join(consumer, "node_modules", "pi-artefacts"))) !== packaged,
			};
			const imported = await execute(process.execPath, ["smoke.mjs", join(storage, "consumer")], {
				cwd: consumer,
				env: environment,
			});
			const extensionFile = "pi-extension-smoke.mts";
			await copyFile(join(repository, "tests/package", extensionFile), join(consumer, extensionFile));
			const extensionDirectory = join(storage, "pi-extension");
			const extension = await execute(
				process.execPath,
				[extensionFile, import.meta.resolve("@earendil-works/pi-coding-agent"), extensionDirectory],
				{
					cwd: consumer,
					env: {
						...environment,
						PI_CODING_AGENT_DIR: join(extensionDirectory, "agent"),
						JITI_FS_CACHE: "false",
					},
				},
			);
			const contractFile = "contract-import-smoke.mts";
			await copyFile(join(repository, "tests/package", contractFile), join(consumer, contractFile));
			await execute(
				process.execPath,
				[
					join(repository, "node_modules/typescript/bin/tsc"),
					"--noEmit",
					"--strict",
					"--exactOptionalPropertyTypes",
					"--module",
					"nodenext",
					"--target",
					"es2025",
					contractFile,
				],
				{ cwd: consumer, env: environment },
			);
			const contract = await execute(process.execPath, [contractFile], { cwd: consumer, env: environment });
			const capture = await execute(process.execPath, ["tests/package/sealed-captures-smoke.ts", storage], {
				cwd: packaged,
				env: environment,
			});
			const envelope = await execute(process.execPath, ["tests/package/version-envelopes-smoke.ts", storage], {
				cwd: packaged,
				env: environment,
			});
			const bundle = await execute(process.execPath, ["tests/package/library-bundles-smoke.ts", storage], {
				cwd: packaged,
				env: environment,
			});
			const references = await execute(process.execPath, ["tests/package/retained-references-smoke.ts", storage], {
				cwd: packaged,
				env: environment,
			});
			const publication = await execute(process.execPath, ["tests/package/publications-smoke.ts", storage], {
				cwd: packaged,
				env: environment,
			});
			const authoring = await execute(process.execPath, ["tests/package/authoring-smoke.ts", storage], {
				cwd: packaged,
				env: environment,
			});
			const render = await execute(process.execPath, ["tests/package/render-smoke.ts"], {
				cwd: packaged,
				env: environment,
			});
			expect({
				consumerInstallation,
				capture,
				envelope,
				bundle,
				references,
				publication,
				authoring,
				imported,
				extension,
				contract,
				render,
				corepackCache: await readdir(corepackHome),
			}).toStrictEqual({
				consumerInstallation: { dependencies: ["pi-artefacts"], independent: true },
				corepackCache: [],
				imported: {
					stdout: `${JSON.stringify({ files: 69, entrypoints: 8, stored: true, reopened: true })}\n`,
					stderr: "",
				},
				extension: {
					stdout: `${JSON.stringify({ packageEntry: true, skill: true, authoring: true, configuration: true, workspace: true, leaseReleased: true })}\n`,
					stderr: "",
				},
				contract: {
					stdout: `${JSON.stringify({ operationRoundTrip: true, discovery: { ok: false, error: { code: "unavailable", message: "No artefact runtime is available.", retryable: true } }, channels: ["pi-artefacts:discover:v1", "pi-artefacts:runtime:v1"], registry: "The branch has no matching registry record." })}\n`,
					stderr: "",
				},
				render: {
					stdout: `${JSON.stringify({ headings: ["Offline"], resources: ["katexCss", "mermaid", "highlightLightCss", "highlightDarkCss"], maths: true, mermaid: true, explicitHtml: true })}\n`,
					stderr: "",
				},
				publication: {
					stdout: `${JSON.stringify({ version: 1, source: "offline publication", replay: true, captureIndependent: true, activeBranchProjection: true, bindingOperationReads: ["create", "reference", "copy", "private-copy", "checkout", "publish", "draft-publish"], create: { entryFile: "index.html", feedback: "consumer", replay: true }, attachment: { entryFile: "index.html", feedback: "consumer", selectedVersion: 1, replay: true, edited: true }, checkout: { selectedVersion: 1, fixedRoute: true, independentDraft: true, replay: true }, copy: { unpublished: true, independentLineage: true, replay: true, edited: true }, draftCopy: { unpublished: true, sourceUnchanged: true, replay: true, edited: true }, drafts: { entryFile: "index.html", source: "offline draft", clonedVersion: 1 } })}\n`,
					stderr: "",
				},
				authoring: {
					stdout: `${JSON.stringify({ create: true, reference: true, copy: true, replay: true, unrecorded: true, reconcile: true, leaseReleased: true })}\n`,
					stderr: "",
				},
				capture: { stdout: `${JSON.stringify({ paths: ["café/binary", "empty"], totalBytes: 3 })}\n`, stderr: "" },
				references: {
					stdout: `${JSON.stringify({ kinds: ["operation", "history"], historyCoverage: "unknown", tombstones: 1, activeUses: { used: "offline", reaped: 1 } })}\n`,
					stderr: "",
				},
				bundle: {
					stdout: `${JSON.stringify({ paths: ["café/binary", "empty", "sealed.json"], totalBytes: 19 })}\n`,
					stderr: "",
				},
				envelope: {
					stdout: `${JSON.stringify({ names: ["files", "installed.json", "intent.json"], files: ["café/binary", "empty", "intent.json"], totalBytes: 11 })}\n`,
					stderr: "",
				},
			});
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
	});
});
