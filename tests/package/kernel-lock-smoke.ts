import assert from "node:assert/strict";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

import nativeManifest from "fs-native-extensions/package.json" with { type: "json" };

import { LockTimeoutError } from "../../src/storage/errors.ts";
import { nativeLocks } from "../../src/storage/kernel-lock-native.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { probeExistingRuntimeLease, probeRuntimeLease, RuntimeLease } from "../../src/storage/runtime-lease.ts";

const require = createRequire(import.meta.url);
assert.equal(nativeManifest.version, "1.5.3");
const [directory] = process.argv.slice(2);
if (directory === undefined) {
	throw new TypeError("Expected storage directory");
}
const path = join(directory, "packed.lock");
const locks = new KernelLocks();
const owner = await locks.acquire(path);
const before = await stat(path);
try {
	const independent = await open(path, "r+");
	try {
		assert.equal(nativeLocks.tryLock(independent.fd), false);
	} finally {
		await independent.close();
	}
	assert.equal(await new KernelLocks().probe(path), "held");
	assert.equal(await locks.probeExisting(path), "held");
	await assert.rejects(new KernelLocks().acquire(path, { waitMs: 0 }), LockTimeoutError);
} finally {
	await owner.close();
}
assert.equal(await new KernelLocks().probe(path), "free");
assert.equal(await locks.probeExisting(path), "free");
const after = await stat(path);
assert.deepEqual({ dev: after.dev, ino: after.ino }, { dev: before.dev, ino: before.ino });
const missingId = "9e3c5739-3f65-499d-946d-aee68e57cda2";
const files = await readdir(directory);
assert.equal(await probeExistingRuntimeLease(directory, missingId), "missing");
assert.equal(await probeRuntimeLease(directory, missingId), "free");
assert.deepEqual(await readdir(directory), files);
const lease = await RuntimeLease.open(directory, locks);
try {
	assert.equal(await probeRuntimeLease(directory, lease.id), "held");
	assert.equal(await probeExistingRuntimeLease(directory, lease.id, locks), "held");
} finally {
	await lease.close();
}
assert.equal(await probeRuntimeLease(directory, lease.id), "free");
assert.equal(await probeExistingRuntimeLease(directory, lease.id), "free");
const licence = await readFile("src/storage/kernel-lock.LICENSE", "utf8");
const notice = await readFile("src/storage/kernel-lock.NOTICE", "utf8");
assert.ok(licence.includes("Apache License"));
assert.ok(notice.includes("fs-native-extensions"));
const nativeBinaries = Object.keys(require.cache).filter((filename) => filename.endsWith(".node"));
assert.equal(nativeBinaries.length, 1);
assert.ok(nativeBinaries.every((filename) => filename.startsWith(`${process.cwd()}/node_modules/`)));
console.log(
	JSON.stringify({
		nativeVersion: nativeManifest.version,
		exclusion: true,
		probes: ["held", "free"],
		strictProbes: ["missing", "held", "free"],
	}),
);
