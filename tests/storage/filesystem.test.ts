import { mkdtemp, open, rename, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { UnsupportedFilesystemError } from "../../src/storage/errors.ts";
import { admitLocalFilesystem, linuxMountFilesystem, probeFilesystem } from "../../src/storage/filesystem.ts";
import { storageIoFailure } from "./kernel-lock-fixtures.ts";

describe("local filesystem admission", () => {
	it.each([
		["/store", "ext4"],
		["/store/nested", "nfs"],
		["/store/nested-two", "ext4"],
		["/store/with space/child", "tmpfs"],
		["/elsewhere", "xfs"],
	])("identifies Linux mount boundaries and escaped paths for %s", (directory, filesystem) => {
		const mounts = [
			"1 0 8:1 / / rw - xfs /dev/root rw",
			"2 1 8:2 / /store rw - ext4 /dev/local rw",
			"3 2 0:1 / /store/nested rw - nfs server:/remote rw",
			String.raw`4 2 0:2 / /store/with\040space rw - tmpfs tmpfs rw`,
		].join("\n");
		expect(linuxMountFilesystem(mounts, directory)).toBe(filesystem);
	});

	it("fails closed for malformed or ambiguous Linux mount records", () => {
		expect([
			linuxMountFilesystem("malformed", "/store"),
			linuxMountFilesystem("1 0 8:1 / / rw - ext4 /dev/local rw\n2 0 8:2 / / rw - ext3 /dev/other rw", "/"),
		]).toStrictEqual(["unknown", "unknown"]);
	});

	it("retains probe failures as typed causes", async () => {
		const cause = new Error("Probe failed");
		const error = await storageIoFailure(admitLocalFilesystem(tmpdir(), () => Promise.reject(cause)));
		expect(error.cause).toBe(cause);
		expect(error.path).toBe(tmpdir());
	});

	it.each([
		["darwin", "apfs"],
		["darwin", "hfs"],
		["linux", "ext4"],
		["linux", "xfs"],
		["linux", "btrfs"],
		["linux", "tmpfs"],
	])("admits %s %s", async (platform, filesystem) => {
		const profile = { platform, filesystem };
		await expect(admitLocalFilesystem(tmpdir(), () => Promise.resolve(profile))).resolves.toStrictEqual(profile);
	});

	it.each([
		["darwin", "nfs"],
		["linux", "nfs"],
		["linux", "cifs"],
		["linux", "fuse"],
		["linux", "overlay"],
		["linux", "ext3"],
		["linux", "unknown"],
		["win32", "tmpfs"],
	])("rejects %s %s", async (platform, filesystem) => {
		await expect(
			admitLocalFilesystem(tmpdir(), () => Promise.resolve({ platform, filesystem })),
		).rejects.toBeInstanceOf(UnsupportedFilesystemError);
	});

	it("admits the actual host and preserves complete files across replacement", async () => {
		const directory = await mkdtemp(join(tmpdir(), "artefacts-filesystem-"));
		try {
			await expect(admitLocalFilesystem(directory)).resolves.toStrictEqual(await probeFilesystem(directory));
			const target = join(directory, "target");
			const staged = join(directory, "staged");
			await writeFile(target, "old");
			const reader = await open(target, "r");
			await writeFile(staged, "new");
			await rename(staged, target);
			try {
				expect([await reader.readFile("utf8"), await readFile(target, "utf8")]).toStrictEqual(["old", "new"]);
			} finally {
				await reader.close();
			}
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
