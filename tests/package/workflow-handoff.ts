import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { Writable } from "node:stream";

import type { DesktopHandoffDependencies } from "../../src/pi/desktop-url-handoff.ts";

export function handoffFixture(launched: (url: string) => void) {
	const host: DesktopHandoffDependencies = {
		platform: process.platform,
		nodeExecutable: "/host/bin/node",
		bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
		childProcessDebugEnabled: () => false,
		environment: () => ({ PATH: "/host/bin" }),
		realpath: (path) => Promise.resolve(path),
		isDirectory: (path) => Promise.resolve(path === "/host/bin"),
		isExecutableFile: (path) => Promise.resolve(path === "/host/bin/gio"),
		spawn: () => {
			const stdin = new Writable({
				decodeStrings: false,
				write(payload: string, _encoding, done) {
					const request: unknown = JSON.parse(payload);
					assert.ok(Array.isArray(request));
					const parts: readonly unknown[] = request;
					const [command, option, url] = parts;
					const expected = process.platform === "darwin" ? ["/usr/bin/open", "-u"] : ["/host/bin/gio", "open"];
					assert.deepEqual([command, option], expected);
					assert.ok(typeof url === "string");
					launched(url);
					done();
					queueMicrotask(() => {
						child.emit("exit", 0);
						child.emit("close", 0);
					});
				},
			});
			const child = Object.assign(new ChildProcess(), { stdin });
			return child;
		},
	};
	return host;
}
