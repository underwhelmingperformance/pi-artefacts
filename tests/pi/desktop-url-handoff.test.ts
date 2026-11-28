import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import {
	DesktopHandoffError,
	handoffDesktopUrl,
	handoffPrivateReviewUrl,
	MAX_DESKTOP_EXEC_BYTES,
} from "../../src/pi/desktop-url-handoff.ts";
import type { DesktopHandoffDependencies } from "../../src/pi/desktop-url-handoff.ts";

const url = `http://127.0.0.1:49152/p/${"a".repeat(64)}/viewer`;
const workspace = "/work/project";
const nodeExecutable = "/host/bin/node";
const bootstrap = "/package/dist/node/pi/desktop-url-exec.js";
const bootstrapCall = [
	nodeExecutable,
	[bootstrap],
	{ cwd: "/", detached: true, shell: false, stdio: ["pipe", "ignore", "ignore"], env: {} },
];
const environment = {
	PATH: `:.:${workspace}/bin:/host/bin:/unprobed/bin`,
	HOME: "/home/fixture",
	DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/123/bus",
	DESKTOP_SESSION: "fixture",
	DISPLAY: ":0",
	WAYLAND_DISPLAY: "wayland-0",
	XAUTHORITY: "/home/fixture/.Xauthority",
	XDG_CURRENT_DESKTOP: "fixture",
	XDG_RUNTIME_DIR: "/run/user/123",
	XDG_SESSION_DESKTOP: "fixture",
	XDG_SESSION_TYPE: "wayland",
	PWD: workspace,
	NODE_OPTIONS: "--require=./fixture.cjs",
	NODE_PATH: `${workspace}/node_modules`,
	LD_PRELOAD: `${workspace}/library.so`,
	LD_LIBRARY_PATH: workspace,
	DYLD_INSERT_LIBRARIES: `${workspace}/library.dylib`,
	DYLD_LIBRARY_PATH: workspace,
	GIO_EXTRA_MODULES: workspace,
	GIO_MODULE_DIR: workspace,
	GTK_PATH: workspace,
	BROWSER: `${workspace}/browser`,
	UNRELATED_SECRET: "fixture",
};

function aliasedRealpath(aliases: ReadonlyMap<string, string>): DesktopHandoffDependencies["realpath"] {
	return (path) => Promise.resolve(aliases.get(path) ?? path);
}

function realpathWithFailures(failures: ReadonlyMap<string, string>): DesktopHandoffDependencies["realpath"] {
	return (path) => {
		const code = failures.get(path);
		return code === undefined ? Promise.resolve(path) : Promise.reject(Object.assign(new Error(code), { code }));
	};
}

function setup(
	platform: NodeJS.Platform = "darwin",
	overrides: Partial<DesktopHandoffDependencies> = {},
	workspaceDirectory = workspace,
) {
	const stdin = new PassThrough();
	const requests: unknown[] = [];
	stdin.setEncoding("utf8").on("data", (chunk: string) => {
		requests.push(JSON.parse(chunk));
	});
	const child = Object.assign(new ChildProcess(), { stdin, unref: vi.fn<() => void>(), kill: vi.fn<() => boolean>() });
	const spawned = Promise.withResolvers<void>();
	const spawn = vi.fn<DesktopHandoffDependencies["spawn"]>(() => {
		spawned.resolve();
		return child;
	});
	const controller = new AbortController();
	const host: DesktopHandoffDependencies = {
		platform,
		spawn,
		nodeExecutable,
		bootstrapPath: () => bootstrap,
		childProcessDebugEnabled: () => false,
		environment: () => environment,
		realpath: (path) => Promise.resolve(path),
		isDirectory: () => Promise.resolve(true),
		isExecutableFile: (path) => Promise.resolve(path === "/host/bin/gio"),
		...overrides,
	};
	const launch = (target = url, requireCurrent: () => void = () => {}, cancellationError?: () => Error) =>
		handoffDesktopUrl(target, controller.signal, host, workspaceDirectory, requireCurrent, cancellationError);
	return { child, spawn, spawned: spawned.promise, controller, launch, requests, host };
}

describe("desktop URL handoff", () => {
	it.each([
		{ platform: "darwin", request: ["/usr/bin/open", "-u", url, ["PATH=/usr/bin:/bin", "HOME=/home/fixture"]] },
		{
			platform: "linux",
			request: [
				"/host/bin/gio",
				"open",
				url,
				[
					"PATH=/host/bin",
					"HOME=/home/fixture",
					"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/123/bus",
					"DESKTOP_SESSION=fixture",
					"DISPLAY=:0",
					"WAYLAND_DISPLAY=wayland-0",
					"XAUTHORITY=/home/fixture/.Xauthority",
					"XDG_CURRENT_DESKTOP=fixture",
					"XDG_RUNTIME_DIR=/run/user/123",
					"XDG_SESSION_DESKTOP=fixture",
					"XDG_SESSION_TYPE=wayland",
				],
			],
		},
	] as const)(
		"uses a safe cwd and passes only the desktop session environment and URL over stdin on $platform",
		async ({ platform, request }) => {
			const { child, spawn, spawned, launch, requests } = setup(platform);
			const pending = launch();
			await spawned;
			let completed = false;
			const observe = async () => {
				await pending;
				completed = true;
			};
			const accepted = observe();
			child.emit("spawn");
			await Promise.resolve();
			expect({ calls: spawn.mock.calls, requests, completed, unref: child.unref.mock.calls }).toStrictEqual({
				calls: [bootstrapCall],
				requests: [request],
				completed: false,
				unref: [],
			});
			child.emit("exit", 0);
			await accepted;
			expect(completed).toBe(true);
		},
	);

	it.each([
		"--help",
		"http://localhost:49152/secret",
		"https://127.0.0.1:49152/secret",
		"http://127.0.0.1.evil:49152/secret",
		"http://127.0.0.1:who@127.0.0.1:49152/secret",
		"http://127.1:49152/secret",
		"http://127.0.0.1:65536/secret",
		"http://127.0.0.1:0/secret",
		"http://127.0.0.1/secret",
		"http://127.0.0.1:49152/secret\n",
	])("rejects a noncanonical loopback URL (%j) without launching", async (target) => {
		const { spawn, launch } = setup();
		await expect(launch(target)).rejects.toStrictEqual(new DesktopHandoffError("invalid-url"));
		expect(spawn.mock.calls).toStrictEqual([]);
	});

	it("does not attempt a helper on an unsupported platform", async () => {
		const { spawn, launch } = setup("win32");
		await expect(launch()).rejects.toStrictEqual(new DesktopHandoffError("unsupported-platform"));
		expect(spawn.mock.calls).toStrictEqual([]);
	});

	it.each(["darwin", "linux"] as const)("refuses to pass a URL to Node child process debug on %s", async (platform) => {
		const { child, spawn, launch } = setup(platform, { childProcessDebugEnabled: () => true });
		const failure = launch();
		child.emit("exit", 0);
		await expect(failure).rejects.toStrictEqual(new DesktopHandoffError("child-process-debug-enabled"));
		await expect(failure).rejects.not.toHaveProperty("cause");
		expect(spawn.mock.calls).toStrictEqual([]);
	});

	it("uses only absolute host PATH entries and rejects aliases into the workspace", async () => {
		const { child, requests, spawned, launch } = setup("linux", {
			environment: () => ({ PATH: `:.:tools:${workspace}/bin:/alias/bin:/another/bin:/host/bin:` }),
			realpath: aliasedRealpath(
				new Map([
					[workspace, "/physical/project"],
					["/alias/bin", "/physical/project/bin"],
					["/another/bin/gio", "/physical/project/bin/gio"],
				]),
			),
			isExecutableFile: () => Promise.resolve(true),
		});
		const pending = launch();
		await spawned;
		child.emit("exit", 0);
		await pending;
		expect(requests).toStrictEqual([["/host/bin/gio", "open", url, ["PATH=/host/bin"]]]);
	});

	it("skips a regular file and an ENOTDIR entry before a later gio without reordering usable directories", async () => {
		const realpath = vi.fn<DesktopHandoffDependencies["realpath"]>(
			realpathWithFailures(
				new Map([
					["/regular-file/gio", "ENOTDIR"],
					["/regular-file/nested", "ENOTDIR"],
					["/first/bin/gio", "ENOENT"],
				]),
			),
		);
		const { child, spawned, launch, requests } = setup("linux", {
			environment: () => ({ PATH: "/first/bin:/regular-file:/regular-file/nested:/host/bin:/unprobed/bin" }),
			realpath,
			isDirectory: (path: string) => Promise.resolve(path !== "/regular-file"),
		});
		const pending = launch();
		await spawned;
		child.emit("exit", 0);
		await pending;
		expect({ requests, resolved: realpath.mock.calls }).toStrictEqual({
			requests: [["/host/bin/gio", "open", url, ["PATH=/first/bin:/host/bin"]]],
			resolved: [
				[workspace],
				["/first/bin"],
				["/first/bin/gio"],
				["/regular-file"],
				["/regular-file/nested"],
				["/host/bin"],
				["/host/bin/gio"],
			],
		});
	});

	it.each([
		{ platform: "darwin", directory: "/", realpath: aliasedRealpath(new Map()) },
		{ platform: "darwin", directory: workspace, realpath: aliasedRealpath(new Map([[workspace, "/"]])) },
		{ platform: "linux", directory: "/", realpath: aliasedRealpath(new Map()) },
		{ platform: "linux", directory: workspace, realpath: aliasedRealpath(new Map([[workspace, "/"]])) },
	] as const)("does not hand off from a cwd inside the workspace on $platform ($directory)", async (row) => {
		const { spawn, launch } = setup(row.platform, { realpath: row.realpath }, row.directory);
		await expect(launch()).rejects.toStrictEqual(new DesktopHandoffError("helper-unavailable"));
		expect(spawn.mock.calls).toStrictEqual([]);
	});

	it("stops at the first viable gio without probing later PATH entries", async () => {
		const realpath = vi.fn<DesktopHandoffDependencies["realpath"]>((path) => Promise.resolve(path));
		const { child, spawned, launch } = setup("linux", { realpath, isExecutableFile: () => Promise.resolve(true) });
		const pending = launch();
		await spawned;
		child.emit("exit", 0);
		await pending;
		expect(realpath.mock.calls).toStrictEqual([[workspace], ["/host/bin"], ["/host/bin/gio"]]);
	});

	it("rejects an oversized private request before starting the bootstrap", async () => {
		const { spawn, launch } = setup("darwin", { environment: () => ({ HOME: "x".repeat(MAX_DESKTOP_EXEC_BYTES) }) });
		await expect(launch()).rejects.toStrictEqual(new DesktopHandoffError("spawn-failed"));
		expect(spawn.mock.calls).toStrictEqual([]);
	});

	it.each([undefined, `:.:tools:${workspace}/bin:`, "/missing/bin"])(
		"does not fall back to a bare helper with PATH %j",
		async (PATH) => {
			const { child, spawn, launch } = setup("linux", { environment: () => ({ PATH }) });
			const failure = launch();
			child.emit("exit", 0);
			await expect(failure).rejects.toStrictEqual(new DesktopHandoffError("helper-unavailable"));
			expect(spawn.mock.calls).toStrictEqual([]);
		},
	);

	it("redacts a thrown spawn error without another helper attempt", async () => {
		const { spawn, launch } = setup("linux");
		spawn.mockImplementationOnce(() => {
			throw new Error(`Failed ${url}`);
		});
		const failure = launch();
		await expect(failure).rejects.toStrictEqual(new DesktopHandoffError("spawn-failed"));
		await expect(failure).rejects.not.toHaveProperty("cause");
		expect(spawn.mock.calls).toStrictEqual([bootstrapCall]);
	});

	it("redacts a native spawn error without another helper attempt", async () => {
		const { spawn, spawned, child, launch } = setup("linux");
		const failure = launch();
		await spawned;
		child.emit("error", Object.assign(new Error(`Failed ${url}`), { spawnargs: ["open", url] }));
		await expect(failure).rejects.toStrictEqual(new DesktopHandoffError("spawn-failed"));
		await expect(failure).rejects.not.toHaveProperty("cause");
		expect(spawn.mock.calls).toStrictEqual([bootstrapCall]);
	});

	it("closes a broken request pipe and redacts the write error", async () => {
		const { child, launch, spawned } = setup();
		const pending = launch();
		await spawned;
		child.stdin.emit("error", new Error(url));
		await expect(pending).rejects.toStrictEqual(new DesktopHandoffError("spawn-failed"));
		expect(child.stdin.destroyed).toBe(true);
	});

	it("waits after successful spawn and reports a nonzero exit as failed handoff", async () => {
		const { child, spawned, launch } = setup();
		const pending = launch();
		await spawned;
		child.emit("spawn");
		await expect(Promise.race([pending, setImmediate("pending")])).resolves.toBe("pending");
		child.emit("exit", 1);
		await expect(pending).rejects.toStrictEqual(new DesktopHandoffError("helper-failed"));
	});

	it("reports a signalled exit as failed handoff", async () => {
		const { child, launch, spawned } = setup();
		const accepted = launch();
		await spawned;
		child.emit("exit", child.exitCode, "SIGTERM");
		await expect(accepted).rejects.toStrictEqual(new DesktopHandoffError("helper-failed"));
	});

	it("does not spawn after cancellation", async () => {
		const { spawn, controller, launch } = setup();
		controller.abort(new Error(url));
		await expect(launch()).rejects.toStrictEqual(new DesktopHandoffError("cancelled"));
		expect(spawn.mock.calls).toStrictEqual([]);
	});

	it("does not spawn when cancellation races Linux helper lookup", async () => {
		const workspacePath = Promise.withResolvers<string>();
		const realpath = vi.fn<DesktopHandoffDependencies["realpath"]>((path) => Promise.resolve(path));
		realpath.mockReturnValueOnce(workspacePath.promise);
		const { spawn, controller, launch } = setup("linux", { realpath });
		const pending = launch();
		controller.abort(new Error(url));
		workspacePath.resolve(workspace);
		await expect(pending).rejects.toStrictEqual(new DesktopHandoffError("cancelled"));
		expect(spawn.mock.calls).toStrictEqual([]);
	});

	it.each(["/review#fixture", "/review?key=fixture", "/review/fixture"])(
		"refuses a private review desktop URL with a variable target: %s",
		(target) => {
			const { spawn, controller, host } = setup();
			spawn.mockImplementation(() => {
				throw new Error("Private review must not launch with a variable target");
			});
			return expect(
				handoffPrivateReviewUrl(new URL(target, url).href, controller.signal, host, workspace, () => {}),
			).rejects.toStrictEqual(new DesktopHandoffError("invalid-url"));
		},
	);

	it("terminates the private review helper and waits for its streams to close", async () => {
		const { child, controller, host } = setup();
		const delivered = Promise.withResolvers<void>();
		child.stdin.once("data", () => {
			delivered.resolve();
		});
		const launch = handoffPrivateReviewUrl(new URL("/review", url).href, controller.signal, host, workspace, () => {});
		const settled = vi.fn<() => void>();
		const rejection = (async () => {
			try {
				await expect(launch).rejects.toStrictEqual(new DesktopHandoffError("cancelled"));
			} finally {
				settled();
			}
		})();
		await delivered.promise;
		controller.abort();
		child.emit("exit", child.exitCode, "SIGKILL");
		await Promise.resolve();
		expect({ kill: child.kill.mock.calls, unref: child.unref.mock.calls, settled: settled.mock.calls }).toStrictEqual({
			kill: [["SIGKILL"]],
			unref: [],
			settled: [],
		});
		child.emit("close", child.exitCode, "SIGKILL");
		await rejection;
	});

	it("abandons a cancelled helper without signalling it or throwing a late error", async () => {
		const { child, controller, launch, spawned } = setup();
		const abandoned = launch();
		await spawned;
		controller.abort(new Error(url));
		child.emit("error", new Error(`Late failure ${url}`));
		await expect(abandoned).rejects.toStrictEqual(new DesktopHandoffError("cancelled"));
		expect({
			exitObservers: child.listenerCount("exit"),
			unref: child.unref.mock.calls,
			kill: child.kill.mock.calls,
		}).toStrictEqual({ exitObservers: 0, unref: [[]], kill: [] });
	});

	it("preserves the caller's exact cancellation when abandoning a detached helper", async () => {
		const { child, controller, launch, spawned } = setup();
		const reason = new Error("Approval lifetime ended");
		const pending = launch(url, undefined, () => reason);
		await spawned;
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		expect({ unref: child.unref.mock.calls, kill: child.kill.mock.calls }).toStrictEqual({ unref: [[]], kill: [] });
	});

	it("preserves a failed live admission check after spawn and closes the unused request pipe", async () => {
		const { spawn, child, launch, requests } = setup();
		const stale = new Error("Stale desktop handoff admission");
		const requireCurrent = vi.fn<() => void>();
		spawn.mockImplementationOnce(() => {
			requireCurrent.mockImplementation(() => {
				throw stale;
			});
			return child;
		});
		await expect(launch(url, requireCurrent)).rejects.toBe(stale);
		child.emit("error", new Error("Late failure"));
		expect({
			exitObservers: child.listenerCount("exit"),
			unref: child.unref.mock.calls,
			kill: child.kill.mock.calls,
			pipeClosed: child.stdin.destroyed,
			requests,
		}).toStrictEqual({ exitObservers: 0, unref: [[]], kill: [], pipeClosed: true, requests: [] });
	});

	it("unrefs a helper when cancellation occurs during spawn", async () => {
		const { spawn, child, controller, launch, requests } = setup();
		spawn.mockImplementationOnce(() => {
			controller.abort();
			return child;
		});
		await expect(launch()).rejects.toStrictEqual(new DesktopHandoffError("cancelled"));
		child.emit("error", new Error(`Late failure ${url}`));
		expect({
			exitObservers: child.listenerCount("exit"),
			unref: child.unref.mock.calls,
			kill: child.kill.mock.calls,
			pipeClosed: child.stdin.destroyed,
			requests,
		}).toStrictEqual({ exitObservers: 0, unref: [[]], kill: [], pipeClosed: true, requests: [] });
	});
});
