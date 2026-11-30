import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { on, once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";

function launchPi(tuiMode: "regular" | "fullscreen", scratch: string, phase: "initial" | "source-only" | "resume") {
	const child = fork(new URL("private-review-terminal.ts", import.meta.url), [tuiMode, scratch, phase], {
		env: { ...process.env, PI_OFFLINE: "1", TMPDIR: scratch, TMP: scratch, TEMP: scratch },
		stdio: ["ignore", "ignore", "ignore", "ipc"],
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
					throw new Error(`Pi terminal fixture closed while awaiting ${kind} (${close.message})`, { cause: error });
				}
				throw error;
			});
			assert.ok(next.done !== true);
			const [message] = next.value;
			assert.ok(typeof message === "object" && message !== null && "kind" in message && "value" in message);
			assert.equal(message.kind, kind);
			return message.value;
		},
		async quit(): Promise<void> {
			this.command("/quit");
			const [code] = await exited;
			expect(code).toBe(0);
		},
		async [Symbol.asyncDispose](): Promise<void> {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

test("reports a Pi terminal fixture exit before ready", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-fixture-exit-"));
	await using terminal = launchPi("fullscreen", join(scratch.path, "missing"), "initial");

	await assert.rejects(terminal.reply("ready"), {
		message: "Pi terminal fixture closed while awaiting ready (code: 1; signal: none)",
	});
});

async function pairPreview(
	page: Readonly<Pick<Page, "locator" | "getByRole">>,
	terminal: Readonly<Pick<ReturnType<typeof launchPi>, "send" | "reply">>,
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
	await page.getByRole("button", { name: "Continue review", exact: true }).click();
}

async function failNextContinue(page: Readonly<Pick<Page, "route">>, failure: "read" | "disconnect"): Promise<void> {
	await page.route(
		"**/comments",
		async (route) => {
			const request = route.request();
			expect(new URLSearchParams(request.postData() ?? "").get("action")).toBe("pair");
			const continued = await route.fetch();
			expect(continued.ok()).toBe(true);
			if (failure === "disconnect") {
				await route.abort();
				return;
			}
			await route.fulfill({ status: 503, json: { kind: "error", reason: "unverified" } });
		},
		{ times: 1 },
	);
}

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`adds a local whole-artefact comment from the preview in ${tuiMode} Pi`, async ({ page, context }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-viewer-terminal-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const opened = terminal.reply("opened");
		terminal.send({ openPreview: true });
		const url = await opened;
		assert.ok(typeof url === "string");
		expect(await terminal.reply("preview-ready")).toBe(true);
		await page.goto(url);

		const toolbar = page.getByRole("group", { name: "View mode" });
		const comment = toolbar.getByRole("button", { name: "Comment", exact: true });
		await expect(comment).toBeVisible();
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await expect(frame).toHaveAttribute("sandbox", "");
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();
		const comments = page.getByText("Comments", { exact: true });
		const submitted = page.getByRole("list", { name: "Submitted annotations" });
		await expect(submitted).toBeHidden();
		const requested = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		await page.route(
			"**/comments",
			async (route) => {
				requested.resolve();
				await proceed.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		await comment.focus();
		await page.keyboard.press("Enter");
		await requested.promise;
		const source = toolbar.getByRole("button", { name: "Exact source" });
		try {
			await source.focus();
		} finally {
			proceed.resolve();
		}
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		await expect(page.locator("#pairing-help")).toBeVisible();
		await expect(source).toBeFocused();
		const continueReview = page.getByRole("button", { name: "Continue review", exact: true });
		await page.route(
			"**/comments",
			(route) => route.fulfill({ status: 409, json: { kind: "error", reason: "conflict" } }),
			{ times: 1 },
		);
		await continueReview.click();
		await expect(page.locator("#comment-status")).toHaveText("Could not continue review. Retry Continue review.");
		await continueReview.click();
		await expect(page.locator("#comment-status")).toHaveText("Confirm the pairing code in Pi, then continue.");
		await failNextContinue(page, "read");
		await pairPreview(page, terminal);
		await expect(page.locator("#comment-status")).toHaveText("Could not continue review. Retry Continue review.");
		await expect(page.locator("#pairing-help")).toBeHidden();
		await expect(continueReview).toHaveAccessibleDescription("");
		await continueReview.click();

		const composer = page.getByRole("region", { name: "Whole artefact" });
		await expect(composer).toContainText("Private review");
		await expect(composer).toContainText(/Version 1\b/u);
		const commentText = "<b>Local annotation</b> 🐿️";
		const editor = composer.getByRole("textbox", { name: "Whole-artefact comment" });
		await editor.fill(commentText);
		const add = composer.getByRole("button", { name: "Add comment" });
		await page.route(
			"**/comments",
			(route) =>
				route.fulfill({
					status: 409,
					json: { kind: "error", reason: "stale" },
				}),
			{ times: 1 },
		);
		await add.click();
		await expect(add).toBeDisabled();
		await composer.getByRole("button", { name: "Refresh comments" }).click();
		await expect(editor).toHaveValue(commentText);
		const submission = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await page.route(
			"**/comments",
			async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				await route.abort();
			},
			{ times: 1 },
		);
		await add.click();
		const firstSubmission = await submission;
		await expect(page.locator("#comment-status")).toContainText("Retry Add comment to check the same submission.");
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		await page.route("**/source?*", (route) => route.abort(), { times: 1 });
		await notes.click();
		await expect(page.locator("#selection-status")).toHaveText(
			"Could not read notes.txt. Source and preview unchanged.",
		);
		await expect(editor).toHaveValue(commentText);
		await expect(frame).toBeVisible();
		await notes.click();
		await expect(page.getByRole("heading", { name: "notes.txt", exact: true })).toBeVisible();
		await page.route("**/source", (route) => route.abort(), { times: 1 });
		await page.goBack();
		await expect(page).toHaveURL(url);
		await expect(page.locator("#selection-status")).toHaveText("Could not read index.html. Still showing notes.txt.");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await page.getByRole("button", { name: "Retry source selection" }).click();
		await expect(page.getByRole("heading", { name: "index.html", exact: true })).toBeVisible();
		await expect(editor).toHaveValue(commentText);
		await toolbar.getByRole("button", { name: "Limited source-derived preview" }).click();
		const restoreAfterReload = async () => {
			await page.reload();
			await comment.click();
			await pairPreview(page, terminal);
			await expect(editor).toHaveValue(commentText);
			await expect(editor).not.toBeEditable();
		};
		await restoreAfterReload();
		await restoreAfterReload();
		const replay = page.waitForRequest((request) => request.url().endsWith("/comments") && request.method() === "POST");
		await add.click();
		const retriedSubmission = await replay;
		const originalFields = new URLSearchParams(firstSubmission.postData() ?? "");
		const retriedFields = new URLSearchParams(retriedSubmission.postData() ?? "");
		expect(retriedFields.get("capability")).not.toBe(originalFields.get("capability"));
		originalFields.delete("capability");
		retriedFields.delete("capability");
		expect([...retriedFields]).toStrictEqual([...originalFields]);
		await expect(page.getByRole("status").filter({ hasText: "Comment added locally" })).toBeVisible();
		await expect(submitted).toBeHidden();
		await comments.click();
		await expect(submitted.getByRole("listitem")).toHaveText(commentText);
		await expect(submitted.locator("b")).toHaveCount(0);
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();
		expect(context.pages()).toStrictEqual([page]);
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(page.getByRole("status").filter({ hasText: "Review closed." })).toBeVisible();
		await comments.click();
		await pairPreview(page, terminal);
		await expect(submitted.getByRole("listitem")).toHaveText(commentText);
		await page.reload();
		await comments.click();
		await pairPreview(page, terminal);
		await expect(submitted.getByRole("listitem")).toHaveText(commentText);
		await comment.click();
		const unsaved = "Keep this text after review ends";
		await editor.fill(unsaved);
		await page.route(
			"**/comments",
			async (route) => {
				const original = new URLSearchParams(route.request().postData() ?? "");
				const capability = original.get("capability");
				assert.ok(capability !== null);
				const body = new URLSearchParams({ action: "close", capability }).toString();
				const closed = await route.fetch({ postData: body });
				assert.ok(closed.ok());
				await route.fulfill({ status: 404, json: { kind: "error", reason: "unavailable" } });
			},
			{ times: 1 },
		);
		await add.click();
		const warning = page.getByRole("status").filter({ hasText: "A previous submission may have saved." });
		await expect(warning).toBeVisible();
		await comment.click();
		await pairPreview(page, terminal);
		await expect(editor).toHaveValue(unsaved);
		await expect(warning).toBeVisible();
		await expect(submitted.getByRole("listitem")).toHaveText(commentText);
		await add.click();
		await expect(add).toBeDisabled();
		await expect(page.locator("#comment-status")).toHaveText(
			"Pi can no longer verify this submission. Check Comments before choosing to use a new submission.",
		);
		await composer.getByRole("button", { name: "Use a new submission" }).click();
		await composer.getByRole("button", { name: "Refresh comments" }).click();
		await expect(add).toBeEnabled();
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue(unsaved);
		const close = page.getByRole("button", { name: "Close review" });
		const status = page.locator("#comment-status");
		await close.click();
		await expect(status).toHaveText("Review closed.");
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(unsaved);
		await expect(editor).toHaveJSProperty("readOnly", true);
		await expect(add).toBeDisabled();
		await comment.click();
		await expect(page.locator("#pairing-help")).toBeVisible();
		await failNextContinue(page, "disconnect");
		await pairPreview(page, terminal);
		await expect(status).toHaveText("Could not continue review. Retry Continue review.");
		await expect(close).toBeVisible();
		await close.click();
		await expect(status).toHaveText("Review closed.");
		await expect(comment).toBeFocused();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();

		await comment.click();
		await pairPreview(page, terminal);
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue(unsaved);
		const interruptedText = "Keep this text when Pi cannot be reached";
		await editor.fill(interruptedText);
		const addResponded = Promise.withResolvers<void>();
		const releaseAdd = Promise.withResolvers<void>();
		await page.route(
			"**/comments",
			async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				addResponded.resolve();
				await releaseAdd.promise;
			},
			{ times: 1 },
		);
		await add.click();
		try {
			await addResponded.promise;
			await expect(close).toBeEnabled();
			const abortedAdd = page.waitForEvent(
				"requestfailed",
				(request) => new URLSearchParams(request.postData() ?? "").get("action") === "add",
			);
			await page.route("**/comments", (route) => route.abort(), { times: 1 });
			await close.click();
			await abortedAdd;
			await expect(status).toContainText("Could not confirm that Pi closed review.");
			await expect(editor).toHaveValue(interruptedText);
			await expect(editor).not.toBeEditable();
		} finally {
			releaseAdd.resolve();
		}
		await page.route(
			"**/comments",
			async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				await route.abort();
			},
			{ times: 1 },
		);
		await close.click();
		await expect(status).toContainText("Could not confirm that Pi closed review.");
		await page.getByRole("button", { name: "Dismiss review in this tab" }).click();
		await expect(status).toHaveText(
			"Review dismissed in this tab. Could not confirm that Pi closed review. A previous submission may have saved. Pair with Pi to check the same submission.",
		);
		await expect(close).toBeHidden();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();

		const check = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await check).toBe(true);

		await page.reload();
		await expect(status).toContainText("A previous submission may have saved.");
		await expect(composer).toBeHidden();
		await page.route(
			"**/comments",
			(route) => route.fulfill({ status: 409, json: { kind: "error", reason: "binding-changed" } }),
			{ times: 1 },
		);
		await comments.click();
		await expect(status).toContainText("The binding changed.");
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(interruptedText);
		await expect(editor).toBeEnabled();
		await expect(editor).not.toBeEditable();
		await expect(add).toBeDisabled();
		await expect(comment).toBeDisabled();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();
		await terminal.quit();
	});

	test(`keeps another tab's offer when closing a paired review in ${tuiMode} Pi`, async ({ page, context }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-viewer-tabs-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const opened = terminal.reply("opened");
		terminal.send({ openPreview: true });
		const url = await opened;
		assert.ok(typeof url === "string");
		expect(await terminal.reply("preview-ready")).toBe(true);
		await page.goto(url);
		await page.getByRole("button", { name: "Comment", exact: true }).click();
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const stale = await context.newPage();
		await stale.goto(url);
		const staleComment = stale.getByRole("button", { name: "Comment", exact: true });
		await staleComment.click();
		await expect(stale.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		await failNextContinue(page, "disconnect");
		await pairPreview(page, terminal);
		await expect(page.locator("#comment-status")).toHaveText("Could not continue review. Retry Continue review.");

		await stale.getByRole("button", { name: "Continue review", exact: true }).click();
		await expect(stale.locator("#comment-status")).toHaveText(
			"This pairing is no longer valid. Choose Comment to pair again.",
		);
		await expect(staleComment).toBeFocused();
		await expect(stale).toHaveURL(url);
		await expect(stale.getByTitle("Limited source-derived preview", { exact: true })).toBeVisible();
		await stale.close();

		const second = await context.newPage();
		await second.goto(url);
		await second.getByRole("button", { name: "Comment", exact: true }).click();
		await expect(second.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const offeredCode = await second.locator("#pairing-code").textContent();
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
		await expect(page).toHaveURL(url);
		await expect(page.getByTitle("Limited source-derived preview", { exact: true })).toBeVisible();

		await second.getByRole("button", { name: "Continue review", exact: true }).click();
		await expect(second.locator("#comment-status")).toHaveText("Confirm the pairing code in Pi, then continue.");
		await expect(second.locator("#pairing-code")).toHaveText(offeredCode ?? "");
		await pairPreview(second, terminal);
		await expect(second.getByRole("textbox", { name: "Whole-artefact comment" })).toBeEditable();
		await second.route("**/comments", (route) => route.abort(), { times: 1 });
		const comments = second.getByText("Comments", { exact: true });
		const status = second.locator("#comment-status");
		await comments.click();
		await expect(status).toHaveText("Could not read comments. Try again.");
		await comments.click();
		const read = second.waitForResponse(
			(response) => new URLSearchParams(response.request().postData() ?? "").get("action") === "read",
		);
		await comments.click();
		const response = await read;
		expect(response.ok()).toBe(true);
		await expect(status).toBeEmpty();
		await second.getByRole("button", { name: "Close review" }).click();
		await expect(second.locator("#comment-status")).toHaveText("Review closed.");
		await second.close();
		await terminal.quit();
	});

	test(`adds a local comment from exact source when rendition is unavailable in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-viewer-source-only-"));
		await using terminal = launchPi(tuiMode, scratch.path, "source-only");
		await page.addInitScript(() => {
			Object.defineProperty(globalThis, "sessionStorage", {
				get: () => {
					throw new DOMException("Session storage is unavailable", "SecurityError");
				},
			});
		});
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const opened = terminal.reply("opened");
		terminal.send({ openPreview: true });
		const url = await opened;
		assert.ok(typeof url === "string");
		expect(await terminal.reply("preview-ready")).toBe(true);
		await page.goto(url);
		await expect(page.getByRole("region", { name: "Exact source", exact: true })).toBeVisible();
		await expect(
			page.getByRole("status").filter({ hasText: "Limited source-derived preview unavailable (limit)" }),
		).toBeVisible();
		const toolbar = page.getByRole("group", { name: "View mode" });
		await expect(toolbar.getByRole("button", { name: "Exact source", exact: true, pressed: true })).toBeVisible();
		await expect(toolbar.getByRole("button", { name: "Limited source-derived preview" })).toBeDisabled();
		await expect(page.getByTitle("Limited source-derived preview", { exact: true })).toHaveCount(0);
		const openComment = toolbar.getByRole("button", { name: "Comment", exact: true });
		const starting = Promise.withResolvers<void>();
		const releaseStart = Promise.withResolvers<void>();
		const holdOffer = async (route: Route) => {
			const fields = new URLSearchParams(route.request().postData() ?? "");
			if (fields.get("action") !== "start") {
				await route.fallback();
				return;
			}
			const offered = await route.fetch();
			expect(offered.ok()).toBe(true);
			starting.resolve();
			await releaseStart.promise;
		};
		await page.route("**/comments", holdOffer);
		try {
			await openComment.click();
			await starting.promise;
			const close = page.getByRole("button", { name: "Close review" });
			await expect(close).toBeEnabled();
			const cancelled = page.waitForEvent(
				"requestfailed",
				(request) => new URLSearchParams(request.postData() ?? "").get("action") === "start",
			);
			await close.click();
			await cancelled;
			await expect(page.locator("#comment-status")).toHaveText("Review closed.");
			await expect(page).toHaveURL(url);
			await expect(openComment).toBeFocused();
		} finally {
			releaseStart.resolve();
			await page.unroute("**/comments", holdOffer);
		}
		await openComment.click();
		await pairPreview(page, terminal);
		const composer = page.getByRole("region", { name: "Whole artefact" });
		await expect(composer).toContainText(/Version 1\b/u);
		const editor = composer.getByRole("textbox", { name: "Whole-artefact comment" });
		const add = composer.getByRole("button", { name: "Add comment" });
		const status = page.locator("#comment-status");
		await editor.fill("\t");
		const firstAdd = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await page.route(
			"**/comments",
			async (route) => {
				const refused = await route.fetch();
				expect(refused.status()).toBe(400);
				await route.abort();
			},
			{ times: 1 },
		);
		await add.click();
		await expect(status).toHaveText(
			"Could not verify that the comment was added. Retry Add comment to check the same submission. This tab cannot recover the submission after a reload.",
		);
		const retryAdd = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await add.click();
		const retried = await retryAdd;
		const original = await firstAdd;
		expect(retried.postData()).toBe(original.postData());
		await expect(status).toHaveText("This comment was not accepted. Check the text and try again.");
		await expect(editor).toBeEditable();
		const comment = "Local annotation from exact source";
		await editor.fill(comment);
		await add.click();
		await expect(status).toHaveText("Comment added locally");
		await page.getByText("Comments", { exact: true }).click();
		await expect(page.getByRole("list", { name: "Submitted annotations" }).getByRole("listitem")).toHaveText(comment);
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(status).toHaveText("Review closed.");
		await toolbar.getByRole("button", { name: "Comment", exact: true }).click();
		await pairPreview(page, terminal);
		await editor.fill("Keep this text on the original version");
		await page.route(
			"**/comments",
			async (route) => {
				const fields = new URLSearchParams(route.request().postData() ?? "");
				const capability = fields.get("capability");
				assert.ok(capability !== null);
				const closed = await route.fetch({ postData: new URLSearchParams({ action: "close", capability }).toString() });
				expect(closed.ok()).toBe(true);
				await route.fulfill({ status: 409, json: { kind: "error", reason: "binding-changed" } });
			},
			{ times: 1 },
		);
		await add.click();
		await expect(status).toHaveText(
			"The binding changed. Reopen the artefact from Pi to review the current version. A previous submission may have saved on this version. This tab cannot recover the submission after a reload.",
		);
		await expect(editor).toHaveValue("Keep this text on the original version");
		await expect(editor).not.toBeEditable();
		await expect(add).toBeDisabled();
		await expect(toolbar.getByRole("button", { name: "Comment", exact: true })).toBeDisabled();
		await expect(page.getByRole("region", { name: "Exact source", exact: true })).toBeVisible();
		const checked = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await checked).toBe(true);
		await terminal.quit();
	});

	test(`keeps private drafts separate from submitted annotations in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-terminal-"));
		await using initial = launchPi(tuiMode, scratch.path, "initial");
		let terminal = initial;
		const args = await terminal.reply("ready");
		assert.ok(typeof args === "string");
		const run = async (invocation: string) => {
			const opened = terminal.reply("opened");
			terminal.command(invocation);
			const url = await opened;
			assert.ok(typeof url === "string");
			const launch = new URL(url);
			const target = `${launch.origin}/review`;
			expect(url === target).toBe(true);
			await page.goto(target);
			const code = await page.locator("#pairing-code").textContent();
			assert.ok(code !== null);
			expect(/^[a-f0-9]{8}$/u.test(code)).toBe(true);
			const paired = terminal.reply("paired");
			for (const character of code) {
				terminal.send(character);
			}
			terminal.send("\r");
			expect(await paired).toBe(true);
			const proceed = page.getByRole("button", { name: "Continue to private review" });
			await page.keyboard.press("Tab");
			await expect(proceed).toBeFocused();
			const admission = page.waitForResponse(
				(response) => response.request().method() === "POST" && response.url() === target,
			);
			await page.keyboard.press("Enter");
			const admitted = await admission;
			expect(admitted.status()).toBe(200);
			await expect(proceed).toBeHidden();
			return { wait: () => terminal.reply("closed") };
		};
		const privateText = "\n<i>Private notes</i> 🦊\nA second line with & and quotes.";
		let closed = await run(`/artefacts-review ${args}`);
		const editor = page.getByRole("textbox");
		await expect(editor).toHaveValue("");
		await expect(page.locator("body")).not.toContainText("Authored content");
		await editor.fill(privateText);
		const save = page.getByRole("button", { name: "Save private draft" });
		const form = page.locator("form").filter({ has: editor });
		const action = await form.getAttribute("action");
		assert.ok(action !== null);
		const target = new URL(action, page.url()).href;
		const first = Promise.withResolvers<{ readonly status: number; readonly body: string | null }>();
		await page.route(
			target,
			async (route) => {
				const response = await route.fetch();
				first.resolve({ status: response.status(), body: route.request().postData() });
				await route.fulfill({ status: 204 });
			},
			{ times: 1 },
		);
		const submit = async () => {
			await editor.focus();
			await page.keyboard.press("Tab");
			await expect(save).toBeFocused();
			await page.keyboard.press("Enter");
		};
		const withheld = page.waitForResponse((response) => response.url() === target && response.status() === 204);
		await submit();
		const [lost] = await Promise.all([first.promise, withheld]);
		await expect(editor).toHaveValue(privateText);
		const replay = page.waitForRequest((request) => request.url() === target && request.method() === "POST");
		await submit();
		const resubmitted = await replay;
		expect({
			status: lost.status,
			sameSubmission: lost.body !== null && resubmitted.postData() === lost.body,
		}).toStrictEqual({
			status: 200,
			sameSubmission: true,
		});
		await expect(page.getByRole("heading", { name: "Private draft saved" })).toBeVisible();
		const close = page.getByRole("button", { name: "Close", exact: true });
		await page.keyboard.press("Tab");
		await expect(close).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("heading", { name: "Private draft form closed" })).toBeVisible();
		await closed.wait();

		const comment = "<b>Submitted annotation</b> 🐿️\nSecond line.";
		closed = await run(`/artefacts-review annotate ${args}`);
		await expect(page.getByRole("heading", { name: "Whole-document annotations" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Save private draft" })).toHaveCount(0);
		await expect(page.locator("body")).not.toContainText("Private notes");
		const annotation = page.getByRole("textbox", { name: "Whole-document comment" });
		await expect(annotation).toHaveJSProperty("spellcheck", false);
		await expect(annotation).toHaveAttribute("autocomplete", "off");
		await expect(annotation).toHaveAttribute("autocapitalize", "off");
		await expect(annotation).toHaveAttribute("autocorrect", "off");
		await expect(annotation).toHaveValue("");
		await annotation.fill(comment);
		await annotation.focus();
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Add annotation" })).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("heading", { name: "Annotation added" })).toBeVisible();
		await close.click();
		await expect(page.getByRole("heading", { name: "Annotation form closed" })).toBeVisible();
		await closed.wait();

		const initialCheck = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await initialCheck).toBe(true);
		const sibling = terminal.reply("sibling");
		terminal.send({ persistSibling: true });
		expect(await sibling).toBe(true);
		await terminal.quit();

		await using restarted = launchPi(tuiMode, scratch.path, "resume");
		terminal = restarted;
		expect(await terminal.reply("ready")).toBe(true);
		closed = await run(`/artefacts-review annotate ${args}`);
		const submitted = page.getByRole("list", { name: "Submitted annotations" });
		await expect(submitted.getByRole("listitem")).toHaveText(comment);
		await expect(submitted.locator("b")).toHaveCount(0);
		await expect(page.locator("body")).not.toContainText("Private notes");
		terminal.send("\u001B");
		await closed.wait();
		const tree = terminal.reply("tree");
		terminal.command("/tree");
		await tree;
		const all = terminal.reply("all");
		terminal.send("\u0001");
		await all;
		const branchSummary = terminal.reply("branch-summary");
		terminal.send("fixture-review-point");
		terminal.send("\r");
		await branchSummary;
		const navigated = terminal.reply("navigated");
		terminal.send("\r");
		await navigated;

		closed = await run(`/artefacts-review ${args}`);
		await expect(editor).toHaveValue(privateText);
		terminal.send("\u001B");
		await closed.wait();

		closed = await run(`/artefacts-review discard ${args}`);
		await expect(page.locator("body")).not.toContainText("Private notes");
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Discard private draft" })).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("heading", { name: "Private draft discarded" })).toBeVisible();
		await page.keyboard.press("Tab");
		await expect(close).toBeFocused();
		await page.keyboard.press("Enter");
		await closed.wait();

		closed = await run(`/artefacts-review ${args}`);
		await expect(editor).toHaveValue("");
		terminal.send("\u001B");
		await closed.wait();
		const checked = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await checked).toBe(true);
		await terminal.quit();
	});
}
