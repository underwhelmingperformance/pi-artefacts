import type { Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";

export type KernelLockHandle = Pick<FileHandle, "fd" | "stat" | "close">;

export interface KernelLockIo {
	readonly realpath: (path: string) => Promise<string>;
	readonly lstat: (path: string) => Promise<Stats>;
	readonly open: (path: string, flags: number, mode?: number) => Promise<KernelLockHandle>;
	readonly now: () => number;
	readonly delay: (milliseconds: number, signal: Readonly<AbortSignal> | undefined) => Promise<void>;
}

export const nodeKernelLockIo: KernelLockIo = {
	realpath,
	lstat,
	open,
	now: () => performance.now(),
	delay: (milliseconds, signal) => setTimeout(milliseconds, undefined, signal ? { signal } : {}),
};
