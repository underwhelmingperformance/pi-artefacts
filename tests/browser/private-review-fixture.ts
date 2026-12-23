import assert from "node:assert/strict";
import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { on, once } from "node:events";
import { findPackageJSON } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "@playwright/test";
import type { Page, Request, Route } from "@playwright/test";

import type { ViewerCommentInput, ViewerDraftInput } from "../../src/protocol/viewer-comments.ts";
import { testEnvironment } from "../harness/test-profile.ts";
import type { ReviewFixturePhase } from "./private-review-terminal.ts";

export function launchReviewTerminal(
	entry: Readonly<URL>,
	tuiMode: "regular" | "fullscreen",
	scratch: string,
	phase: ReviewFixturePhase,
) {
	const directory = process.env["ARTEFACTS_REVIEW_TERMINALS"];
	const manifest = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
	assert.ok(manifest !== undefined);
	const script = directory === undefined ? entry : join(directory, `${basename(fileURLToPath(entry), ".ts")}.js`);
	return reviewTerminal(() =>
		fork(script, [tuiMode, scratch, phase], {
			env: {
				...testEnvironment(scratch, process.env),
				PI_PACKAGE_DIR: dirname(manifest),
				TMPDIR: scratch,
				TMP: scratch,
				TEMP: scratch,
			},
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		}),
	);
}

export function reviewTerminal(start: () => ChildProcess) {
	const child = start();
	assert.ok(child.stderr);
	let diagnostic = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		diagnostic += chunk;
	});
	const lifetime = new AbortController();
	const exited: Promise<readonly unknown[]> = once(child, "close");
	child.once("close", (code, signal) => {
		lifetime.abort(new Error(`code: ${code ?? "none"}; signal: ${signal ?? "none"}`));
	});
	const messages: AsyncIterator<readonly unknown[]> = on(child, "message", { signal: lifetime.signal });
	return {
		send: (input: string | object) => child.send(input),
		command: (input: string) => {
			child.send(`\u001B[200~${input}\u001B[201~`);
			child.send("\r");
		},
		async reply(kind: string): Promise<unknown> {
			const next = await messages.next().catch((error: unknown) => {
				const close: unknown = lifetime.signal.reason;
				if (close instanceof Error && error instanceof Error && error.cause === close) {
					const message = `Pi terminal fixture closed while awaiting ${kind} (${close.message})`;
					throw new Error([message, diagnostic.trim()].filter(Boolean).join("\n"), { cause: error });
				}
				throw error;
			});
			assert.ok(next.done !== true);
			const [message] = next.value;
			assert.ok(typeof message === "object" && message !== null && "kind" in message && "value" in message);
			assert.equal(message.kind, kind);
			return message.value;
		},
		async quit(stop?: object): Promise<void> {
			if (stop) {
				this.send(stop);
			} else {
				this.command("/quit");
			}
			const [code] = await exited;
			expect(code).toBe(0);
		},
		async [Symbol.asyncDispose](): Promise<void> {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

export async function openPreview(
	page: Readonly<Pick<Page, "goto">>,
	terminal: Readonly<Pick<ReturnType<typeof launchReviewTerminal>, "send" | "reply">>,
): Promise<void> {
	const opened = terminal.reply("opened");
	terminal.send({ openPreview: true });
	const url = await opened;
	assert.ok(typeof url === "string");
	expect(await terminal.reply("preview-ready")).toBe(true);
	await page.goto(url);
}

export async function pairPreview(
	page: Readonly<Pick<Page, "locator" | "getByRole">>,
	terminal: Readonly<Pick<ReturnType<typeof launchReviewTerminal>, "send" | "reply">>,
): Promise<void> {
	const pairingCode = page.locator("#pairing-code");
	await expect(pairingCode).toHaveText(/^[a-f0-9]{8}$/u);
	const code = await pairingCode.textContent();
	assert.ok(code !== null);
	const [first, ...remaining] = code;
	assert.ok(first !== undefined);
	const entry = terminal.reply("pairing-entry");
	terminal.send({ watchPairingEntry: true });
	terminal.send(first);
	assert.strictEqual(await entry, true);
	const paired = terminal.reply("paired");
	for (const character of remaining) {
		terminal.send(character);
	}
	terminal.send("\r");
	expect(await paired).toBe(true);
	await page.getByRole("button", { name: "Continue in this tab", exact: true }).click();
}

export async function closeReview(page: Readonly<Pick<Page, "locator" | "getByRole">>): Promise<void> {
	await page.getByRole("button", { name: "Disconnect comments" }).click();
	await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
}

type CommentRequest = Readonly<Pick<Request, "method" | "url" | "postData">>;
type CommentAction = ViewerCommentInput["action"] | ViewerDraftInput["action"];

export function isCommentAction(request: CommentRequest, action: CommentAction): boolean {
	return (
		request.method() === "POST" &&
		new URL(request.url()).pathname.endsWith("/comments") &&
		new URLSearchParams(request.postData() ?? "").get("action") === action
	);
}

export function isEarlierRead(request: CommentRequest): boolean {
	return isCommentAction(request, "earlier");
}

export async function routeNextComment(
	page: Readonly<Pick<Page, "route" | "unroute">>,
	action: CommentAction,
	handle: (route: Route) => Promise<void>,
	times = 1,
): Promise<void> {
	let remaining = times;
	const intercept = async (route: Route) => {
		if (remaining === 0 || !isCommentAction(route.request(), action)) {
			await route.fallback();
			return;
		}
		remaining--;
		const last = remaining === 0;
		await handle(route);
		if (last) {
			await page.unroute("**/comments", intercept);
		}
	};
	await page.route("**/comments", intercept);
}

export async function publishLaterPreview(
	terminal: Readonly<Pick<ReturnType<typeof launchReviewTerminal>, "reply" | "send">>,
	version: number,
	shape: "targetless" | "source-only" | "targets" = "targets",
): Promise<void> {
	const published = terminal.reply("published-preview");
	terminal.send({ publishLaterPreview: shape });
	expect(await published).toContain(`"version":${version}`);
}
