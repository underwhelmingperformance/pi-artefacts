import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { testEnvironment } from "./test-profile.ts";

describe("test process isolation", () => {
	it("redirects profile reads and writes and excludes inherited application settings", async () => {
		await using user = await mkdtempDisposable(join(tmpdir(), "user-"));
		await using profile = await mkdtempDisposable(join(tmpdir(), "profile-"));
		const existing = join(user.path, "settings.json");
		await writeFile(existing, "personal");
		const environment = testEnvironment(profile.path, {
			PATH: "/bin",
			HOME: user.path,
			PI_CODING_AGENT_DIR: user.path,
			XDG_DATA_HOME: user.path,
			XDG_CONFIG_HOME: user.path,
			SSH_AUTH_SOCK: join(user.path, "socket"),
			OPENAI_API_KEY: "synthetic",
			NODE_OPTIONS: "--inspect",
		});
		expect(environment).toStrictEqual({
			PATH: "/bin",
			HOME: profile.path,
			PI_CODING_AGENT_DIR: join(profile.path, "agent"),
			PI_OFFLINE: "1",
			XDG_CONFIG_HOME: join(profile.path, "config"),
			XDG_DATA_HOME: join(profile.path, "data"),
			XDG_CACHE_HOME: join(profile.path, "cache"),
			XDG_STATE_HOME: join(profile.path, "state"),
			XDG_RUNTIME_DIR: profile.path,
		});
		const settings = join(environment.HOME, "settings.json");
		await expect(readFile(settings)).rejects.toMatchObject({ code: "ENOENT" });
		await writeFile(settings, "temporary");
		await expect(readFile(existing, "utf8")).resolves.toBe("personal");
	});
});
