import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { createDarwinChromiumGroupObservation } from "../../src/server/chromium-group-observation.ts";
import { spawnDarwinOwnedChromium } from "../../src/server/darwin-owned-chromium.ts";
import { createTestProcess } from "../harness/process.ts";

async function executableFixture(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "pi-native-chromium-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const executable = join(root, "owner-fixture");
	const compiler = createTestProcess(() =>
		spawn(process.env["CC"] ?? "cc", [
			"-std=c11",
			"-Wall",
			"-Wextra",
			"-Werror",
			fileURLToPath(new URL("darwin-owned-chromium.c", import.meta.url)),
			"-o",
			executable,
		]),
	);
	const result = once(compiler, "close");
	const errors = text(compiler.stderr);
	const completed: readonly unknown[] = await result;
	const [code, signal] = completed;
	expect({ code, signal: signal ?? undefined, errors: await errors }).toStrictEqual({
		code: 0,
		signal: undefined,
		errors: "",
	});
	return executable;
}

function readIdentity(line: string | undefined): {
	readonly leader: number;
	readonly descendant: number;
	readonly group: number;
	readonly session: number;
	readonly extraFds: number;
} {
	const value: unknown = JSON.parse(line ?? "");
	if (
		value === null ||
		typeof value !== "object" ||
		!("leader" in value) ||
		typeof value.leader !== "number" ||
		!("descendant" in value) ||
		typeof value.descendant !== "number" ||
		!("group" in value) ||
		typeof value.group !== "number" ||
		!("session" in value) ||
		typeof value.session !== "number" ||
		!("extraFds" in value) ||
		typeof value.extraFds !== "number"
	) {
		throw new TypeError("Expected native fixture identity");
	}
	return {
		leader: value.leader,
		descendant: value.descendant,
		group: value.group,
		session: value.session,
		extraFds: value.extraFds,
	};
}

describe.runIf(process.platform === "darwin" && process.arch === "arm64")(
	"native Darwin retained Chromium owner",
	() => {
		it("retains an exited leader across a normal libuv child and drains its surviving descendant before reaping", async () => {
			const executable = await executableFixture();
			const sentinel = await open(executable, "r");
			onTestFinished(() => sentinel.close());
			const owned = spawnDarwinOwnedChromium(executable, ["leader"], { PATH: "/usr/bin:/bin" });
			onTestFinished(owned.terminateAndDrain);
			const lines = createInterface({ input: owned.output })[Symbol.asyncIterator]();
			owned.input.write("X");
			const line = await lines.next();
			const identity = readIdentity(line.value);
			const observation = createDarwinChromiumGroupObservation();
			await expect(owned.exited).resolves.toStrictEqual({ code: 37, signal: undefined });
			expect(identity).toStrictEqual({
				leader: identity.leader,
				descendant: identity.descendant,
				group: identity.leader,
				session: identity.leader,
				extraFds: 0,
			});
			await expect(observation.hasLiveMembers(identity.leader)).resolves.toBe(true);
			// Libuv must consume only its registered child, leaving the private native leader waitable.
			const publicChild = createTestProcess(() =>
				spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" }),
			);
			await once(publicChild, "close");
			const closing = owned.terminateAndDrain();
			expect(owned.terminateAndDrain()).toBe(closing);
			await closing;
			await owned.streamsClosed;
			expect({ input: owned.input.destroyed, output: owned.output.destroyed }).toStrictEqual({
				input: true,
				output: true,
			});
		});

		it("reports a direct positive spawn error and drains both streams without a child", async () => {
			const root = await mkdtemp(join(tmpdir(), "pi-missing-native-chromium-"));
			onTestFinished(() => rm(root, { recursive: true, force: true }));
			const owned = spawnDarwinOwnedChromium(join(root, "missing"), [], {});
			onTestFinished(owned.terminateAndDrain);
			await expect(owned.exited).rejects.toMatchObject({
				name: "ChromiumUnavailableError",
				cause: { syscall: "posix_spawn", code: "ENOENT" },
			});
			await owned.terminateAndDrain();
			await owned.streamsClosed;
			expect({ input: owned.input.destroyed, output: owned.output.destroyed }).toStrictEqual({
				input: true,
				output: true,
			});
		});

		it.each([
			{ executable: "relative", args: [], environment: {} },
			{ executable: "/invalid\0path", args: [], environment: {} },
			{ executable: "/invalid", args: ["bad\0argument"], environment: {} },
			{ executable: "/invalid", args: [], environment: { "A=B": "value" } },
			{ executable: "/invalid", args: [], environment: { A: "bad\0value" } },
		])(
			"rejects malformed native input before spawning: $executable $args $environment",
			({ executable, args, environment }) => {
				expect(() => spawnDarwinOwnedChromium(executable, args, environment)).toThrow(TypeError);
			},
		);
	},
);
