import type { Readable, Writable } from "node:stream";

import type { ReadonlyDeep } from "type-fest";

import { errorCause } from "../storage/errors.ts";
import { NativeSyscallError } from "../storage/native-integer.ts";
import { LockedPreviewError } from "./locked-inert-preview.ts";

export interface ChromiumExit {
	readonly code: number | undefined;
	readonly signal: number | undefined;
}

export interface OwnedChromiumProcess {
	readonly input: Writable;
	readonly output: Readable;
	readonly exited: Promise<ChromiumExit>;
	readonly streamsClosed: Promise<void>;
	/** Includes native completion, terminal-only group observation, stream closure and final exact-child reap. */
	readonly terminateAndDrain: () => Promise<void>;
}

export type ChromiumAcquisition =
	| { readonly kind: "spawned"; readonly pid: number; readonly resourceFailure?: Error | undefined }
	| { readonly kind: "failed"; readonly failure: Error; readonly resourceFailure?: Error | undefined }
	| { readonly kind: "uncertain"; readonly failure: Error };

interface RetainedChromiumDependencies {
	readonly input: Writable;
	readonly output: Readable;
	readonly streamsClosed: Promise<void>;
	readonly acquired: Promise<ChromiumAcquisition>;
	readonly observeExit: (pid: number) => ChromiumExit | undefined;
	readonly signalGroup: (pid: number) => void;
	readonly hasLiveMembers: (pid: number) => Promise<boolean>;
	readonly reap: (pid: number, exit: ChromiumExit) => void;
	readonly drainNativeResources: () => void;
	readonly scheduleObservation: (check: () => void, delayMilliseconds: number) => void;
}

const observationIntervalMilliseconds = 100;

/** Only a successful private spawn establishes authority; enumeration never supplies a signal target. */
export function createRetainedChromiumProcess(
	dependencies: ReadonlyDeep<RetainedChromiumDependencies>,
): OwnedChromiumProcess {
	const exited = Promise.withResolvers<ChromiumExit>();
	const leaderExit = Promise.withResolvers<ChromiumExit>();
	// Acquisition failures are externally terminal, but must not shortcut waiting for a successfully spawned leader.
	void Promise.allSettled([exited.promise, leaderExit.promise]);
	let closing: Promise<void> | undefined = undefined;
	let terminal: ChromiumExit | undefined = undefined;
	let observationFailure: Error | undefined = undefined;
	let consumed = false;
	function observe(pid: number): void {
		if (terminal !== undefined || observationFailure !== undefined || consumed) {
			return;
		}
		try {
			terminal = dependencies.observeExit(pid);
			if (terminal !== undefined) {
				leaderExit.resolve(terminal);
				exited.resolve(terminal);
				return;
			}
			dependencies.scheduleObservation(() => {
				observe(pid);
			}, observationIntervalMilliseconds);
		} catch (error) {
			observationFailure = new LockedPreviewError("Could not retain Chromium leader ownership.", { cause: error });
			leaderExit.reject(observationFailure);
			exited.reject(observationFailure);
		}
	}
	const acquired = (async () => {
		const result = await dependencies.acquired;
		if (result.kind === "spawned") {
			if (!Number.isInteger(result.pid) || result.pid <= 1 || result.pid > 0x7f_ff_ff_ff) {
				throw new LockedPreviewError("Invalid native Chromium leader identity.");
			}
			if (result.resourceFailure !== undefined) {
				exited.reject(result.resourceFailure);
			}
			observe(result.pid);
		}
		if (result.kind !== "spawned") {
			exited.reject(result.failure);
		}
		return result;
	})();
	void (async () => {
		try {
			await acquired;
		} catch (error) {
			exited.reject(error);
		}
	})();
	async function observeDrainage(pid: number): Promise<void> {
		const drained = Promise.withResolvers<void>();
		async function check(): Promise<void> {
			try {
				if (await dependencies.hasLiveMembers(pid)) {
					dependencies.scheduleObservation(() => {
						void check();
					}, observationIntervalMilliseconds);
					return;
				}
				drained.resolve();
			} catch (error) {
				drained.reject(new LockedPreviewError("Could not observe Chromium group drainage.", { cause: error }));
			}
		}
		void check();
		await drained.promise;
	}
	async function terminate(): Promise<void> {
		const result = await acquired;
		if (result.kind === "uncertain") {
			throw result.failure;
		}
		if (result.kind === "spawned") {
			if (observationFailure !== undefined) {
				throw observationFailure;
			}
			try {
				// Recheck exclusive wait ownership, even if the leader previously exited. Never consume here.
				const current = dependencies.observeExit(result.pid);
				if (terminal !== undefined && (current?.code !== terminal.code || current?.signal !== terminal.signal)) {
					throw new TypeError("Retained Chromium exit changed");
				}
				dependencies.signalGroup(result.pid);
			} catch (error) {
				// Zombie-only groups may refuse a signal; neither result replaces drainage evidence.
				if (!(error instanceof NativeSyscallError && (error.code === "ESRCH" || error.code === "EPERM"))) {
					throw new LockedPreviewError("Could not terminate retained Chromium group.", { cause: error });
				}
			}
			// The exit observer stops permanently after its first terminal record.
			if (terminal === undefined) {
				await leaderExit.promise;
			}
			await observeDrainage(result.pid);
		}
		const streamFailures: Error[] = [];
		for (const stream of [dependencies.input, dependencies.output]) {
			try {
				stream.destroy();
			} catch (error) {
				streamFailures.push(errorCause(error));
			}
		}
		if (streamFailures.length > 0) {
			throw new AggregateError(streamFailures, "Chromium stream closure failed");
		}
		await dependencies.streamsClosed;
		dependencies.drainNativeResources();
		if (result.resourceFailure !== undefined) {
			throw result.resourceFailure;
		}
		if (result.kind === "spawned") {
			if (terminal === undefined) {
				throw new LockedPreviewError("Chromium leader is not terminal.");
			}
			// No further signal or observation is scheduled after this irreversible operation.
			dependencies.reap(result.pid, terminal);
			consumed = true;
		}
	}
	return {
		input: dependencies.input,
		output: dependencies.output,
		exited: exited.promise,
		streamsClosed: dependencies.streamsClosed,
		terminateAndDrain: () => {
			closing ??= terminate();
			return closing;
		},
	};
}
