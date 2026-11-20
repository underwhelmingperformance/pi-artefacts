import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it, onTestFinished } from "vitest";

import { createDarwinChromiumGroupObservation } from "../../src/server/chromium-group-observation.ts";
import { createTestProcess } from "../harness/process.ts";

async function exitResult(child: ReadonlyDeep<ChildProcess>) {
	const closed: readonly unknown[] = await once(child, "close");
	return { code: closed[0], signal: closed[1] ?? undefined };
}

async function nativeFixture() {
	const directory = await mkdtemp(join(tmpdir(), "pi-artefacts-terminal-group-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const executable = join(directory, "terminal-group");
	const source = fileURLToPath(new URL("chromium-terminal-group.c", import.meta.url));
	const compiler = createTestProcess(() =>
		spawn(process.env["CC"] ?? "cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", source, "-o", executable]),
	);
	const compiled = exitResult(compiler);
	const [result, errors] = await Promise.all([compiled, text(compiler.stderr)]);
	if (result.code !== 0 || errors !== "") {
		throw new Error(`Could not compile terminal-group fixture: ${JSON.stringify({ result, errors })}`);
	}
	const fixture = createTestProcess(() => spawn(executable));
	const closed = exitResult(fixture);
	onTestFinished(async () => {
		fixture.stdin.end("xr");
		await closed;
	});
	const lines = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]();
	const identity = await lines.next();
	const groupId = Number(identity.value);
	if (!Number.isSafeInteger(groupId) || groupId <= 0) {
		throw new TypeError("The native fixture did not report its group identity");
	}
	return { fixture, closed, lines, groupId };
}

function groupExists(groupId: number): boolean {
	try {
		process.kill(-groupId, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EPERM") {
			return true;
		}
		throw error;
	}
}

describe.runIf(process.platform === "darwin")("native Darwin Chromium group observation", () => {
	it("observes live then terminal-only groups without requiring their parent's reaping", async () => {
		const { fixture, closed, lines, groupId } = await nativeFixture();
		const observation = createDarwinChromiumGroupObservation();
		await expect(observation.hasLiveMembers(groupId)).resolves.toBe(true);
		fixture.stdin.write("x");
		await expect(lines.next()).resolves.toStrictEqual({ value: "terminal", done: false });
		// The fixture's waitid(WNOWAIT) barrier leaves an unreaped group, with no unrelated init involved.
		expect(groupExists(groupId)).toBe(true);
		await expect(observation.hasLiveMembers(groupId)).resolves.toBe(false);
		fixture.stdin.end("r");
		await expect(closed).resolves.toStrictEqual({ code: 0, signal: undefined });
	});
});
