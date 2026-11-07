import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { EventEmitter } from "node:events";

import type { VersionRef } from "../../src/api/types.ts";
import { decodeActiveUses } from "../../src/domain/active-use.ts";
import type { ActiveUseRecord } from "../../src/domain/active-use.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";

export interface ActiveUseOwner {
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

export function startActiveUseOwner(root: StoreRoot, ref: VersionRef, action = "use"): ActiveUseOwner {
	const child = createTestProcess(() =>
		fork(new URL("active-use-owner.ts", import.meta.url), [root.path, JSON.stringify(ref), action], {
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

export function acquiredRecord(root: StoreRoot, message: unknown): ActiveUseRecord {
	if (
		message === null ||
		typeof message !== "object" ||
		!("status" in message) ||
		message.status !== "acquired" ||
		!("record" in message)
	) {
		throw new Error("Expected acquired pin message");
	}
	const [record] = decodeActiveUses(
		{ schemaVersion: 1, storageId: root.identity.storageId, revision: 0, records: [message.record] },
		root.identity.storageId,
		1,
	).records;
	if (!record) {
		throw new Error("Expected checked pin");
	}
	return record;
}
