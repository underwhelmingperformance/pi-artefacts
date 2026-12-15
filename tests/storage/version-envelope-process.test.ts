import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { EventEmitter } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelopes.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { createTestProcess } from "../harness/process.ts";
import { allocateReference } from "./retained-reference-fixtures.ts";
import { withEnvelopeFixture } from "./version-envelope-fixtures.ts";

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

function startOwner(root: StoreRoot, operation: OperationKey, phase: string): Owner {
	const child = createTestProcess(() =>
		fork(
			new URL("version-envelope-owner.ts", import.meta.url),
			[root.path, JSON.stringify(operation), allocation.ref.artefactId, phase],
			{ execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] },
		),
	);
	const exited = exitInfo(child);
	const unexpectedExit = async (): Promise<never> => {
		throw new Error("The installer exited before reporting its progress", { cause: await exited });
	};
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
			return Promise.race([waiter.promise, unexpectedExit()]);
		},
		stop: async () => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
			await exited;
		},
	};
}

async function crashedOwner(root: StoreRoot, key: OperationKey, phase: string): Promise<void> {
	const owner = startOwner(root, key, phase);
	try {
		await expect(owner.message()).resolves.toStrictEqual({ status: "prepared" });
		owner.child.send("install");
		await expect(owner.message()).resolves.toStrictEqual({ status: "installing" });
		await expect(owner.message()).resolves.toStrictEqual({ status: "interrupted", phase });
		owner.child.kill("SIGKILL");
		await expect(owner.exited).resolves.toStrictEqual({ code: undefined, signal: "SIGKILL" });
	} finally {
		await owner.stop();
	}
}

describe("version envelope process crashes and contention", () => {
	it.each([
		["after-intent", ["intent.json"], "intent"],
		["before-installed", ["files", "intent.json"], "payload"],
		["after-installed", ["files", "installed.json", "intent.json"], "installed"],
		["after-verified", ["files", "installed.json", "intent.json"], "installed"],
	])("replays a process killed at %s from retained evidence", async (phase, expectedNames, status) => {
		await withEnvelopeFixture(async ({ root, key, envelopes, prepared, capture, run }) => {
			await crashedOwner(root, key, phase);
			await run(async (claim, scope) => {
				const path = root.versionPath(claim.ref);
				const names = await readdir(path);
				expect(names.toSorted()).toStrictEqual(expectedNames);
				const { directory: _directory, ...original } = sealedCaptureInfo(capture);
				const info = { ...original, ref: claim.ref, directory: path };
				await expect(envelopes.inspect(capture, claim, scope)).resolves.toStrictEqual({ status, info });
				await expect(envelopes.install(prepared, claim, scope)).resolves.toStrictEqual(info);
				await expect(readFile(join(path, "files/index"), "utf8")).resolves.toBe("original");
			});
		});
	});

	it("does not adopt the empty mkdir gap after the owning process dies", async () => {
		const state: { expected?: Error } = {};
		const outcome = Promise.allSettled([
			withEnvelopeFixture(async ({ root, key, envelopes, prepared, run }) => {
				await crashedOwner(root, key, "before-intent");
				await run(async (claim, scope) => {
					const path = root.versionPath(claim.ref);
					state.expected = new VersionEnvelopeError("ambiguous", path);
					await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(state.expected);
					await expect(readdir(path)).resolves.toStrictEqual([]);
				});
			}),
		]);
		const results = await outcome;
		expect({ results, checked: state.expected instanceof VersionEnvelopeError }).toStrictEqual({
			results: [{ status: "rejected", reason: state.expected }],
			checked: true,
		});
	});

	it("serialises independent process installers under the existing artefact lock", async () => {
		await withEnvelopeFixture(async ({ root, key, captures, capture, admission }) => {
			const second = { ...key, operationId: newOperationId() };
			await allocateReference(root, second, admission);
			const secondCapture = await captures.create(
				second,
				[{ path: "index", content: { kind: "utf8", text: "second" } }],
				admission,
			);
			const firstOwner = startOwner(root, key, "hold");
			const secondOwner = startOwner(root, second, "none");
			try {
				expect({ first: await firstOwner.message(), second: await secondOwner.message() }).toStrictEqual({
					first: { status: "prepared" },
					second: { status: "prepared" },
				});
				firstOwner.child.send("install");
				expect({ start: await firstOwner.message(), checkpoint: await firstOwner.message() }).toStrictEqual({
					start: { status: "installing" },
					checkpoint: { status: "interrupted", phase: "hold" },
				});
				secondOwner.child.send("install");
				const { lock } = root.artefactPaths(allocation.ref.artefactId);
				expect({ second: await secondOwner.message(), lock: await new KernelLocks().probe(lock) }).toStrictEqual({
					second: { status: "installing" },
					lock: "held",
				});
				firstOwner.child.send("release");
				const { directory: _firstDirectory, ...firstInfo } = sealedCaptureInfo(capture);
				const { directory: _secondDirectory, ...secondInfo } = sealedCaptureInfo(secondCapture);
				const firstRef = { artefactId: allocation.ref.artefactId, version: 1 };
				const secondRef = { artefactId: allocation.ref.artefactId, version: 2 };
				expect({
					first: await firstOwner.message(),
					second: await secondOwner.message(),
					firstExit: await firstOwner.exited,
					secondExit: await secondOwner.exited,
					lock: await new KernelLocks().probe(lock),
				}).toStrictEqual({
					first: { status: "installed", info: { ...firstInfo, ref: firstRef, directory: root.versionPath(firstRef) } },
					second: {
						status: "installed",
						info: { ...secondInfo, ref: secondRef, directory: root.versionPath(secondRef) },
					},
					firstExit: { code: 0, signal: undefined },
					secondExit: { code: 0, signal: undefined },
					lock: "free",
				});
			} finally {
				await Promise.all([firstOwner.stop(), secondOwner.stop()]);
			}
		});
	});
});
