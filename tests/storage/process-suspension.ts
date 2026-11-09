import { setImmediate } from "node:timers/promises";

import { isProcessStopped } from "../harness/native-os.ts";

export interface ProcessSuspensionObserver {
	readonly isStopped: (ownerPid: number | undefined) => Promise<boolean>;
}

export interface ProcessSuspensionIo extends ProcessSuspensionObserver {
	readonly yield: () => Promise<void>;
}

const hostProcessSuspensionIo: ProcessSuspensionIo = {
	isStopped: isProcessStopped,
	yield: () => setImmediate(),
};

export async function waitForSuspension(
	ownerPid: number | undefined,
	signal: Readonly<AbortSignal>,
	io: ProcessSuspensionIo = hostProcessSuspensionIo,
): Promise<void> {
	signal.throwIfAborted();
	const stopped = await io.isStopped(ownerPid);
	signal.throwIfAborted();
	if (stopped) {
		return;
	}
	await io.yield();
	await waitForSuspension(ownerPid, signal, io);
}
