import assert from "node:assert/strict";
import { copyFile, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { testEnvironment } from "../harness/test-profile.ts";

type Execute = (
	command: string,
	args: readonly string[],
	options: { readonly cwd: string; readonly env: Readonly<NodeJS.ProcessEnv> },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const repository = join(import.meta.dirname, "../..");

function runningPnpm(): string {
	// Pnpm 12 sets npm_execpath to its native executable even when Corepack launched it.
	const executable = process.env["npm_execpath"];
	if (executable === undefined || executable === "") {
		throw new Error("Run the packed test through the pinned pnpm executable");
	}
	return executable;
}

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

export async function installPackedConsumer(scratch: string, execute: Execute) {
	const directory = await realpath(scratch);
	const corepackHome = join(directory, "corepack");
	const environment = {
		...testEnvironment(directory, process.env),
		COREPACK_HOME: corepackHome,
		COREPACK_ENABLE_NETWORK: "0",
		NODE_PATH: "",
		NODE_OPTIONS: "",
		PI_PACKAGE_DIR: "",
	};
	const pnpm = runningPnpm();
	const archives = join(directory, "archives");
	const unpacked = join(directory, "unpacked");
	const consumer = join(directory, "consumer");
	await Promise.all([mkdir(corepackHome), mkdir(archives), mkdir(unpacked), mkdir(consumer)]);
	const version = await execute(pnpm, ["--version"], { cwd: repository, env: environment });
	assert.deepStrictEqual({ stdout: version.stdout.trim(), stderr: version.stderr }, { stdout: "12.11.2", stderr: "" });

	// The pretest build owns output. Rebuilding here would replace files while parallel tests read them.
	await execute(pnpm, ["--config.ignore-scripts=true", "pack", "--pack-destination", archives], {
		cwd: repository,
		env: environment,
	});
	const filename = "pi-artefacts-0.0.0.tgz";
	assert.deepStrictEqual(await readdir(archives), [filename]);
	const archive = join(archives, filename);
	await execute("tar", ["-xzf", archive, "-C", unpacked], { cwd: directory, env: environment });
	const packaged = join(unpacked, "package");
	const store = await installedStore();
	const install = async (cwd: string) => {
		await execute(
			pnpm,
			["install", "--prod", "--offline", "--frozen-lockfile", "--ignore-scripts", "--store-dir", store],
			{ cwd, env: { ...environment, pnpm_config_trust_lockfile: "true" } },
		);
	};
	await Promise.all(
		["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"].map((file) =>
			copyFile(join(import.meta.dirname, "consumer", file), join(consumer, file)),
		),
	);
	await install(consumer);
	const modules = join(consumer, "node_modules");
	const installed = await readdir(modules);
	assert.deepStrictEqual(
		{
			dependencies: installed.filter((entry) => !entry.startsWith(".")),
			independent: (await realpath(join(modules, "pi-artefacts"))) !== packaged,
		},
		{ dependencies: ["pi-artefacts"], independent: true },
	);

	return {
		directory,
		archive,
		packaged,
		consumer,
		environment,
		corepackHome,
		installUnpacked: async () => {
			// Pnpm omits the lockfile from the tarball.
			await copyFile(join(repository, "pnpm-lock.yaml"), join(packaged, "pnpm-lock.yaml"));
			await install(packaged);
		},
	};
}
