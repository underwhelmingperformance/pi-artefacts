import type { ChildProcess } from "node:child_process";

import { onTestFinished } from "vitest";

export function createTestProcess<Child extends ChildProcess>(start: () => Child): Child {
	const child = start();
	const closed = Promise.withResolvers<void>();
	child.once("close", () => {
		closed.resolve();
	});
	onTestFinished(async () => {
		child.kill("SIGKILL");
		await closed.promise;
	});
	return child;
}
