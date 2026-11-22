import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import { join } from "node:path";

const runtimeDir = process.env["XDG_RUNTIME_DIR"];
assert.ok(runtimeDir !== undefined && runtimeDir !== "");
const socket = createConnection(join(runtimeDir, "gio.sock"));
const closed = once(socket, "close");
socket.end(
	JSON.stringify({
		argv: process.argv.slice(1),
		cwd: process.cwd(),
		path: process.env["PATH"],
		runtimeDir,
		nodePath: process.env["NODE_PATH"],
		gioExtraModules: process.env["GIO_EXTRA_MODULES"],
	}),
);
await closed;
