import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import type { Writable } from "node:stream";

import { reviewFormPath } from "../server/private-review-pairing.ts";
import type { StaticPreviewSender } from "../service/static-previews.ts";

export const MAX_DESKTOP_EXEC_BYTES = 256 * 1024;

const desktopHelperCwd = "/";
const linuxDesktopSessionKeys = [
	"HOME",
	"DBUS_SESSION_BUS_ADDRESS",
	"DESKTOP_SESSION",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"XAUTHORITY",
	"XDG_CURRENT_DESKTOP",
	"XDG_RUNTIME_DIR",
	"XDG_SESSION_DESKTOP",
	"XDG_SESSION_TYPE",
] as const;

interface DesktopHandoffChild {
	readonly stdin: Pick<Writable, "once" | "end" | "destroy">;
	readonly on: (event: "error", listener: () => void) => void;
	readonly once: (event: "exit" | "close", listener: (code: number | null) => void) => void;
	readonly kill: (signal: "SIGKILL") => boolean;
	readonly off: {
		(event: "error", listener: () => void): void;
		(event: "exit", listener: (code: number | null) => void): void;
	};
	readonly unref: () => void;
}

export interface DesktopHandoffDependencies {
	readonly platform: NodeJS.Platform;
	readonly childProcessDebugEnabled: () => boolean;
	readonly environment: () => Readonly<NodeJS.ProcessEnv>;
	readonly realpath: (path: string) => Promise<string>;
	readonly isDirectory: (path: string) => Promise<boolean>;
	readonly isExecutableFile: (path: string) => Promise<boolean>;
	readonly nodeExecutable: string;
	readonly bootstrapPath: () => string;
	readonly spawn: (
		command: string,
		argv: readonly string[],
		options: Readonly<{
			cwd: string;
			detached: true;
			shell: false;
			stdio: readonly ["pipe", "ignore", "ignore"];
			env: Readonly<NodeJS.ProcessEnv>;
		}>,
	) => DesktopHandoffChild;
}

const failureMessages = {
	"invalid-url": "Desktop handoff requires a canonical HTTP loopback URL.",
	"unsupported-platform": "Desktop URL handoff is not supported on this platform.",
	"child-process-debug-enabled": "Desktop URL handoff is disabled while Node child process debugging is enabled.",
	"helper-unavailable": "No eligible desktop URL handoff helper is available.",
	"spawn-failed": "Could not start the desktop URL handoff helper.",
	"helper-failed": "The desktop helper did not accept the URL handoff.",
	cancelled: "Desktop URL handoff observation was cancelled.",
} as const;

export class DesktopHandoffError extends Error {
	override readonly name = "DesktopHandoffError";
	readonly kind: keyof typeof failureMessages;
	constructor(kind: keyof typeof failureMessages) {
		super(failureMessages[kind]);
		this.kind = kind;
	}
}

function withinDirectory(path: string, directory: string): boolean {
	const fromDirectory = relative(directory, path);
	return !isAbsolute(fromDirectory) && fromDirectory !== ".." && !fromDirectory.startsWith(`..${sep}`);
}

async function canonicalPath(host: DesktopHandoffDependencies, path: string): Promise<string | undefined> {
	try {
		return await host.realpath(path);
	} catch {
		return undefined;
	}
}

function linuxGio(
	host: DesktopHandoffDependencies,
	path: string | undefined,
	inWorkspace: (path: string) => boolean,
	signal: Readonly<AbortSignal>,
): Promise<{ readonly command: string; readonly path: string } | undefined> {
	const hostPath: string[] = [];
	const entries = (path?.split(delimiter) ?? []).filter((entry) => isAbsolute(entry) && !inWorkspace(entry)).values();
	const firstGio = async (): Promise<{ readonly command: string; readonly path: string } | undefined> => {
		const entry = entries.next();
		if (entry.done === true || signal.aborted) {
			return undefined;
		}
		const directory = await canonicalPath(host, entry.value);
		if (
			directory === undefined ||
			directory.includes(delimiter) ||
			inWorkspace(directory) ||
			!(await host.isDirectory(directory)) ||
			signal.aborted
		) {
			return firstGio();
		}
		const command = await canonicalPath(host, join(directory, "gio"));
		if (command !== undefined && inWorkspace(command)) {
			return firstGio();
		}
		hostPath.push(directory);
		if (command !== undefined && (await host.isExecutableFile(command))) {
			return { command, path: hostPath.join(delimiter) };
		}
		return firstGio();
	};
	return firstGio();
}

function ignoreLateError(): void {
	// A detached helper can still emit an error after we abandon observation.
}

function checkDesktopUrl(url: string): void {
	const target = URL.parse(url);
	if (
		!url.startsWith("http://127.0.0.1:") ||
		target?.href !== url ||
		target.hostname !== "127.0.0.1" ||
		target.port === "" ||
		target.port === "0" ||
		target.username !== "" ||
		target.password !== ""
	) {
		throw new DesktopHandoffError("invalid-url");
	}
}

export async function handoffDesktopUrl(
	url: string,
	signal: Readonly<AbortSignal>,
	host: DesktopHandoffDependencies,
	workspace: string | undefined,
	requireCurrent: () => void,
	cancellationError: () => Error = () => new DesktopHandoffError("cancelled"),
): Promise<void> {
	checkDesktopUrl(url);
	const send = await prepareDesktopPreview(signal, host, workspace, cancellationError);
	return send(url, requireCurrent).completion;
}

export function prepareDesktopPreview(
	signal: Readonly<AbortSignal>,
	host: DesktopHandoffDependencies,
	workspace: string | undefined,
	cancellationError: () => Error = () => new DesktopHandoffError("cancelled"),
): Promise<StaticPreviewSender> {
	return prepareDesktopHandoff(signal, host, workspace, cancellationError, (helper, request, requireCurrent) =>
		observeDesktopHandoff(helper, signal, request, requireCurrent, cancellationError),
	);
}

export async function handoffPrivateReviewUrl(
	url: string,
	signal: Readonly<AbortSignal>,
	host: DesktopHandoffDependencies,
	workspace: string | undefined,
	requireCurrent: () => void,
): Promise<void> {
	const target = URL.parse(url);
	if (target === null || url !== `${target.origin}${reviewFormPath}`) {
		throw new DesktopHandoffError("invalid-url");
	}
	checkDesktopUrl(url);
	const send = await prepareDesktopHandoff(
		signal,
		host,
		workspace,
		() => new DesktopHandoffError("cancelled"),
		(helper, request, check) => observeOwnedDesktopHandoff(helper, signal, request, check),
	);
	return send(url, requireCurrent).completion;
}

async function prepareDesktopHandoff(
	signal: Readonly<AbortSignal>,
	host: DesktopHandoffDependencies,
	workspace: string | undefined,
	cancellationError: () => Error,
	observe: (helper: DesktopHandoffChild, request: string, requireCurrent: () => void) => Promise<void>,
): Promise<StaticPreviewSender> {
	if (signal.aborted) {
		throw cancellationError();
	}
	const { platform, spawn } = host;
	if (platform !== "darwin" && platform !== "linux") {
		throw new DesktopHandoffError("unsupported-platform");
	}
	if (host.childProcessDebugEnabled()) {
		throw new DesktopHandoffError("child-process-debug-enabled");
	}
	if (workspace === undefined || !isAbsolute(workspace)) {
		throw new DesktopHandoffError("helper-unavailable");
	}
	const physicalWorkspace = await canonicalPath(host, workspace);
	if (signal.aborted) {
		throw cancellationError();
	}
	if (physicalWorkspace === undefined) {
		throw new DesktopHandoffError("helper-unavailable");
	}
	const inWorkspace = (path: string) => withinDirectory(path, workspace) || withinDirectory(path, physicalWorkspace);
	if (inWorkspace(desktopHelperCwd)) {
		throw new DesktopHandoffError("helper-unavailable");
	}
	const environment = host.environment();
	const gio = platform === "linux" ? await linuxGio(host, environment["PATH"], inWorkspace, signal) : undefined;
	if (signal.aborted) {
		throw cancellationError();
	}
	if (platform === "linux" && gio === undefined) {
		throw new DesktopHandoffError("helper-unavailable");
	}
	const sessionKeys = platform === "linux" ? linuxDesktopSessionKeys : ["HOME"];
	const entries = [
		`PATH=${gio?.path ?? "/usr/bin:/bin"}`,
		...sessionKeys.flatMap((key) => {
			const value = environment[key];
			return value === undefined ? [] : [`${key}=${value}`];
		}),
	];
	return (url, requireCurrent) => {
		checkDesktopUrl(url);
		const request = JSON.stringify([gio?.command ?? "/usr/bin/open", gio === undefined ? "-u" : "open", url, entries]);
		const start = (): DesktopHandoffChild => {
			try {
				const bootstrap = host.bootstrapPath();
				if (
					Buffer.byteLength(request, "utf8") > MAX_DESKTOP_EXEC_BYTES ||
					!isAbsolute(bootstrap) ||
					!isAbsolute(host.nodeExecutable)
				) {
					throw new DesktopHandoffError("spawn-failed");
				}
				// Node spawn diagnostics observe argv and environment. Only the private stdin contains the request.
				return spawn(host.nodeExecutable, [bootstrap], {
					cwd: desktopHelperCwd,
					detached: true,
					shell: false,
					stdio: ["pipe", "ignore", "ignore"],
					env: {},
				});
			} catch {
				throw new DesktopHandoffError("spawn-failed");
			}
		};
		if (signal.aborted) {
			throw cancellationError();
		}
		requireCurrent();
		return { completion: observe(start(), request, requireCurrent) };
	};
}

function observeOwnedDesktopHandoff(
	helper: DesktopHandoffChild,
	signal: Readonly<AbortSignal>,
	request: string,
	requireCurrent: () => void,
): Promise<void> {
	const handoff = Promise.withResolvers<void>();
	let failure: Readonly<Error> | undefined = undefined;
	const stop = (error: Readonly<Error>): void => {
		if (failure !== undefined) {
			return;
		}
		failure = error;
		helper.stdin.destroy();
		helper.kill("SIGKILL");
	};
	const cancel = (): void => {
		stop(new DesktopHandoffError("cancelled"));
	};
	const failed = (): void => {
		stop(new DesktopHandoffError("spawn-failed"));
	};
	helper.on("error", failed);
	helper.stdin.once("error", failed);
	helper.once("close", (code) => {
		signal.removeEventListener("abort", cancel);
		helper.off("error", failed);
		if (code === 0 && failure === undefined) {
			handoff.resolve();
			return;
		}
		handoff.reject(failure ?? new DesktopHandoffError("helper-failed"));
	});
	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (signal.aborted) {
			cancel();
			return handoff.promise;
		}
		requireCurrent();
		if (failure === undefined) {
			helper.stdin.end(request);
		}
	} catch (error) {
		stop(Error.isError(error) ? error : new DesktopHandoffError("spawn-failed"));
	}
	return handoff.promise;
}

function observeDesktopHandoff(
	helper: DesktopHandoffChild,
	signal: Readonly<AbortSignal>,
	request: string,
	requireCurrent: () => void,
	cancellationError: () => Error,
): Promise<void> {
	const handoff = Promise.withResolvers<void>();
	let settled = false;
	function finish(failure?: Readonly<Error>): void {
		if (settled) {
			return;
		}
		settled = true;
		signal.removeEventListener("abort", cancel);
		helper.stdin.destroy();
		helper.off("exit", exit);
		helper.on("error", ignoreLateError);
		helper.off("error", failed);
		if (failure === undefined) {
			handoff.resolve();
		} else {
			handoff.reject(failure);
		}
	}
	function failed(): void {
		finish(new DesktopHandoffError("spawn-failed"));
	}
	function exit(code: number | null): void {
		finish(code === 0 ? undefined : new DesktopHandoffError("helper-failed"));
	}
	function abandon(failure: Readonly<Error>): void {
		if (!settled) {
			helper.unref();
			finish(failure);
		}
	}
	function cancel(): void {
		abandon(cancellationError());
	}
	helper.on("error", failed);
	helper.once("exit", exit);
	helper.stdin.once("error", failed);
	signal.addEventListener("abort", cancel, { once: true });
	if (signal.aborted) {
		cancel();
		return handoff.promise;
	}
	try {
		requireCurrent();
	} catch (error) {
		abandon(Error.isError(error) ? error : new Error("Desktop handoff admission failed", { cause: error }));
	}
	if (!settled) {
		try {
			helper.stdin.end(request);
		} catch {
			failed();
		}
	}
	return handoff.promise;
}
