import { fork, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import { LeaseClosedError } from "../../src/storage/errors.ts";
import { RuntimeLease, probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { createTestProcess } from "../harness/process.ts";

async function processState(ownerPid: number | undefined): Promise<string> {
	const process = createTestProcess(() => spawn("ps", ["-o", "state=", "-p", String(ownerPid)]));
	const exited: Promise<readonly unknown[]> = once(process, "exit");
	const state = await text(process.stdout);
	const [code] = await exited;
	if (code !== 0) {
		throw new Error("Could not observe owner process state");
	}
	return state;
}

async function waitForSuspension(ownerPid: number | undefined, signal: Readonly<AbortSignal>): Promise<void> {
	signal.throwIfAborted();
	const state = await processState(ownerPid);
	if (!state.includes("T")) {
		await waitForSuspension(ownerPid, signal);
	}
}

async function temporaryDirectory(test: (directory: string) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-lease-"));
	try {
		await test(directory);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

async function owner(
	directory: string,
): Promise<{ child: ChildProcess; id: string; exited: Promise<readonly unknown[]> }> {
	const child = createTestProcess(() =>
		fork(new URL("runtime-lease-owner.ts", import.meta.url), [directory], { execArgv: [] }),
	);
	const exited: Promise<readonly unknown[]> = once(child, "exit");
	const messages: readonly unknown[] = await once(child, "message");
	const [message] = messages;
	if (typeof message !== "string") {
		throw new TypeError("Expected lease identity");
	}
	return { child, id: message, exited };
}

async function stopOwner(
	child: Readonly<Pick<ChildProcess, "exitCode" | "signalCode" | "kill">>,
	exited: Promise<readonly unknown[]>,
): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	child.kill("SIGKILL");
	await exited;
}

describe("runtime lifetime leases", () => {
	it("drains every active operation and closes idempotently", async () => {
		await temporaryDirectory(async (directory) => {
			const lease = await RuntimeLease.open(directory);
			const first = Promise.withResolvers<void>();
			const second = Promise.withResolvers<void>();
			const firstWork = lease.run(() => first.promise);
			const secondWork = lease.run(() => second.promise);
			const closing = lease.close();
			expect(lease.close()).toBe(closing);
			first.resolve();
			await firstWork;
			await expect(probeRuntimeLease(directory, lease.id)).resolves.toBe("held");
			second.resolve();
			await secondWork;
			await closing;
			await expect(probeRuntimeLease(directory, lease.id)).resolves.toBe("free");
		});
	});

	it("refuses late I/O registration instead of releasing underneath new writes", async () => {
		await temporaryDirectory(async (directory) => {
			const lease = await RuntimeLease.open(directory);
			const scope = await lease.run((activeScope) => Promise.resolve(activeScope));
			await lease.close();
			let invoked = false;
			await expect(
				scope.track(() => {
					invoked = true;
					return Promise.resolve();
				}),
			).rejects.toBeInstanceOf(LeaseClosedError);
			expect(invoked).toBe(false);
		});
	});

	it("allocates unique identities and probes live and drained owners independently", async () => {
		await temporaryDirectory(async (directory) => {
			const first = await RuntimeLease.open(directory);
			const second = await RuntimeLease.open(directory);
			try {
				expect(first.id).not.toBe(second.id);
				await expect(probeRuntimeLease(directory, first.id)).resolves.toBe("held");
				await first.close();
				await expect(probeRuntimeLease(directory, first.id)).resolves.toBe("free");
				await expect(probeRuntimeLease(directory, second.id)).resolves.toBe("held");
			} finally {
				await first.close();
				await second.close();
			}
		});
	});

	it("rejects admissions while closing and drains callbacks and tracked writes", async () => {
		await temporaryDirectory(async (directory) => {
			const lease = await RuntimeLease.open(directory);
			const started = Promise.withResolvers<void>();
			const callback = Promise.withResolvers<void>();
			const write = Promise.withResolvers<void>();
			const work = lease.run(async (scope) => {
				void scope.track(() => write.promise);
				started.resolve();
				await callback.promise;
				return { committed: true };
			});
			await started.promise;
			const closing = lease.close();
			await expect(lease.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
			await expect(probeRuntimeLease(directory, lease.id)).resolves.toBe("held");
			callback.resolve();
			await expect(probeRuntimeLease(directory, lease.id)).resolves.toBe("held");
			write.resolve();
			await expect(work).resolves.toStrictEqual({ committed: true });
			await closing;
			await expect(probeRuntimeLease(directory, lease.id)).resolves.toBe("free");
		});
	});

	it("retains a suspended process lease, resumes it and frees its pins only after owner death", async ({ signal }) => {
		await temporaryDirectory(async (directory) => {
			const { child, id, exited } = await owner(directory);
			try {
				await expect(probeRuntimeLease(directory, id)).resolves.toBe("held");
				child.kill("SIGSTOP");
				await waitForSuspension(child.pid, signal);
				await expect(probeRuntimeLease(directory, id)).resolves.toBe("held");
				const resumed = once(child, "message");
				child.kill("SIGCONT");
				child.send("ping");
				await expect(resumed).resolves.toStrictEqual([id, undefined]);
				await expect(probeRuntimeLease(directory, id)).resolves.toBe("held");
				await stopOwner(child, exited);
				await expect(probeRuntimeLease(directory, id)).resolves.toBe("free");
			} finally {
				await stopOwner(child, exited);
			}
		});
	});

	it("rejects malformed externally supplied lease identities", async () => {
		await expect(probeRuntimeLease(tmpdir(), "../escape")).rejects.toBeInstanceOf(TypeError);
	});
});
