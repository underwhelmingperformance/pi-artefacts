import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";

import { createTestProcess } from "../harness/process.ts";

export interface ProcessSuspensionObserver {
	readonly isStopped: (ownerPid: number | undefined) => Promise<boolean>;
}

const hostProcessSuspensionObserver: ProcessSuspensionObserver = {
	isStopped: async (ownerPid) => {
		const child = createTestProcess(() => spawn("ps", ["-o", "state=", "-p", String(ownerPid)]));
		const exited: Promise<readonly unknown[]> = once(child, "exit");
		const state = await text(child.stdout);
		const [code] = await exited;
		if (code !== 0) {
			throw new Error("Could not observe owner process state");
		}
		return state.includes("T");
	},
};

export async function waitForSuspension(
	ownerPid: number | undefined,
	signal: Readonly<AbortSignal>,
	observer: ProcessSuspensionObserver = hostProcessSuspensionObserver,
): Promise<void> {
	signal.throwIfAborted();
	if (!(await observer.isStopped(ownerPid))) {
		await waitForSuspension(ownerPid, signal, observer);
	}
}
