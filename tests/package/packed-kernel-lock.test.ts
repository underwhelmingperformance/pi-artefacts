import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	copyFile,
	mkdir,
	mkdtemp,
	mkdtempDisposable,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createTestProcess } from "../harness/process.ts";

async function execute(
	command: string,
	args: readonly string[],
	{
		input,
		privateOutput,
		...options
	}: {
		readonly cwd?: string;
		readonly env?: Readonly<NodeJS.ProcessEnv>;
		readonly input?: string;
		readonly privateOutput?: true;
	} = {},
): Promise<{ stdout: string; stderr: string }> {
	const child = createTestProcess(() => spawn(command, args, options));
	const exited: Promise<readonly unknown[]> = once(child, "close");
	const sent = input === undefined ? undefined : pipeline(Readable.from([input]), child.stdin);
	const [status, stdout, stderr] = await Promise.all([exited, text(child.stdout), text(child.stderr), sent]);
	const [code] = status;
	if (code !== 0) {
		const location = /\bpi-(?:extension|private-review)-smoke\.mts:\d{1,4}:\d{1,4}\b/u.exec(stderr)?.[0];
		const privateFailure =
			location === undefined ? "Private smoke output withheld" : `Private smoke failed at ${location}`;
		const output = privateOutput === true ? `\n${privateFailure}` : `\n${stdout}\n${stderr}`;
		throw new Error(`${command} exited with ${String(code)}${output}`);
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
async function installedStore(): Promise<string> {
	const modules: unknown = JSON.parse(await readFile(join(repository, "node_modules/.modules.yaml"), "utf8"));
	if (
		typeof modules !== "object" ||
		modules === null ||
		!("storeDir" in modules) ||
		typeof modules.storeDir !== "string"
	) {
		throw new Error("Install the locked dependencies with the pinned pnpm before testing the package.");
	}
	return dirname(modules.storeDir);
}

const extensionFile = "pi-extension-smoke.mts";
const privateReviewFile = "pi-private-review-smoke.mts";
const backupRenameFile = "app-data-backup-rename-smoke.mts";
const gioFixture = "desktop-gio-fixture.mjs";
const linux = process.platform === "linux";
const darwin = process.platform === "darwin";
const bootstrapSmokeUrl = "http://127.0.0.1:49152/bootstrap-smoke";

async function executePackedDarwinBootstrap(consumer: string): ReturnType<typeof execute> {
	const bootstrap = join(consumer, "node_modules/pi-artefacts/dist/node/pi/desktop-url-exec.js");
	const fixture = "desktop-bootstrap-fixture.mjs";
	const helper = join(consumer, fixture);
	// Use the packed check's Node; Darwin's stock sandbox does not admit /bin/echo.
	await using interpreterDirectory = /\s/u.test(process.execPath)
		? await mkdtempDisposable("/tmp/artefacts-bootstrap-")
		: undefined;
	const interpreter = interpreterDirectory === undefined ? process.execPath : join(interpreterDirectory.path, "node");
	if (interpreterDirectory !== undefined) {
		await symlink(process.execPath, interpreter);
	}
	const source = await readFile(join(repository, "tests/package", fixture), "utf8");
	await writeFile(helper, `#!${interpreter}\n${source}`, { mode: 0o700 });
	return await execute(process.execPath, [bootstrap], {
		cwd: "/",
		env: {},
		input: JSON.stringify([helper, "-u", bootstrapSmokeUrl, ["PATH=/synthetic/desktop-bootstrap"]]),
	});
}

function executePackedExtension(
	consumer: string,
	directory: string,
	environment: Readonly<NodeJS.ProcessEnv>,
	mode: "normal" | "debug",
	spacedNodeExecutable?: string,
): ReturnType<typeof execute> {
	return execute(
		spacedNodeExecutable ?? process.execPath,
		[
			extensionFile,
			import.meta.resolve("@earendil-works/pi-coding-agent"),
			directory,
			mode,
			...(spacedNodeExecutable === undefined ? [] : [spacedNodeExecutable]),
		],
		{
			cwd: consumer,
			privateOutput: true,
			env: {
				...environment,
				HOME: directory,
				PI_CODING_AGENT_DIR: join(directory, "agent"),
				PI_OFFLINE: "1",
				JITI_FS_CACHE: "false",
				NODE_DEBUG: mode === "debug" ? "cHiLd_PrOcEs*" : "",
				...(linux
					? {
							PATH: `:relative-bin:${join(directory, "workspace", "bin")}:${join(directory, "host-bin")}`,
							XDG_RUNTIME_DIR: directory,
							GIO_EXTRA_MODULES: join(directory, "workspace", "gio-modules"),
							NODE_PATH: join(directory, "workspace", "node_modules"),
						}
					: {}),
			},
		},
	);
}

async function executePackedExtensions(consumer: string, storage: string, environment: Readonly<NodeJS.ProcessEnv>) {
	// A symlink to Node would still report its original path through /proc/self/exe.
	await using nodeDirectory =
		linux && !process.execPath.includes(" ") ? await mkdtempDisposable(join(storage, "packed node-")) : undefined;
	const node = nodeDirectory === undefined ? process.execPath : join(nodeDirectory.path, "node");
	if (nodeDirectory !== undefined) {
		await copyFile(process.execPath, node);
	}
	const normal = await executePackedExtension(
		consumer,
		join(storage, "pi-extension"),
		environment,
		"normal",
		linux ? node : undefined,
	);
	const debug = linux
		? await executePackedExtension(consumer, join(storage, "pi-debug"), environment, "debug")
		: undefined;
	const darwinBootstrap = darwin ? await executePackedDarwinBootstrap(consumer) : undefined;
	return {
		normal: packedExtensionEvidence(normal, linux ? "dispatched" : "linux-only"),
		darwinBootstrap,
		debug: debug === undefined ? undefined : packedExtensionEvidence(debug, "debug-refused"),
	};
}

function packedExtensionEvidence(
	output: { readonly stdout: string; readonly stderr: string },
	desktopHandoff: "dispatched" | "debug-refused" | "linux-only",
) {
	const expected = {
		packageEntry: true,
		skill: true,
		authoring: true,
		gallery: true,
		configuration: true,
		workspace: true,
		leaseReleased: true,
		desktopHandoff,
		privateReview: desktopHandoff === "dispatched" ? "saved-and-closed" : "not-exercised",
	};
	// Either stream can expose private data or a live capability if the smoke test fails.
	return { stdoutMatches: output.stdout === `${JSON.stringify(expected)}\n`, stderrEmpty: output.stderr === "" };
}

const expectedExtensions = {
	normal: { stdoutMatches: true, stderrEmpty: true },
	darwinBootstrap: darwin ? { stdout: `-u ${bootstrapSmokeUrl}\n`, stderr: "stderr retained\n" } : undefined,
	debug: linux ? { stdoutMatches: true, stderrEmpty: true } : undefined,
};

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
			const store = await installedStore();
			const offlineInstall = { ...environment, pnpm_config_trust_lockfile: "true" };
			await execute(
				pnpm,
				["install", "--prod", "--offline", "--frozen-lockfile", "--ignore-scripts", "--store-dir", store],
				{ cwd: packaged, env: offlineInstall },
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
					env: offlineInstall,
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
			await Promise.all(
				[extensionFile, privateReviewFile, backupRenameFile, gioFixture].map((file) =>
					copyFile(join(repository, "tests/package", file), join(consumer, file)),
				),
			);
			const backupRename = await execute(process.execPath, [backupRenameFile, storage], {
				cwd: consumer,
				env: environment,
			});
			const extensions = await executePackedExtensions(consumer, storage, environment);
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
				backupRename,
				extensions,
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
				backupRename: {
					stdout: `${JSON.stringify({ synchronous: true, installed: true, collisionPreserved: true })}\n`,
					stderr: "",
				},
				extensions: expectedExtensions,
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
