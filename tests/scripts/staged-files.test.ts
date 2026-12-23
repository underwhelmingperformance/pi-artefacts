import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createTestProcess } from "../harness/process.ts";

async function git(cwd: string, ...args: readonly string[]): Promise<void> {
	const env = {
		HOME: cwd,
		PATH: [join(cwd, "bin"), process.env["PATH"]].join(delimiter),
		TMPDIR: cwd,
		GIT_CONFIG_NOSYSTEM: "1",
		COREPACK_ENABLE_NETWORK: "0",
	};

	const child = createTestProcess(() => spawn("git", args, { cwd, env }));
	const [status, stderr] = await Promise.all([once(child, "close"), text(child.stderr)]);
	if (status[0] !== 0) {
		throw new Error(stderr);
	}
}

describe("pre-commit", () => {
	it.each([
		{ files: [], checks: "" },
		{
			files: [".github/workflows/check.yml"],
			checks:
				"actionlint .github/workflows/check.yml\nzizmor --offline --persona pedantic .github/workflows/check.yml\n",
		},
	])("checks only the staged revision with additional files $files", async ({ files, checks }) => {
		await using directory = await mkdtempDisposable(join(tmpdir(), "staged files "));
		const cwd = directory.path;
		const hooks = fileURLToPath(new URL("../../.githooks", import.meta.url));
		const pnpm = process.env["npm_execpath"];
		assert.ok(pnpm !== undefined, "Run the hook test through the pinned pnpm executable");
		await mkdir(join(cwd, "bin"));
		await symlink(pnpm, join(cwd, "bin", "pnpm"));
		const runner = fileURLToPath(new URL("../../nix/check-staged.sh", import.meta.url));
		await symlink(runner, join(cwd, "bin", "nix"));
		const log = join(cwd, "checks");
		await writeFile(log, "");
		await Promise.all(
			["actionlint", "zizmor"].map((tool) =>
				writeFile(join(cwd, "bin", tool), `#!/bin/sh\necho ${tool} "$@" >> "$HOME/checks"\n`, { mode: 0o755 }),
			),
		);
		await git(cwd, "init", "--quiet");
		await mkdir(join(cwd, "node_modules"));
		await writeFile(join(cwd, "node_modules", "stale"), "obsolete");
		await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
		await writeFile(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
		await mkdir(join(cwd, ".github/workflows"), { recursive: true });
		await writeFile(join(cwd, ".github/workflows/other.yml"), "name: existing");
		await git(cwd, "add", "package.json", "pnpm-lock.yaml", ".github/workflows/other.yml");
		await git(
			cwd,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.org",
			"commit",
			"--no-gpg-sign",
			"-m",
			"Initial",
		);
		await mkdir(join(cwd, "scripts"));
		const prose = join(cwd, "README.md");
		const result = join(cwd, "checked.md");
		await writeFile(
			join(cwd, "scripts/check-staged.ts"),
			`import { existsSync } from "node:fs";
			import { readFile, writeFile } from "node:fs/promises";
			import { text } from "node:stream/consumers";
			if (existsSync("node_modules/stale")) throw new Error("Stale dependencies");
			await writeFile(${JSON.stringify(result)}, (await readFile("README.md", "utf8")) + await text(process.stdin));`,
		);
		await Promise.all(files.map((file) => writeFile(join(cwd, file), "name: check")));
		await writeFile(prose, "staged");
		await git(cwd, "add", "scripts/check-staged.ts", "README.md", ...files);
		await writeFile(prose, "unstaged");
		await git(cwd, "-c", `core.hooksPath=${hooks}`, "hook", "run", "pre-commit");

		await expect(
			Promise.all([readFile(result, "utf8"), readFile(prose, "utf8"), readFile(log, "utf8")]),
		).resolves.toStrictEqual(["stagedA\0README.md\0A\0scripts/check-staged.ts\0", "unstaged", checks]);
	});
});
