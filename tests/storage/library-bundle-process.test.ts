import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { EventEmitter } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { fixedDataFields } from "../../src/domain/input-errors.ts";
import { LockTimeoutError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { LibraryBundleEvidenceError, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";
import { bundleInput, bundleInventory, withBundleStore } from "./library-bundle-fixtures.ts";

interface Owner {
	readonly child: ChildProcess;
	readonly exited: Promise<{ readonly code: number | undefined; readonly signal: string | undefined }>;
	readonly message: () => Promise<unknown>;
	readonly stop: () => Promise<void>;
}

async function exitInfo(child: Readonly<EventEmitter>) {
	const values: readonly unknown[] = await once(child, "exit");
	const [code, signal] = values;
	if ((code !== null && typeof code !== "number") || (signal !== null && typeof signal !== "string")) {
		throw new Error("Invalid child exit result");
	}
	return { code: code ?? undefined, signal: signal ?? undefined };
}

function startOwner(root: StoreRoot, phase: string): Owner {
	const child = createTestProcess(() =>
		fork(new URL("library-bundle-owner.ts", import.meta.url), [root.path, phase], {
			execArgv: [],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		}),
	);
	const exited = exitInfo(child);
	const queue: unknown[] = [];
	const waiters: ((value: unknown) => void)[] = [];
	child.on("message", (value: unknown) => {
		const resolve = waiters.shift();
		if (resolve) {
			resolve(value);
		} else {
			queue.push(value);
		}
	});
	return {
		child,
		exited,
		message: () => {
			if (queue.length > 0) {
				return Promise.resolve(queue.shift());
			}
			const waiter = Promise.withResolvers<unknown>();
			waiters.push(waiter.resolve);
			return waiter.promise;
		},
		stop: async () => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
			await exited;
		},
	};
}

async function ready(owner: Pick<Owner, "message">): Promise<string> {
	const fields = fixedDataFields(await owner.message(), [["status", "leaseId"]]);
	const leaseId = fields.get("leaseId");
	if (fields.get("status") !== "ready" || typeof leaseId !== "string" || !/^[\da-f-]{36}$/u.test(leaseId)) {
		throw new Error("Invalid owner readiness");
	}
	return leaseId;
}

const expectedInfo = { id: bundleInventory.digest, files: bundleInventory.files, totalBytes: 8 };

describe("library bundle process crashes and contention", () => {
	it.each(["before-payload", "before-seal"])("preserves a killed %s installation and blocks retry", async (phase) => {
		await withBundleStore(async (root, bundles) => {
			const owner = startOwner(root, phase);
			try {
				const leaseId = await ready(owner);
				owner.child.send("install");
				expect({ start: await owner.message(), checkpoint: await owner.message() }).toStrictEqual({
					start: { status: "installing" },
					checkpoint: { status: "interrupted", phase },
				});
				const lock = join(root.paths.locks, `library-${bundleInventory.digest}.lock`);
				expect({
					lock: await new KernelLocks().probe(lock),
					lease: await probeRuntimeLease(root.paths.leases, leaseId),
				}).toStrictEqual({ lock: "held", lease: "held" });
				owner.child.kill("SIGKILL");
				expect({
					exited: await owner.exited,
					lock: await new KernelLocks().probe(lock),
					lease: await probeRuntimeLease(root.paths.leases, leaseId),
				}).toStrictEqual({ exited: { code: undefined, signal: "SIGKILL" }, lock: "free", lease: "free" });
				const path = join(root.paths.libraries, bundleInventory.digest);
				await expect(root.run((scope) => bundles.ensure(bundleInput, scope))).rejects.toStrictEqual(
					new LibraryBundleEvidenceError("unsealed", path),
				);
				const expectedNames = new Map([
					["before-payload", []],
					["before-seal", ["index"]],
				]);
				expect({ envelope: await readdir(path), payload: await readdir(join(path, "files")) }).toStrictEqual({
					envelope: ["files"],
					payload: expectedNames.get(phase),
				});
			} finally {
				await owner.stop();
			}
		});
	});

	it.each(["after-seal", "after-verified"])("recovers matching bytes after killed %s response loss", async (phase) => {
		await withBundleStore(async (root, bundles) => {
			const owner = startOwner(root, phase);
			try {
				await ready(owner);
				owner.child.send("install");
				await expect(owner.message()).resolves.toStrictEqual({ status: "installing" });
				await expect(owner.message()).resolves.toStrictEqual({ status: "interrupted", phase });
				owner.child.kill("SIGKILL");
				await owner.exited;
				const opened = await root.run((scope) => bundles.open(bundleInventory.digest, scope));
				const ensured = await root.run((scope) => bundles.ensure(bundleInput, scope));
				expect({
					opened: libraryBundleInfo(opened),
					ensured: libraryBundleInfo(ensured),
					text: await readFile(join(root.paths.libraries, bundleInventory.digest, "files/index"), "utf8"),
				}).toStrictEqual({ opened: expectedInfo, ensured: expectedInfo, text: "original" });
			} finally {
				await owner.stop();
			}
		});
	});

	it("does not reclaim a paused owner and converges independent process installers on one digest", async () => {
		await withBundleStore(async (root, bundles) => {
			const first = startOwner(root, "hold");
			const second = startOwner(root, "none");
			try {
				const firstLease = await ready(first);
				await ready(second);
				first.child.send("install");
				expect({ start: await first.message(), checkpoint: await first.message() }).toStrictEqual({
					start: { status: "installing" },
					checkpoint: { status: "interrupted", phase: "hold" },
				});
				first.child.kill("SIGSTOP");
				const lock = join(root.paths.locks, `library-${bundleInventory.digest}.lock`);
				expect({
					acquisition: await Promise.allSettled([new KernelLocks().acquire(lock, { waitMs: 0 })]),
					lease: await probeRuntimeLease(root.paths.leases, firstLease),
				}).toStrictEqual({
					acquisition: [{ status: "rejected", reason: new LockTimeoutError(lock, 0) }],
					lease: "held",
				});
				second.child.send("install");
				await expect(second.message()).resolves.toStrictEqual({ status: "installing" });
				first.child.kill("SIGCONT");
				first.child.send("release");
				expect({
					first: await first.message(),
					second: await second.message(),
					firstExit: await first.exited,
					secondExit: await second.exited,
				}).toStrictEqual({
					first: { status: "verified", info: expectedInfo },
					second: { status: "verified", info: expectedInfo },
					firstExit: { code: 0, signal: undefined },
					secondExit: { code: 0, signal: undefined },
				});
				const reopened = await root.run((scope) => bundles.open(bundleInventory.digest, scope));
				expect({
					info: libraryBundleInfo(reopened),
					names: await readdir(root.paths.libraries),
					lock: await new KernelLocks().probe(lock),
				}).toStrictEqual({ info: expectedInfo, names: [bundleInventory.digest], lock: "free" });
			} finally {
				await Promise.all([first.stop(), second.stop()]);
			}
		});
	});
});
