import { fork } from "node:child_process";
import { once } from "node:events";

import { describe, expect, it, onTestFinished } from "vitest";

import { createTestProcess } from "./process.ts";

describe("harness process cleanup", () => {
	it("terminates and drains an owned process when its test finishes", async () => {
		const child = fork(new URL("process-owner.ts", import.meta.url), {
			execArgv: [],
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const closed: Promise<readonly unknown[]> = once(child, "close");
		onTestFinished(async () => {
			const observed = { killed: child.killed, signal: child.signalCode };
			child.kill("SIGKILL");
			await closed;
			expect(observed).toStrictEqual({ killed: true, signal: "SIGKILL" });
		});
		createTestProcess(() => child);
		const ready: Promise<readonly unknown[]> = once(child, "message");
		const [message] = await ready;
		expect(message).toBe("ready");
	});

	it("keeps the result of an owned process that already exited", async () => {
		const child = fork(new URL("process-owner.ts", import.meta.url), {
			execArgv: [],
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const closed: Promise<readonly unknown[]> = once(child, "close");
		onTestFinished(() => {
			expect({ code: child.exitCode, killed: child.killed }).toStrictEqual({ code: 0, killed: false });
		});
		createTestProcess(() => child);
		const ready: Promise<readonly unknown[]> = once(child, "message");
		const [message] = await ready;
		expect(message).toBe("ready");
		child.send("finish");
		await closed;
	});
});
