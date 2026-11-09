import { execFile } from "node:child_process";
import { tmpdir } from "node:os";

import { describe, expect, it, vi } from "vitest";

import { admitLocalFilesystem } from "../../src/storage/filesystem.ts";

vi.mock(import("node:child_process"));
vi.mocked(execFile).mockImplementation(() => {
	throw new Error("Filesystem admission must not execute an OS utility");
});

const supportedProfiles = new Set([
	"darwin:apfs",
	"darwin:hfs",
	"linux:ext4",
	"linux:xfs",
	"linux:btrfs",
	"linux:tmpfs",
]);

describe("native filesystem admission", () => {
	it("admits the supported host without executing an OS utility", async () => {
		const profile = await admitLocalFilesystem(tmpdir());
		expect({
			platform: profile.platform,
			supported: supportedProfiles.has(`${profile.platform}:${profile.filesystem}`),
		}).toStrictEqual({
			platform: process.platform,
			supported: true,
		});
	});
});
