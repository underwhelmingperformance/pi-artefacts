import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";

function isBackupRenameModule(
	value: unknown,
): value is { readonly nodeAppDataBackupRename: (stage: string, destination: string) => unknown } {
	return (
		typeof value === "object" &&
		value !== null &&
		"nodeAppDataBackupRename" in value &&
		typeof value.nodeAppDataBackupRename === "function"
	);
}

const manifest = import.meta.resolve("pi-artefacts/package.json");
const adapter: unknown = await import(new URL("dist/node/storage/app-data-backup-rename.js", manifest).href);
assert.ok(isBackupRenameModule(adapter));
const { nodeAppDataBackupRename } = adapter;

const [storage] = process.argv.slice(2);
assert.ok(storage !== undefined && storage !== "");
const directory = join(storage, "backup-rename");
await mkdir(directory, { mode: 0o700 });
const stage = join(directory, ".stage");
const destination = join(directory, "backup.json");
const original = JSON.stringify({ documents: [{ key: "first", revision: 1, value: "complete ✓" }] });
await writeFile(stage, original, { mode: 0o600, flag: "wx" });
const staged = await lstat(stage, { bigint: true });

assert.equal(nodeAppDataBackupRename(stage, destination), undefined);
assert.deepEqual(await readdir(directory), ["backup.json"]);
assert.equal(await readFile(destination, "utf8"), original);
const installed = await lstat(destination, { bigint: true });
assert.deepEqual({ device: installed.dev, inode: installed.ino }, { device: staged.dev, inode: staged.ino });

const competing = JSON.stringify({ documents: [{ key: "second", revision: 1, value: "different" }] });
await writeFile(stage, competing, { mode: 0o600, flag: "wx" });
assert.throws(
	() => {
		nodeAppDataBackupRename(stage, destination);
	},
	{ name: "NativeSyscallError", code: "EEXIST", errno: constants.errno.EEXIST },
);
const collisionEntries = await readdir(directory);
assert.deepEqual(collisionEntries.toSorted(), [".stage", "backup.json"]);
assert.equal(await readFile(stage, "utf8"), competing);
assert.equal(await readFile(destination, "utf8"), original);
const after = await lstat(destination, { bigint: true });
assert.deepEqual({ device: after.dev, inode: after.ino }, { device: installed.dev, inode: installed.ino });

console.log(JSON.stringify({ synchronous: true, installed: true, collisionPreserved: true }));
