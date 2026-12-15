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
	it("checks the staged revision of a partially staged file without changing the working copy", async () => {
		await using directory = await mkdtempDisposable(join(tmpdir(), "staged files "));
		const cwd = directory.path;
		const hooks = fileURLToPath(new URL("../../.githooks", import.meta.url));
		const pnpm = process.env["npm_execpath"];
		assert.ok(pnpm !== undefined, "Run the hook test through the pinned pnpm executable");
		await mkdir(join(cwd, "bin"));
		await symlink(pnpm, join(cwd, "bin", "pnpm"));
		await git(cwd, "init", "--quiet");
		await mkdir(join(cwd, "node_modules"));
		await writeFile(join(cwd, "node_modules", "stale"), "obsolete");
		await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
		await writeFile(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
		await git(cwd, "add", "package.json", "pnpm-lock.yaml");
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
			import { copyFile } from "node:fs/promises";
			if (existsSync("node_modules/stale")) throw new Error("Stale dependencies");
			await copyFile("README.md", ${JSON.stringify(result)});`,
		);
		await writeFile(prose, "staged");
		await git(cwd, "add", "scripts/check-staged.ts", "README.md");
		await writeFile(prose, "unstaged");
		await git(cwd, "-c", `core.hooksPath=${hooks}`, "hook", "run", "pre-commit");

		await expect(Promise.all([readFile(result, "utf8"), readFile(prose, "utf8")])).resolves.toStrictEqual([
			"staged",
			"unstaged",
		]);
	});
});
