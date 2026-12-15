import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";

import type { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";

export function startPublicationOwner(
	root: StoreRoot,
	input: unknown,
	mode: "capture" | "commit" | "namespace" | "prepared",
) {
	const child = createTestProcess(() =>
		fork(new URL("publication-owner.ts", import.meta.url), [root.path, JSON.stringify(input), mode], {
			execArgv: [],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		}),
	);
	const exit: Promise<readonly unknown[]> = once(child, "exit");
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
		message: (): Promise<unknown> => {
			if (queue.length > 0) {
				return Promise.resolve(queue.shift());
			}
			const waiter = Promise.withResolvers<unknown>();
			waiters.push(waiter.resolve);
			return Promise.race([
				waiter.promise,
				(async () => {
					const [code, signal] = await exit;
					throw new Error(`Publication owner exited before replying (code ${String(code)}, signal ${String(signal)})`);
				})(),
			]);
		},
		stop: async () => {
			await stopOwner(child, exit);
		},
	};
}

async function stopOwner(
	child: Readonly<Pick<ChildProcess, "exitCode" | "signalCode" | "kill">>,
	exit: Promise<readonly unknown[]>,
): Promise<void> {
	if (child.exitCode === null && child.signalCode === null) {
		child.kill("SIGKILL");
	}
	await exit;
}
