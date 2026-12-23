import assert from "node:assert/strict";
import { mkdir, mkdtempDisposable, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";

import { commentPageSize } from "../../src/protocol/viewer-comments.ts";
import { closeReview, isCommentAction, openPreview, pairPreview, routeNextComment } from "./private-review-fixture.ts";
import { addElementPin, holdRenditionLoad, launchPi, smoke, submitComment } from "./private-review-form-fixture.ts";

test("reports a Pi terminal fixture exit before ready", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-fixture-exit-"));
	await using terminal = launchPi("fullscreen", join(scratch.path, "missing"), "initial");

	await assert.rejects(terminal.reply("ready"), {
		message: /^Pi terminal fixture closed while awaiting ready \(code: 1; signal: none\)\n[\s\S]*ENOENT.*missing/u,
	});
});

test("explains how to reopen a session reached through a symbolic link before pairing", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-session-alias-"));
	const alias = join(scratch.path, "alias");
	await mkdir(join(scratch.path, "session"));
	await symlink("session", alias);
	await using terminal = launchPi("regular", alias, "session-alias");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const open = page.getByRole("button", { name: "Whole artefact", exact: true });
	const start = page.waitForResponse((response) => isCommentAction(response.request(), "start"));
	await open.click();
	const response = await start;
	expect(await response.json()).toStrictEqual({ kind: "error", reason: "unsafe-session-path" });
	await expect(page.locator("#comment-status")).toHaveText(
		"Reopen the Pi session using an absolute path without symbolic links. Then reopen the artefact from Pi.",
	);
	await expect(open).toBeDisabled();
	await expect(page.locator("#pairing-code")).toBeEmpty();
	await page.getByRole("button", { name: "Exact source", exact: true }).click();
	await expect(page.getByRole("region", { name: "Exact source", exact: true })).toBeVisible();
	await terminal.quit();
});

test("copies only the current pairing code and unlocks the confirmed tab", async ({ page, context }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pairing-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await page.addInitScript(() => {
		let denied = true;
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText(value: string) {
					if (denied) {
						denied = false;
						return Promise.reject(new DOMException("Clipboard unavailable", "NotAllowedError"));
					}
					document.documentElement.dataset["copied"] = value;
					return Promise.resolve();
				},
			},
		});
	});
	await openPreview(page, terminal);
	const other = await context.newPage();
	await other.goto(page.url());
	await other.getByRole("button", { name: "Whole artefact" }).click();
	await expect(other.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
	await page.getByRole("button", { name: "Whole artefact" }).click();
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	await expect(editor).toBeDisabled();
	const copy = page.getByRole("button", { name: "Copy code" });
	await expect(copy).toBeVisible();
	await expect(copy).toBeFocused();
	await copy.click();
	await expect(page.getByText("Could not copy. Type the code in Pi.")).toBeVisible();
	await page.keyboard.press("Enter");
	await page.keyboard.press("Tab");
	await expect(page.getByRole("button", { name: "Continue in this tab" })).toBeFocused();
	await expect(page.getByText("Code copied.")).toBeVisible();
	const pasted = await page.locator("html").getAttribute("data-copied");
	assert.ok(pasted !== null);
	await expect(page.locator("#pairing-code")).toHaveText(pasted);
	terminal.send("\u001B[19~");
	terminal.send({ watchPairingEntry: true });
	terminal.send("a");
	expect(await terminal.reply("pairing-entry")).toBe(true);
	const paired = terminal.reply("paired");
	terminal.command(pasted);
	expect(await paired).toBe(true);
	await other.getByRole("button", { name: "Continue in this tab" }).click();
	await expect(other.locator("#comment-status")).toContainText("This pairing is no longer valid.");
	await expect(other.getByRole("textbox", { name: "Comment on the page" })).toBeDisabled();
	await expect(other.locator("#submitted-annotations")).toBeEmpty();
	await page.getByRole("button", { name: "Continue in this tab" }).click();
	await expect(copy).toBeHidden();
	await expect(editor).toBeEditable();
	await page.getByText("Comments", { exact: true }).click();
	await expect(page.locator("#submitted-annotations")).toContainText("Comment 20");
	await closeReview(page);
	await terminal.quit();
});

test("shares only confirmed comments with the paired Pi conversation", smoke, async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-send-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const transcript = () => readFile(join(scratch.path, "review.jsonl"), "utf8");
	const original = await transcript();
	const select = page.getByRole("checkbox", { name: "Select comment 1", exact: true });
	await select.check();
	const send = page.getByRole("button", { name: "Share selected…" });
	await send.click();
	const dialog = page.getByRole("dialog", { name: "Send to Pi?" });
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await expect(dialog).toContainText("Comment 20");
	await expect(dialog).toContainText("Private review · Version 1");
	await expect(dialog).toContainText("Pi conversation · Harbour <review>");
	await expect(dialog).not.toContainText("annotation_");
	await expect(dialog).toContainText("Ask Pi for a reply now, or send without requesting one.");
	await expect(dialog.getByText("Whole artefact", { exact: true })).toBeVisible();
	await expect(dialog).not.toContainText("Comment 19");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	expect(await transcript()).toBe(original);
	await send.click();
	await dialog.getByRole("button", { name: "Send only", exact: true }).click();
	await expect(page.locator("#comment-status")).toContainText("Comments sent to Pi.");
	const saved = await transcript();
	const appended = saved.slice(original.length).trim().split("\n");
	expect(appended).toHaveLength(1);
	const message: unknown = JSON.parse(appended[0] ?? "");
	assert.ok(
		typeof message === "object" && message !== null && "content" in message && typeof message.content === "string",
	);
	expect(message.content.match(/Comment [0-9]+/gu)).toStrictEqual(["Comment 20"]);
	await page.reload();
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const row = page.getByRole("list", { name: "Saved comments" }).getByRole("listitem").first();
	await expect(row).toContainText("Sent");
	await expect(row.getByRole("button", { name: "Edit comment" })).toHaveCount(0);
	const replies = row.getByRole("button", { name: "Replies" });
	await replies.click();
	const thread = page.getByRole("dialog", { name: "Replies from Pi" });
	await expect(thread).toContainText("Comment 20");
	await expect(thread).toContainText("No replies yet.");
	await expect(thread.getByRole("button", { name: "Newest replies" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(thread).toBeHidden();
	await expect(replies).toBeFocused();
	await closeReview(page);
	await terminal.quit();
});

test("pages through literal Pi replies to a sent comment in newest-first order", smoke, async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-replies-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const comments = page.getByText("Comments", { exact: true });
	await comments.click();
	await pairPreview(page, terminal);
	await page.getByRole("checkbox", { name: "Select comment 1", exact: true }).check();
	await page.getByRole("button", { name: "Share selected…" }).click();
	const dialog = page.getByRole("dialog", { name: "Send to Pi?" });
	await dialog.getByRole("button", { name: "Send only", exact: true }).click();
	await expect(page.locator("#comment-status")).toContainText("Comments sent to Pi.");
	await comments.click();
	await pairPreview(page, terminal);

	const next = "reply_12345678-1234-8234-8234-123456789abc";
	const oldest = ["<em>Second reply</em> & details", "First reply"];
	const total = commentPageSize + oldest.length;
	const newest = Array.from({ length: commentPageSize }, (_, index) => `Reply ${total - index}`);
	await routeNextComment(
		page,
		"replies",
		async (route) => {
			const before = new URLSearchParams(route.request().postData() ?? "").get("before");
			if (before === null) {
				await route.fulfill({ json: { kind: "replies", comments: newest, next } });
				return;
			}
			expect(before).toBe(next);
			await route.fulfill({ json: { kind: "replies", comments: oldest } });
		},
		3,
	);
	await page.getByRole("button", { name: "Replies", exact: true }).click();
	const thread = page.getByRole("dialog", { name: "Replies from Pi" });
	await expect(thread.locator("blockquote")).toHaveText("Comment 20");
	const items = thread.getByRole("listitem");
	await expect(items).toHaveText(newest);
	const older = thread.getByRole("button", { name: "Older replies" });
	await older.click();
	await expect(items).toHaveText(oldest);
	await expect(items.locator("em")).toHaveCount(0);
	await expect(older).toBeHidden();
	await thread.getByRole("button", { name: "Newest replies" }).click();
	await expect(items).toHaveText(newest);
	await expect(older).toBeVisible();
	await page.keyboard.press("Escape");
	await closeReview(page);
	await terminal.quit();
});

test("previews just the new question and reuses the private comment after cancellation", smoke, async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-ask-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await page.setViewportSize({ width: 1280, height: 800 });
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	const ask = page.locator("#comment-form").getByRole("button", { name: "Ask Pi…", exact: true });
	await expect(ask).toBeHidden();
	await pairPreview(page, terminal);
	await expect(ask).toBeEnabled();
	const transcript = () => readFile(join(scratch.path, "review.jsonl"), "utf8");
	const original = await transcript();
	const frame = page.getByTitle("Limited source-derived preview", { exact: true });
	const bounds = await frame.boundingBox();
	assert.ok(bounds);
	const question = "What explains the total?";
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	await editor.fill(question);
	await ask.press("Enter");
	const dialog = page.getByRole("dialog", { name: "Send to Pi?" });
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await expect(dialog.getByRole("listitem")).toHaveText([`Whole artefact${question}`]);
	await page.keyboard.press("Escape");
	const notes = page.getByRole("list", { name: "Saved comments" });
	const saved = notes.getByRole("listitem").filter({ hasText: question });
	await expect(saved).toHaveText([`${question}Ask Pi…`]);
	expect(await transcript()).toBe(original);
	await notes.getByRole("checkbox", { name: "Select comment 2", exact: true }).check();
	await saved.getByRole("button", { name: "Ask Pi…", exact: true }).click();
	await expect(dialog.getByRole("listitem")).toHaveText([`Whole artefact${question}`]);
	await dialog.getByRole("button", { name: "Send only", exact: true }).click();
	await expect(page.locator("#comment-status")).toContainText("Comments sent to Pi.");
	expect(await frame.boundingBox()).toStrictEqual(bounds);
	const updated = await transcript();
	const appended = updated.slice(original.length);
	expect(appended).toContain(question);
	expect(appended).not.toContain("Comment 20");
	await terminal.quit();
});

test("returns to the private note when the draft check fails before sending", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefact-draft-check-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const question = "Could you explain this?";
	await page.getByRole("textbox", { name: "Comment on the page" }).fill(question);
	await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
	await routeNextComment(page, "draft", (route) => route.abort());
	await page.locator("#ask-comment").click();
	const retry = page.getByRole("button", { name: "Retry draft" });
	await expect(retry).toBeFocused();
	await expect(page.getByRole("dialog")).toBeHidden();
	await retry.click();
	const saved = page.getByRole("list", { name: "Saved comments" }).getByRole("listitem").filter({ hasText: question });
	await saved.getByRole("button", { name: "Ask Pi…" }).click();
	await expect(page.getByRole("dialog").getByRole("listitem")).toHaveText([`Whole artefact${question}`]);
	await page.keyboard.press("Escape");
	await closeReview(page);
	await terminal.quit();
});

test("leaves focus on Source if the reader moves away while Ask Pi saves a note", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-ask-focus-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	await page.getByRole("textbox", { name: "Comment on the page" }).fill("Can you explain the formula?");
	const source = page.getByRole("button", { name: "Exact source", exact: true });
	await routeNextComment(page, "add", async (route) => {
		const response = await route.fetch();
		await source.focus();
		await route.fulfill({ response });
	});
	await page.locator("#ask-comment").click();
	await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
	await expect(source).toBeFocused();
	await expect(page.getByRole("dialog")).toBeHidden();
	await closeReview(page);
	await terminal.quit();
});

for (const change of ["deletion", "pending delivery"] as const) {
	test(`checks the current comments when a private save predates ${change}`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-private-status-"));
		await using terminal = launchPi("regular", scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		await page.getByRole("textbox", { name: "Comment on the page" }).fill("Check the figure");
		const save = page.getByRole("button", { name: "Keep private" });
		await routeNextComment(page, "add", async (route) => {
			await route.fetch();
			await route.abort();
		});
		await save.click();
		await expect(page.locator("#comment-status")).toContainText("Try saving again");
		await routeNextComment(page, "add", async (route) => {
			const response = await route.fetch();
			const result: unknown = await response.json();
			assert.ok(
				typeof result === "object" && result !== null && "revision" in result && typeof result.revision === "number",
			);
			assert.ok("comments" in result && Array.isArray(result.comments));
			const comments: readonly unknown[] = result.comments;
			const [note] = comments;
			assert.ok(typeof note === "object" && note !== null);
			const feedback = { status: "pending", batchId: "batch_12345678-1234-4234-8234-123456789abc" };
			const current =
				change === "deletion" ? { revision: result.revision + 1, comments: [] } : { comments: [{ ...note, feedback }] };
			const json = { ...result, ...current, addedAnnotationId: undefined };
			await route.fulfill({ response, json });
		});
		await save.click();
		await expect(page.locator("#comment-status")).toHaveText("Note saved. Open Comments to check its status.");
		await expect(page.getByRole("dialog")).toBeHidden();
		await closeReview(page);
		await terminal.quit();
	});
}

test("checks an inconsistent save before previewing and never retries an interrupted send", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-ask-retry-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const question = "How is this calculated?";
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	await editor.fill(question);
	await routeNextComment(page, "add", async (route) => {
		const response = await route.fetch();
		const result: unknown = await response.json();
		assert.ok(typeof result === "object" && result !== null && "comments" in result && Array.isArray(result.comments));
		const comments: readonly unknown[] = result.comments;
		const [, other] = comments;
		assert.ok(typeof other === "object" && other !== null && "annotationId" in other);
		await route.fulfill({ response, json: { ...result, addedAnnotationId: other.annotationId } });
	});
	const ask = page.locator("#ask-comment");
	await ask.click();
	await expect(page.locator("#comment-status")).toContainText("Try saving again");
	await expect(page.getByRole("dialog")).toBeHidden();
	await expect(editor).toHaveValue(question);
	await ask.click();
	const dialog = page.getByRole("dialog", { name: "Send to Pi?" });
	await expect(dialog.getByRole("listitem")).toHaveText([`Whole artefact${question}`]);
	await routeNextComment(page, "ask", (route) => route.abort());
	await dialog.getByRole("button", { name: "Ask Pi", exact: true }).click();
	await expect(page.locator("#comment-status")).toHaveText(
		"Could not confirm delivery. Reopen the artefact from Pi and reconnect in Comments. If you see Sent, Pi received your comment. Use Check delivery if available. Editable notes are still private.",
	);
	await expect(dialog).toBeHidden();
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const notes = page.getByRole("list", { name: "Saved comments" });
	await expect(notes.getByRole("listitem").filter({ hasText: question })).toHaveText([`${question}Ask Pi…`]);
	await closeReview(page);
	await terminal.quit();
});

test("returns to reading after Keep private and lets the reader choose what to send", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-read-after-comment-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await page.setViewportSize({ width: 1024, height: 620 });
	await openPreview(page, terminal);
	const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
	await whole.click();
	await pairPreview(page, terminal);
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	await editor.fill("Tighten the conclusion");
	await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
	await expect(editor).toBeEditable();
	await page.getByRole("button", { name: "Keep private" }).press("Enter");
	await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
	await expect(page.locator("#comment-composer")).toBeHidden();
	const review = page.getByText("Comments", { exact: true });
	await expect(review).toBeFocused();
	await expect(review).toBeInViewport({ ratio: 1 });
	const frame = page.getByTitle("Limited source-derived preview", { exact: true });
	await expect(frame).toBeInViewport({ ratio: 0.5 });
	await page.keyboard.press("Enter");
	const select = page.getByRole("checkbox", { name: "Select comment 1", exact: true });
	await expect(select).toBeEnabled();
	await expect(select).not.toBeChecked();
	await expect(page.getByRole("button", { name: "Share selected…" })).toBeDisabled();
	await whole.press("Enter");
	await expect(editor).toBeFocused();
	await expect(editor).toHaveValue("");
	await closeReview(page);
	await terminal.quit();
});

test("sends a pin after reopening the editor on its element", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-send-pin-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const context = "<em>Original context</em> & details";
	await addElementPin(page, preview, context, "Check this paragraph");
	await page.getByRole("button", { name: "Point on page", exact: true }).click();
	await expect(page.getByRole("status", { name: "Element picker" })).toContainText("Keyboard:");
	await preview.getByText(context, { exact: true }).click();
	const editor = page.getByRole("textbox", { name: "Comment on this detail" });
	await expect(editor).toBeEditable();
	await expect(editor).toHaveAccessibleDescription(/Original context/u);
	const select = page.getByRole("checkbox", { name: "Select comment 1", exact: true });
	await expect(select).toBeEnabled();
	await select.check();
	const send = page.getByRole("button", { name: "Share selected…" });
	await editor.fill("Keep my private draft");
	await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
	await editor.fill("");
	await expect(page.locator("#draft-status")).toContainText("The saved draft remains");
	await send.click();
	const dialog = page.getByRole("dialog", { name: "Send to Pi?" });
	const pin = dialog.getByRole("listitem");
	await expect(pin.getByText("Check this paragraph", { exact: true })).toBeVisible();
	await expect(pin.locator("blockquote")).toHaveText(context);
	await pin.getByText("Location details").press("Enter");
	await expect(pin).toContainText("Element ID example<id>");
	await expect(pin).not.toContainText(/Node ID|Comment ID|annotation_|[a-f0-9]{64}/u);
	await expect(dialog).toContainText(/Pi conversation · Started \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/u);
	await expect(pin).toContainText(/Relative position x [\d.]+, y [\d.]+/u);
	await dialog.getByRole("button", { name: "Send only", exact: true }).click();
	await expect(page.locator("#comment-status")).toContainText("Comments sent to Pi.");
	await terminal.quit();
});

test("shows the selected passage and offset before sharing a text comment", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-send-quote-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	await expect(page.getByRole("button", { name: "Point on page", exact: true })).toBeEnabled();
	await preview.getByRole("heading", { name: "Demo report" }).evaluate((heading) => {
		const text = heading.firstChild;
		if (!text) {
			throw new Error("Missing report heading");
		}
		document.getSelection()?.setBaseAndExtent(text, 5, text, 11);
	});
	await page.getByRole("button", { name: "Comment on selection" }).click();
	await page.getByRole("textbox", { name: "Comment on this text" }).fill("Use a more specific title");
	await submitComment(page, page.getByRole("button", { name: "Keep private" }), "Use a more specific title");
	await page.getByRole("checkbox", { name: "Select comment 1", exact: true }).check();
	await page.getByRole("button", { name: "Share selected…" }).press("Enter");
	const dialog = page.getByRole("dialog", { name: "Send to Pi?" });
	await expect(dialog.locator("blockquote")).toHaveText("report");
	await expect(dialog.getByText("Use a more specific title", { exact: true })).toBeVisible();
	await dialog.getByText("Location details").press("Enter");
	await expect(dialog).toContainText("Start offset 5");
	await page.keyboard.press("Escape");
	await closeReview(page);
	await terminal.quit();
});

test("returns missing comments to private editing and requires a new selection after Check delivery", async ({
	page,
}) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-released-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	await expect(page.getByRole("textbox", { name: "Comment on the page" })).toBeEditable();
	const transcript = () => readFile(join(scratch.path, "review.jsonl"), "utf8");
	const original = await transcript();
	await routeNextComment(page, "read", async (route) => {
		const response = await route.fetch();
		const result: unknown = await response.json();
		assert.ok(typeof result === "object" && result !== null && "comments" in result && Array.isArray(result.comments));
		const comments: readonly unknown[] = result.comments;
		const [first, ...rest] = comments;
		assert.ok(typeof first === "object" && first !== null);
		const feedback = { status: "pending", batchId: "batch_12345678-1234-4234-8234-123456789abc" };
		await route.fulfill({ response, json: { ...result, comments: [{ ...first, feedback }, ...rest] } });
	});
	await page.getByText("Comments", { exact: true }).click();
	const check = page.getByRole("button", { name: "Check delivery" });
	await expect(check).toHaveAccessibleDescription(/private again/u);
	const other = page.getByRole("checkbox", { name: "Select comment 2", exact: true });
	await other.check();
	const send = page.getByRole("button", { name: "Share selected…" });
	await expect(send).toBeEnabled();
	await routeNextComment(page, "check-send", (route) =>
		route.fulfill({ json: { kind: "feedback", status: "released" } }),
	);
	await check.press("Enter");
	await expect(page.locator("#comment-status")).toContainText("private again");
	const first = page.getByRole("list", { name: "Saved comments" }).getByRole("listitem").first();
	await expect(first.getByRole("button", { name: "Edit comment" })).toBeEnabled();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(other).not.toBeChecked();
	await expect(send).toBeDisabled();
	expect(await transcript()).toBe(original);
	await first.getByRole("checkbox").check();
	await send.click();
	const dialog = page.getByRole("dialog", { name: "Send to Pi?" });
	await expect(dialog).toContainText("Comment 20");
	await expect(dialog).not.toContainText("Comment 19");
	await dialog.getByRole("button", { name: "Send only", exact: true }).click();
	await expect(page.locator("#comment-status")).toContainText("Comments sent to Pi.");
	await terminal.quit();
});

test("edits and deletes an unsent comment without replacing a separate draft", smoke, async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-local-edit-"));
	await using terminal = launchPi("regular", scratch.path, "pin-layout");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const draft = page.getByRole("textbox", { name: "Comment on the page" });
	await draft.fill("Original");
	await submitComment(page, page.getByRole("button", { name: "Keep private" }), "Original");
	await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await draft.fill("Keep my draft");
	await Promise.all([
		page.waitForResponse((response) => isCommentAction(response.request(), "read")),
		page.getByText("Comments", { exact: true }).click(),
	]);
	const row = page.getByRole("list", { name: "Saved comments" }).getByRole("listitem");
	await expect(row).toHaveText(["OriginalAsk Pi…"]);
	const edit = row.getByRole("button", { name: "Edit comment" });
	await expect(edit).toBeEnabled();
	await edit.focus();
	await page.keyboard.down("Enter");
	const dialog = page.getByRole("dialog");
	const editor = dialog.getByRole("textbox");
	await expect(editor).toBeFocused();
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(editor).toHaveValue("Original");
	await editor.fill("Revised");
	await routeNextComment(page, "edit", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		await route.abort();
	});
	await dialog.getByRole("button", { name: "Save changes" }).click();
	await expect(editor).toHaveValue("Revised");
	await dialog.getByRole("button", { name: "Retry save" }).focus();
	await page.keyboard.down("Enter");
	await expect(row).toHaveText(["RevisedAsk Pi…"]);
	await expect(edit).toBeFocused();
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(dialog).toBeHidden();
	const remove = row.getByRole("button", { name: "Delete comment" });
	await remove.click();
	await expect(dialog.getByText("Whole artefact", { exact: true })).toBeVisible();
	await expect(dialog.getByText("Revised", { exact: true })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(remove).toBeFocused();
	await remove.click();
	await dialog.getByRole("button", { name: "Delete comment" }).click();
	await expect(page.getByText("No comments yet.")).toBeVisible();
	await expect(draft).toHaveValue("Keep my draft");
	await closeReview(page);
	await terminal.quit();
});

test("corrects a rejected edit and checks its receipt when the page changes after saving", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-correct-edit-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const row = page.getByRole("list", { name: "Saved comments" }).getByRole("listitem").first();
	await row.getByRole("button", { name: "Edit comment" }).click();
	const dialog = page.getByRole("dialog");
	const editor = dialog.getByRole("textbox");
	await editor.fill("two\twords");
	const save = dialog.getByRole("button", { name: "Save changes" });
	await save.click();
	await expect(dialog.getByRole("status")).toHaveText("Remove control characters such as tabs and try again.");
	await expect(editor).toBeEditable();
	await expect(editor).toHaveValue("two\twords");
	await editor.fill("two words");
	await routeNextComment(page, "edit", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		await route.fulfill({ status: 409, json: { kind: "error", reason: "conflict" } });
	});
	await save.click();
	await dialog.getByRole("button", { name: "Retry save" }).click();
	await expect(row).toHaveText("two wordsAsk Pi…");
	await closeReview(page);
	await terminal.quit();
});

test("keeps an unconfirmed edit available to copy after Stop waiting", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-stop-edit-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	await page.getByRole("button", { name: "Edit comment" }).first().click();
	const dialog = page.getByRole("dialog");
	const editor = dialog.getByRole("textbox");
	await editor.fill("Keep this until I know what happened");
	const waiting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await routeNextComment(page, "edit", async (route) => {
		waiting.resolve();
		await release.promise;
		await route.abort();
	});
	try {
		await dialog.getByRole("button", { name: "Save changes" }).click();
		await waiting.promise;
		await dialog.getByRole("button", { name: "Stop waiting" }).focus();
		await page.keyboard.down("Enter");
		await expect(dialog.getByRole("button", { name: "Retry save" })).toBeFocused();
		await page.keyboard.down("Enter");
		await page.keyboard.up("Enter");
		await expect(dialog.getByRole("status")).toContainText("The change may have been saved.");
		await expect(editor).toHaveValue("Keep this until I know what happened");
		await expect(editor).toHaveJSProperty("readOnly", true);
		await expect(dialog.getByRole("button", { name: "Retry save" })).toBeEnabled();
		await dialog.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(dialog).toBeHidden();
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
	} finally {
		release.resolve();
	}
	await terminal.quit();
});

test("blocks changes until a stale comment page has refreshed", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-refresh-edit-"));
	await using terminal = launchPi("regular", scratch.path, "comments");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const edit = page.getByRole("button", { name: "Edit comment" }).first();
	await edit.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("textbox").fill("Local change");
	await routeNextComment(page, "edit", (route) =>
		route.fulfill({ status: 409, json: { kind: "error", reason: "stale" } }),
	);
	await dialog.getByRole("button", { name: "Save changes" }).focus();
	await page.keyboard.down("Enter");
	await expect(dialog.getByRole("button", { name: "Refresh comments" })).toBeFocused();
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(dialog.getByRole("textbox")).toHaveValue("Local change");
	await routeNextComment(page, "read", (route) => route.abort());
	await dialog.getByRole("button", { name: "Refresh comments" }).click();
	await expect(page.locator("#comment-status")).toHaveText("Could not read comments. Try again.");
	await expect(edit).toBeDisabled();
	await expect(page.getByRole("button", { name: "Delete comment" }).first()).toBeDisabled();
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await expect(page.getByRole("button", { name: "Keep private" })).toBeDisabled();
	await page.getByRole("button", { name: "Refresh comments" }).click();
	await expect(edit).toBeEnabled();
	await closeReview(page);
	await terminal.quit();
});

async function failNextContinue(
	page: Readonly<Pick<Page, "route" | "unroute">>,
	failure: "read" | "disconnect",
): Promise<void> {
	await routeNextComment(page, "pair", async (route) => {
		const continued = await route.fetch();
		expect(continued.ok()).toBe(true);
		if (failure === "disconnect") {
			await route.abort();
			return;
		}
		await route.fulfill({ status: 503, json: { kind: "error", reason: "unverified" } });
	});
}

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`requires a fresh code comparison after the first review expires in ${tuiMode} Pi`, async ({
		page,
		context,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-confirm-"));
		await using terminal = launchPi(tuiMode, scratch.path, "comments");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const request = async (tab: Readonly<Pick<Page, "locator" | "getByRole">>) => {
			terminal.send({ watchOffer: true });
			expect(await terminal.reply("watching")).toBe(true);
			await tab.getByRole("button", { name: "Whole artefact" }).click();
			await expect(tab.locator("#pairing-help")).toContainText("F8");
			expect(await terminal.reply("offered")).toBe(true);
		};
		const compare = async (tab: Readonly<Pick<Page, "locator">>) => {
			terminal.send("\u001B[19~");
			const code = await terminal.reply("compared");
			assert.ok(typeof code === "string");
			await expect(tab.locator("#pairing-code")).toHaveText(code);
		};
		const other = await context.newPage();
		await other.goto(page.url());
		await request(other);
		await compare(other);
		terminal.send({ expireReview: true });
		expect(await terminal.reply("expired")).toBe(true);
		await request(page);
		terminal.send("\r");
		await compare(page);
		const proceed = page.getByRole("button", { name: "Continue in this tab" });
		await proceed.click();
		await expect(page.locator("#comment-status")).toHaveText("Confirm the pairing code in Pi, then continue.");
		const editor = page.getByRole("textbox", { name: "Comment on the page" });
		await expect(editor).toBeDisabled();
		await expect(page.locator("#submitted-annotations")).toBeEmpty();
		terminal.send("\r");
		expect(await terminal.reply("paired")).toBe(true);
		await proceed.click();
		await expect(editor).toBeEditable();
		await page.getByText("Comments", { exact: true }).click();
		await expect(page.locator("#submitted-annotations")).toContainText("Comment 20");
		await other.getByRole("button", { name: "Continue in this tab" }).click();
		await expect(other.locator("#comment-status")).toContainText("This pairing is no longer valid.");
		await expect(other.locator("#submitted-annotations")).toBeEmpty();
		await closeReview(page);
		terminal.send({ check: true });
		expect(await terminal.reply("checked")).toBe(true);
		await terminal.quit();
	});

	test(`switches an unsent pin draft to Whole artefact after acknowledged Close in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-close-whole-draft-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		const first = page
			.getByTitle("Limited source-derived preview", { exact: true })
			.contentFrame()
			.getByRole("heading", { name: "First target", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		await expect(first).toBeFocused();
		await page.keyboard.press("Enter");
		const pinEditor = page.getByRole("textbox", { name: "Comment on this detail" });
		await expect(pinEditor).toHaveAccessibleDescription(/First target/u);
		const draft = "Keep this draft as a whole-artefact comment";
		await pinEditor.fill(draft);
		await closeReview(page);
		await expect(pinEditor).toHaveValue(draft);
		await expect(pinEditor).toHaveAccessibleDescription(/choose Point on page again/u);

		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		await whole.click();
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		await expect(pinEditor).toHaveValue(draft);
		await expect(pinEditor).toHaveJSProperty("readOnly", true);
		await expect(page.getByRole("button", { name: "Keep private" })).toBeDisabled();
		await pairPreview(page, terminal);
		await expect(pinEditor).toHaveAccessibleDescription(/First target/u);
		await whole.click();
		const composer = page.getByRole("region", { name: "Whole artefact" });
		await expect(composer).toBeVisible();
		const editor = composer.getByRole("textbox", { name: "Comment on the page" });
		const add = composer.getByRole("button", { name: "Keep private" });
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue(draft);
		await expect(add).toBeEnabled();
		const submitted = page.waitForRequest((request) => isCommentAction(request, "add"));
		await add.click();
		const request = await submitted;
		const body = new URLSearchParams(request.postData() ?? "");
		expect([body.get("action"), body.get("comment"), body.has("pin")]).toStrictEqual(["add", draft, false]);
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		await page.getByText("Comments", { exact: true }).click();
		const comments = page.getByRole("list", { name: "Saved comments" });
		await expect(comments.getByRole("listitem")).toHaveText([`${draft}Ask Pi…`]);
		await closeReview(page);
		await terminal.quit();
	});

	test.describe(`Comment history in ${tuiMode} Pi`, () => {
		const resources = new AsyncDisposableStack();
		const review: { terminal?: ReturnType<typeof launchPi> } = {};

		test.beforeAll("Prepare two full pages of submitted comments", async () => {
			const prefix = join(tmpdir(), "artefacts-pick-comment-cursor-");
			const scratch = resources.use(await mkdtempDisposable(prefix));
			const terminal = resources.use(launchPi(tuiMode, scratch.path, "comments"));
			review.terminal = terminal;
			assert.ok(typeof (await terminal.reply("ready")) === "string");
		});

		test.afterAll(async () => {
			await resources.disposeAsync();
		});

		test("preserves the displayed Comments continuation through Pick", smoke, async ({ page }) => {
			const { terminal } = review;
			assert.ok(terminal);
			await openPreview(page, terminal);
			await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
			await pairPreview(page, terminal);
			const editor = page.getByRole("textbox", { name: "Comment on the page" });
			const add = page.getByRole("button", { name: "Keep private" });
			await editor.fill("Comment 21");
			await submitComment(page, add, "Comment 21");
			await expect(page.locator("#comment-composer")).toBeHidden();
			await page.getByText("Comments", { exact: true }).click();
			const older = page.getByRole("button", { name: "Older comments" });
			const items = page.getByRole("list", { name: "Saved comments" }).getByRole("listitem");
			await older.click();
			const middle = Array.from({ length: 10 }, (_, index) => `Comment ${11 - index}Ask Pi…`);
			await expect(items).toHaveText(middle);
			const pick = page.getByRole("button", { name: "Point on page", exact: true });
			const heading = page
				.getByTitle("Limited source-derived preview", { exact: true })
				.contentFrame()
				.getByRole("heading", { name: "Demo report", exact: true });
			await pick.click();
			await expect(heading).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(page.getByRole("textbox", { name: "Comment on this detail" })).toHaveAccessibleDescription(
				/Demo report/u,
			);
			await expect(items).toHaveText(middle);
			await older.click();
			await expect(items).toHaveText(["Comment 1Ask Pi…"]);
			await expect(older).toBeHidden();
			await closeReview(page);
			await terminal.quit();
		});
	});

	test(`keeps an owned selection during a Comments read in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-comment-read-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const first = preview.getByRole("heading", { name: "First target", exact: true });
		const disclosure = preview.getByText("Disclosure", { exact: true });
		const editor = page.getByRole("textbox", { name: "Comment on this detail" });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		await expect(first).toBeFocused();
		await page.keyboard.press("Enter");
		await editor.fill("Use the newly selected target");
		await pick.click();
		await expect(first).toBeFocused();
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await routeNextComment(page, "read", async (route) => {
			requested.resolve();
			await release.promise;
			await route.continue();
		});
		try {
			await page.getByText("Comments", { exact: true }).click();
			await requested.promise;
			await expect(pick).toHaveAttribute("aria-pressed", "true");
			await disclosure.click();
			await expect(pick).toHaveAttribute("aria-pressed", "false");
		} finally {
			release.resolve();
		}
		await expect(editor).toHaveAccessibleDescription(/Disclosure/u);
		await expect(editor).toHaveValue("Use the newly selected target");
		await expect(editor).toBeFocused();
		await page.getByRole("button", { name: "Keep private" }).click();
		await expect(page.getByRole("button", { name: "Locate Disclosure" })).toBeVisible();
		await closeReview(page);
		await terminal.quit();
	});

	test(`invalidates a selection at same-URL departure and preserves an exact Add in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await holdRenditionLoad(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-departure-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const root = page.locator("html");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const heading = frame.contentFrame().getByRole("heading", { name: "Demo report" });
		const editor = page.getByRole("textbox", { name: "Comment on this detail" });
		const add = page.getByRole("button", { name: "Keep private" });
		const status = page.locator("#comment-status");
		const select = async () => {
			await pick.click();
			await expect(heading).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(editor).toBeFocused();
			await expect(add).toBeEnabled();
		};
		const reload = async () => {
			await root.evaluate((node) => {
				node.dataset["holdRenditionLoad"] = "hold";
			});
			await heading.evaluate(() => {
				location.reload();
			});
			await expect(root).toHaveAttribute("data-hold-rendition-load", "held");
		};
		await select();
		await editor.fill("Keep this private draft");
		await reload();
		await expect.soft(add).toBeDisabled();
		await expect.soft(editor).toHaveAccessibleDescription(/choose Point on page again/u);
		await expect(editor).toHaveValue("Keep this private draft");
		await root.evaluate(() => dispatchEvent(new Event("release-rendition-load")));
		await select();
		const addBody = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		await routeNextComment(page, "add", async (route) => {
			const body = route.request().postData() ?? "";
			expect(new URLSearchParams(body).get("action")).toBe("add");
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			addBody.resolve(body);
			await release.promise;
			await route.abort();
		});
		try {
			await add.click();
			await addBody.promise;
			await reload();
		} finally {
			release.resolve();
		}
		await expect(status).toContainText("Try saving again to check the same submission.");
		const replay = page.waitForRequest((request) => isCommentAction(request, "add"));
		await add.click();
		const replayed = await replay;
		expect(replayed.postData()).toBe(await addBody.promise);
		await expect(status).toHaveText("Saved privately. Not sent to Pi.");
		await root.evaluate(() => dispatchEvent(new Event("release-rendition-load")));
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps whole-artefact review without an element picker in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-empty-layout-"));
		await using terminal = launchPi(tuiMode, scratch.path, "no-targets");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await expect(frame.contentFrame().getByText("Plain preview", { exact: true })).toBeVisible();
		await expect(page.getByRole("button", { name: "Point on page", exact: true })).toHaveCount(0);
		await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const source = page.getByRole("region", { name: "Exact source", exact: true });
		await expect(source).toBeVisible();
		await expect(source.locator("code")).toContainText("<span>Plain preview</span>");
		await page.getByRole("button", { name: "Whole artefact", exact: true }).press("Enter");
		await pairPreview(page, terminal);
		const composer = page.getByRole("region", { name: "Whole artefact" });
		await composer.getByRole("textbox", { name: "Comment on the page" }).fill("A whole-artefact note");
		await composer.getByRole("button", { name: "Keep private" }).click();
		await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();
		await closeReview(page);
		await terminal.quit();
	});

	test(`resumes from a visible instruction when pairing began from Pick in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-pairing-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await expect(pick).toBeEnabled();
		await pick.press("Enter");
		await pairPreview(page, terminal);
		const status = page.getByText("Connected. Choose Point on page and select a detail.", { exact: true });
		await expect(status).toBeFocused();
		await expect(status).toBeInViewport();
		await expect(pick).toBeEnabled();
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		await expect(page.getByRole("region", { name: "Selected detail" })).toBeHidden();
		await pick.press("Enter");
		const target = page
			.getByTitle("Limited source-derived preview", { exact: true })
			.contentFrame()
			.getByRole("heading", { name: "Demo report" });
		await expect(target).toBeFocused();
		await page.keyboard.press("Escape");
		await closeReview(page);

		await pick.click();
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await routeNextComment(page, "pair", async (route) => {
			requested.resolve();
			await release.promise;
			await route.continue();
		});
		const showPreview = page.getByRole("button", { name: "Limited source-derived preview", exact: true });
		try {
			await pairPreview(page, terminal);
			await requested.promise;
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await showPreview.click();
		} finally {
			release.resolve();
		}
		await expect(page.getByRole("button", { name: "Continue in this tab", exact: true })).toBeHidden();
		await expect(pick).toBeEnabled();
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		await expect(status).toBeHidden();
		await expect(showPreview).toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps comments readable but suspends pin controls after unverified Close in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-close-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await expect(pick).toBeEnabled();
		await pick.press("Enter");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const target = frame.contentFrame().getByRole("heading", { name: "Demo report" });
		await expect(target).toBeFocused();
		await page.keyboard.press("Enter");
		const composer = page.getByRole("region", { name: "Selected detail" });
		const comment = "Still readable after Close could not be verified";
		await composer.getByRole("textbox").fill(comment);
		await composer.getByRole("button", { name: "Keep private" }).click();
		await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();
		await frame.scrollIntoViewIfNeeded();
		const marker = page.getByRole("button", { name: /^Show comment on Demo report/u });
		await expect(marker).toBeVisible();
		await marker.click();
		const item = page.getByRole("listitem").filter({ hasText: comment });
		const locate = item.getByRole("button", { name: "Locate Demo report" });
		await expect(locate).toBeFocused();
		const bodies: (string | null)[] = [];
		await routeNextComment(
			page,
			"close",
			async (route) => {
				const body = route.request().postData();
				expect(new URLSearchParams(body ?? "").get("action")).toBe("close");
				bodies.push(body);
				if (bodies.length === 2) {
					const response = await route.fetch();
					expect(response.ok()).toBe(true);
				}
				await route.abort();
			},
			2,
		);
		const close = page.getByRole("button", { name: "Disconnect comments" });
		const status = page.locator("#comment-status");
		const unavailable = "Pi didn’t confirm the disconnection. Try again or hide comments in this tab.";
		await close.click();
		await expect(status).toHaveText(unavailable);
		await expect(item).toBeVisible();
		await expect(pick).toBeDisabled();
		await expect(locate).toBeDisabled();
		await expect(marker).toBeHidden();
		await close.click();
		await expect(status).toHaveText(unavailable);
		expect(bodies).toHaveLength(2);
		expect(bodies[1]).toBe(bodies[0]);
		await page.getByRole("button", { name: "Hide comments in this tab" }).click();
		await expect(status).toHaveText("Comments hidden in this tab. Pi didn’t confirm the disconnection.");
		await expect(item).toBeHidden();
		await terminal.quit();
	});

	test.describe("element pins with mouse, touch and keyboard", () => {
		test.use({ hasTouch: true });
		test(`picks and reopens original element pins in ${tuiMode} Pi`, smoke, async ({ page }) => {
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-terminal-"));
			await using terminal = launchPi(tuiMode, scratch.path, "initial");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Point on page", exact: true });
			await expect(pick).toBeVisible();
			await pick.click();
			await pairPreview(page, terminal);
			const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
			const report = preview.getByRole("heading", { name: "Demo report" });
			const summary = preview.getByText("Quarterly breakdown", { exact: true });
			const breakdown = preview.getByText("Revenue by quarter", { exact: true });
			const target = page.getByRole("status", { name: "Element picker" });
			await expect(pick).toBeEnabled();
			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await summary.hover();
			await expect(target).toContainText("Pointer: Quarterly breakdown");
			await expect(summary).toHaveCSS("outline-style", "dashed");
			await page.keyboard.press("Escape");
			await expect(pick).toBeFocused();
			await expect(summary).toHaveCSS("outline-style", "none");
			await summary.click();
			await expect(breakdown).toBeVisible();
			await summary.click();
			await expect(breakdown).toBeHidden();

			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await report.press("Tab");
			await expect(summary).toBeFocused();
			await expect(target).toContainText("Quarterly breakdown");
			await expect(summary).toHaveCSS("outline-style", "solid");
			await page.keyboard.press("Enter");
			await expect(breakdown).toBeHidden();
			const composer = page.getByRole("region", { name: "Selected detail" });
			await expect(composer).toContainText("Version 1");
			await expect(composer).toContainText("Quarterly breakdown");
			const text = composer.getByRole("textbox", { name: "Comment on this detail" });
			await expect(text).toBeFocused();
			await text.fill("A note about the breakdown");
			const add = composer.getByRole("button", { name: "Keep private" });
			const pickAgain = "In Preview, choose Point on page again before adding this comment.";
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await expect(add).toBeDisabled();
			const modeSwitchTarget = await composer.textContent();
			expect.soft(modeSwitchTarget).toContain(pickAgain);
			expect.soft(modeSwitchTarget).not.toContain("Quarterly breakdown");
			await expect(text).toHaveValue("A note about the breakdown");
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await summary.click();
			await expect(add).toBeEnabled();
			await report.evaluate(() => {
				location.reload();
			});
			await expect(add).toBeDisabled();
			const frameReloadTarget = await composer.textContent();
			expect.soft(frameReloadTarget).toContain(pickAgain);
			expect.soft(frameReloadTarget).not.toContain("Quarterly breakdown");
			await expect(text).toHaveValue("A note about the breakdown");
			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await summary.click();
			await expect(breakdown).toBeHidden();
			await expect(add).toBeEnabled();
			await add.click();
			await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();

			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await preview.getByRole("separator").tap();
			await expect(composer).toContainText("Horizontal rule");
			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			const paragraph = preview.locator("p").filter({ hasText: "End of long paragraph" });
			await preview.getByText("End of long paragraph", { exact: true }).tap();
			await expect(composer).toContainText("Long paragraph");
			await text.fill("A note near the end of the long paragraph");
			await routeNextComment(page, "add", async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				await route.abort();
			});
			const first = page.waitForRequest((request) => isCommentAction(request, "add"));
			await add.click();
			const firstRequest = await first;
			const initialBody = new URLSearchParams(firstRequest.postData() ?? "");
			expect(initialBody.get("draftRevision")).toMatch(/^[1-9]\d*$/u);
			const point: unknown = JSON.parse(initialBody.get("pin") ?? "null");
			assert.ok(typeof point === "object" && point !== null && "position" in point);
			const { position } = point;
			assert.ok(typeof position === "object" && position !== null && "x" in position && "y" in position);
			const { x, y } = position;
			assert.ok(typeof x === "number" && typeof y === "number");
			expect(y).toBeGreaterThan(0.9);
			await expect(page.locator("#comment-status")).toContainText("Try saving again");
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await expect(add).toBeDisabled();
			const retry = "Open Preview to comment on this detail. Try saving again to check the same submission.";
			await expect(page.locator("#comment-status")).toContainText(retry);
			await expect(composer).toContainText("Long paragraph");
			await expect(composer).not.toContainText(pickAgain);
			await expect(text).toHaveValue("A note near the end of the long paragraph");
			await page.reload();
			await expect(page.getByRole("region", { name: "Exact source", exact: true })).toBeVisible();
			await expect(pick).toBeHidden();
			await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
			await pairPreview(page, terminal);
			await expect(page.locator("#comment-status")).toContainText(retry);
			await expect(composer).toContainText("Long paragraph");
			await expect(text).toHaveValue("A note near the end of the long paragraph");
			await expect(add).toBeDisabled();
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await expect(add).toBeEnabled();
			const replay = page.waitForRequest((request) => isCommentAction(request, "add"));
			await add.click();
			const replayRequest = await replay;
			const replayBody = new URLSearchParams(replayRequest.postData() ?? "");
			expect(replayBody.get("capability")).not.toBe(initialBody.get("capability"));
			initialBody.delete("capability");
			replayBody.delete("capability");
			expect([...replayBody]).toStrictEqual([...initialBody]);
			await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();
			await page.getByRole("button", { name: "Disconnect comments" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
			await openPreview(page, terminal);
			await page.getByText("Comments", { exact: true }).click();
			await pairPreview(page, terminal);
			const comments = page.getByRole("list", { name: "Saved comments" });
			await expect(comments.getByRole("listitem")).toHaveCount(2);
			const locate = comments.getByRole("button", { name: /^Locate Long paragraph/u });
			const marker = page.getByRole("button", { name: /^Show comment on Long paragraph/u });
			const frame = page.getByTitle("Limited source-derived preview", { exact: true });
			const locateSavedPoint = async () => {
				await expect(marker).toBeHidden();
				await locate.click();
				await expect(marker).toBeFocused();
				await expect(marker).toBeInViewport();
				await expect
					.poll(async () => {
						const [element, pin, viewport] = await Promise.all([
							paragraph.boundingBox(),
							marker.boundingBox(),
							frame.boundingBox(),
						]);
						if (element === null || pin === null || viewport === null) {
							return false;
						}
						const savedY = element.y + element.height * y;
						return (
							element.height > viewport.height * 2 &&
							savedY > viewport.y &&
							savedY < viewport.y + viewport.height &&
							Math.abs(element.x + element.width * x - (pin.x + pin.width / 2)) < 4 &&
							Math.abs(savedY - (pin.y + pin.height / 2)) < 4
						);
					})
					.toBe(true);
			};
			await locateSavedPoint();
			await page.setViewportSize({ width: 390, height: 520 });
			await preview.locator("body").evaluate(() => {
				window.scrollTo(0, 0);
			});
			await locateSavedPoint();
			await marker.click();
			await expect(locate).toBeFocused();
			await page.getByRole("button", { name: "Exact source" }).click();
			await expect(pick).toBeHidden();
			await expect(page.locator("#source code")).toContainText("<hr>");
			await expect(locate).toBeHidden();
			await page.getByRole("button", { name: "Disconnect comments" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
			await terminal.quit();
		});
	});

	test(`keeps a whole-artefact Add separate from delayed element selection in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-terminal-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		const composer = page.getByRole("region", { name: "Whole artefact" });
		const editor = composer.getByRole("textbox", { name: "Comment on the page" });
		const add = composer.getByRole("button", { name: "Keep private" });
		const draft = "This is a whole-artefact draft";
		await whole.click();
		await pairPreview(page, terminal);
		await editor.fill(draft);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const report = preview.getByRole("heading", { name: "Demo report" });
		await pick.click();
		await expect(report).toHaveJSProperty("tabIndex", 0);
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		expect.soft(await add.isEnabled()).toBe(false);
		await page.keyboard.press("Escape");
		await expect(pick).toBeFocused();
		await expect(add).toBeEnabled();
		await expect(editor).toHaveValue(draft);

		// Delay delivery of the real frame selection until Add is in flight.
		await page.evaluate(() => {
			const listener = new AbortController();
			addEventListener(
				"message",
				(event) => {
					const data: unknown = event.data;
					if (
						!event.isTrusted ||
						typeof data !== "object" ||
						data === null ||
						!("kind" in data) ||
						data.kind !== "select"
					) {
						return;
					}
					event.stopImmediatePropagation();
					listener.abort();
					document.documentElement.dataset["selectionHeld"] = "true";
					addEventListener(
						"release-selection",
						() => {
							dispatchEvent(event);
						},
						{ once: true },
					);
				},
				{ capture: true, signal: listener.signal },
			);
		});
		await pick.click();
		await expect(report).toHaveJSProperty("tabIndex", 0);
		const summary = preview.getByText("Quarterly breakdown", { exact: true });
		await summary.hover();
		await expect(summary).toHaveCSS("outline-style", "dashed");
		await summary.click();
		await expect(page.locator("html")).toHaveAttribute("data-selection-held", "true");
		await whole.click();
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		await expect(editor).toHaveValue(draft);
		const held = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		await routeNextComment(page, "add", async (route) => {
			held.resolve(route.request().postData() ?? "");
			await release.promise;
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			await route.abort();
		});
		try {
			await add.click();
			const original = new URLSearchParams(await held.promise);
			expect(original.get("action")).toBe("add");
			expect(original.get("comment")).toBe(draft);
			expect(original.has("pin")).toBe(false);
			await page.evaluate(() => dispatchEvent(new Event("release-selection")));
			await expect(pick).toBeDisabled();
			await expect(composer).toBeVisible();
			await expect(composer).not.toContainText("Quarterly breakdown");
			await expect(editor).toHaveValue(draft);
		} finally {
			release.resolve();
		}
		await expect(page.locator("#comment-status")).toContainText("Try saving again");
		expect.soft(await pick.isEnabled()).toBe(false);
		const replay = page.waitForRequest((request) => isCommentAction(request, "add"));
		await add.click();
		const request = await replay;
		expect(request.postData()).toBe(await held.promise);
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		await page.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		await terminal.quit();
	});

	test(`labels a picked paragraph from the parsed rendition in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-terminal-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const paragraph = preview.getByText("Retained paragraph text", { exact: true });
		await expect(paragraph).toBeVisible();
		await expect(preview.getByText("Displaced key text", { exact: true })).toBeVisible();
		await expect(pick).toBeEnabled();
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		const draft = "A note about the visible paragraph";
		await page.getByRole("textbox", { name: "Comment on the page" }).fill(draft);
		await pick.click();
		await expect(preview.getByRole("heading", { name: "Demo report" })).toHaveJSProperty("tabIndex", 0);
		await paragraph.hover();
		await expect(page.getByRole("status", { name: "Element picker" })).toHaveText(/Pointer: Retained paragraph text$/u);
		await paragraph.click();
		const composer = page.getByRole("region", { name: "Selected detail" });
		await expect(composer).toContainText("Retained paragraph text");
		await expect(composer).not.toContainText("Displaced key text");
		await expect(composer).not.toContainText("Trailing paragraph text");
		await expect(composer.getByRole("textbox", { name: "Comment on this detail" })).toHaveValue(draft);
		await page.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		await terminal.quit();
	});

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
		const comment = toolbar.getByRole("button", { name: "Whole artefact", exact: true });
		await expect(comment).toBeVisible();
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();
		const comments = page.locator("#comments > summary");
		const submitted = page.getByRole("list", { name: "Saved comments" });
		await expect(submitted).toBeHidden();
		const requested = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		await routeNextComment(page, "prepare", async (route) => {
			requested.resolve();
			await proceed.promise;
			await route.continue();
		});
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
		const continueReview = page.getByRole("button", { name: "Continue in this tab", exact: true });
		await routeNextComment(page, "pair", (route) =>
			route.fulfill({ status: 409, json: { kind: "error", reason: "conflict" } }),
		);
		await continueReview.click();
		await expect(page.locator("#comment-status")).toHaveText("Couldn’t connect. Check the code in Pi and try again.");
		await continueReview.click();
		await expect(page.locator("#comment-status")).toHaveText("Confirm the pairing code in Pi, then continue.");
		await failNextContinue(page, "read");
		await pairPreview(page, terminal);
		await expect(page.locator("#comment-status")).toHaveText("Couldn’t connect. Check the code in Pi and try again.");
		await expect(page.locator("#pairing-help")).toBeHidden();
		await expect(continueReview).toHaveAccessibleDescription("");
		await continueReview.click();

		const composer = page.getByRole("region", { name: "Whole artefact" });
		await expect(composer).toContainText("Private review");
		await expect(composer).toContainText(/Version 1\b/u);
		const commentText = "<b>Local annotation</b> 🐿️";
		const editor = composer.getByRole("textbox", { name: "Comment on the page" });
		await editor.fill(commentText);
		const add = composer.getByRole("button", { name: "Keep private" });
		await routeNextComment(page, "add", (route) =>
			route.fulfill({
				status: 409,
				json: { kind: "error", reason: "stale" },
			}),
		);
		await add.click();
		await expect(add).toBeDisabled();
		await composer.getByRole("button", { name: "Refresh comments" }).click();
		await expect(editor).toHaveValue(commentText);
		const submission = page.waitForRequest((request) => isCommentAction(request, "add"));
		await routeNextComment(page, "add", async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			await route.abort();
		});
		await add.click();
		const firstSubmission = await submission;
		await expect(page.locator("#comment-status")).toContainText("Try saving again to check the same submission.");
		await source.click();
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		await page.route("**/source?*", (route) => route.abort(), { times: 1 });
		await notes.click();
		await expect(page.locator("#selection-status")).toHaveText(
			"Could not read notes.txt. Source and preview unchanged.",
		);
		await expect(editor).toHaveValue(commentText);
		await expect(page.getByRole("heading", { name: "index.html", exact: true })).toBeVisible();
		await expect(frame).toBeHidden();
		await notes.click();
		await expect(page.getByRole("heading", { name: "notes.txt", exact: true })).toBeVisible();
		await page.route("**/source", (route) => route.abort(), { times: 1 });
		await page.goBack();
		await expect(page).toHaveURL(url);
		await expect(page.locator("#selection-status")).toHaveText("Could not read index.html. Still showing notes.txt.");
		await expect(notes).toHaveAttribute("aria-current", "page");
		const preview = toolbar.getByRole("button", { name: "Limited source-derived preview" });
		await preview.click();
		await page.getByRole("button", { name: "Retry source selection" }).press("Enter");
		await expect(page.getByRole("heading", { name: "index.html", exact: true })).toBeVisible();
		await expect(page.getByRole("link", { name: "index.html", exact: true })).toBeFocused();
		await expect(editor).toHaveValue(commentText);
		await preview.click();
		const restoreAfterReload = async () => {
			await page.reload();
			await comment.click();
			await pairPreview(page, terminal);
			await expect(editor).toHaveValue(commentText);
			await expect(editor).not.toBeEditable();
		};
		await restoreAfterReload();
		await restoreAfterReload();
		const replay = page.waitForRequest((request) => isCommentAction(request, "add"));
		await add.click();
		const retriedSubmission = await replay;
		const originalFields = new URLSearchParams(firstSubmission.postData() ?? "");
		expect(originalFields.get("draftRevision")).toMatch(/^[1-9]\d*$/u);
		const retriedFields = new URLSearchParams(retriedSubmission.postData() ?? "");
		expect(retriedFields.get("capability")).not.toBe(originalFields.get("capability"));
		originalFields.delete("capability");
		retriedFields.delete("capability");
		expect([...retriedFields]).toStrictEqual([...originalFields]);
		await expect(page.getByRole("status").filter({ hasText: "Saved privately. Not sent to Pi." })).toBeVisible();
		await expect(submitted).toBeHidden();
		await comments.click();
		await expect(submitted.getByRole("listitem")).toHaveText(`${commentText}Ask Pi…`);
		await expect(submitted.locator("b")).toHaveCount(0);
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();
		expect(context.pages()).toStrictEqual([page]);
		const check = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await check).toBe(true);
		await page.reload();
		await comment.click();
		await pairPreview(page, terminal);
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue("");
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps unsent text after closing and reopening review in ${tuiMode} Pi`, smoke, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-viewer-disconnect-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const comment = page.getByRole("button", { name: "Whole artefact", exact: true });
		await comment.click();
		await pairPreview(page, terminal);
		const composer = page.getByRole("region", { name: "Whole artefact" });
		const editor = composer.getByRole("textbox", { name: "Comment on the page" });
		const add = composer.getByRole("button", { name: "Keep private" });
		const commentText = "<b>Local annotation</b> 🐿️";
		await editor.fill(commentText);
		await submitComment(page, add, commentText);
		await expect(page.locator("#comment-composer")).toBeHidden();
		const comments = page.locator("#comments > summary");
		const submitted = page.getByRole("list", { name: "Saved comments" });
		await comments.click();
		await expect(submitted.getByRole("listitem")).toHaveText(`${commentText}Ask Pi…`);
		await page.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(page.getByRole("status").filter({ hasText: "Private comments disconnected." })).toBeVisible();
		await comments.click();
		await pairPreview(page, terminal);
		await expect(submitted.getByRole("listitem")).toHaveText(`${commentText}Ask Pi…`);
		await page.reload();
		await comments.click();
		await pairPreview(page, terminal);
		await expect(submitted.getByRole("listitem")).toHaveText(`${commentText}Ask Pi…`);
		await comment.click();
		const unsaved = "Keep this text after review ends";
		await editor.fill(unsaved);
		await routeNextComment(page, "add", async (route) => {
			const original = new URLSearchParams(route.request().postData() ?? "");
			const capability = original.get("capability");
			assert.ok(capability !== null);
			const body = new URLSearchParams({ action: "close", capability }).toString();
			const closed = await route.fetch({ postData: body });
			assert.ok(closed.ok());
			await route.fulfill({ status: 404, json: { kind: "error", reason: "unavailable" } });
		});
		await add.click();
		const warning = page.getByRole("status").filter({ hasText: "A previous submission may have saved." });
		await expect(warning).toBeVisible();
		await comment.click();
		await pairPreview(page, terminal);
		await expect(editor).toHaveValue(unsaved);
		await expect(warning).toBeVisible();
		await expect(submitted.getByRole("listitem")).toHaveText(`${commentText}Ask Pi…`);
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
		const close = page.getByRole("button", { name: "Disconnect comments" });
		const status = page.locator("#comment-status");
		await close.click();
		await expect(status).toHaveText("Private comments disconnected.");
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(unsaved);
		await expect(editor).toHaveJSProperty("readOnly", true);
		await expect(add).toBeDisabled();
		await comment.click();
		await expect(page.locator("#pairing-help")).toBeVisible();
		await failNextContinue(page, "disconnect");
		await pairPreview(page, terminal);
		await expect(status).toHaveText("Couldn’t connect. Check the code in Pi and try again.");
		await expect(close).toBeVisible();
		await close.click();
		await expect(status).toHaveText("Private comments disconnected.");
		await expect(comment).toBeFocused();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();

		await comment.click();
		await pairPreview(page, terminal);
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue(unsaved);

		const check = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await check).toBe(true);
		await closeReview(page);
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
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const stale = await context.newPage();
		await stale.goto(url);
		const staleComment = stale.getByRole("button", { name: "Whole artefact", exact: true });
		await staleComment.click();
		await expect(stale.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		await failNextContinue(page, "disconnect");
		await pairPreview(page, terminal);
		await expect(page.locator("#comment-status")).toHaveText("Couldn’t connect. Check the code in Pi and try again.");

		await stale.getByRole("button", { name: "Continue in this tab", exact: true }).click();
		await expect(stale.locator("#comment-status")).toHaveText(
			"This pairing is no longer valid. Choose Whole artefact to pair again.",
		);
		await expect(staleComment).toBeFocused();
		await expect(stale).toHaveURL(url);
		await expect(stale.getByTitle("Limited source-derived preview", { exact: true })).toBeVisible();
		await stale.close();

		const second = await context.newPage();
		await second.goto(url);
		await second.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await expect(second.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const offeredCode = await second.locator("#pairing-code").textContent();
		terminal.send("\u001B[19~");
		await page.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		await expect(page).toHaveURL(url);
		await expect(page.getByTitle("Limited source-derived preview", { exact: true })).toBeVisible();

		await second.getByRole("button", { name: "Continue in this tab", exact: true }).click();
		await expect(second.locator("#comment-status")).toHaveText("Confirm the pairing code in Pi, then continue.");
		await expect(second.locator("#pairing-code")).toHaveText(offeredCode ?? "");
		await pairPreview(second, terminal);
		await expect(second.getByRole("textbox", { name: "Comment on the page" })).toBeEditable();
		await routeNextComment(second, "read", (route) => route.abort());
		const comments = second.getByText("Comments", { exact: true });
		const status = second.locator("#comment-status");
		await comments.click();
		await expect(status).toHaveText("Could not read comments. Try again.");
		await comments.click();
		const read = second.waitForResponse((response) => isCommentAction(response.request(), "read"));
		await comments.click();
		const response = await read;
		expect(response.ok()).toBe(true);
		await expect(status).toBeEmpty();
		await second.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(second.locator("#comment-status")).toHaveText("Private comments disconnected.");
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
			const close = page.getByRole("button", { name: "Disconnect comments" });
			await expect(close).toBeEnabled();
			const cancelled = page.waitForEvent("requestfailed", (request) => isCommentAction(request, "start"));
			await close.click();
			await cancelled;
			await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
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
		const editor = composer.getByRole("textbox", { name: "Comment on the page" });
		const add = composer.getByRole("button", { name: "Keep private" });
		const status = page.locator("#comment-status");
		await editor.fill("This Add will be refused");
		const firstAdd = page.waitForRequest((request) => isCommentAction(request, "add"));
		let lost = false;
		await routeNextComment(
			page,
			"add",
			async (route) => {
				const fields = new URLSearchParams(route.request().postData() ?? "");
				fields.set("comment", "\t");
				const refused = await route.fetch({ postData: fields.toString() });
				expect(refused.status()).toBe(400);
				if (lost) {
					await route.fulfill({ response: refused });
					return;
				}
				lost = true;
				await route.abort();
			},
			2,
		);
		await add.click();
		await expect(status).toHaveText(
			"Could not verify that the comment was added. Try saving again to check the same submission. This tab cannot recover the submission after a reload.",
		);
		const retryAdd = page.waitForRequest((request) => isCommentAction(request, "add"));
		await add.click();
		const retried = await retryAdd;
		const original = await firstAdd;
		expect(retried.postData()).toBe(original.postData());
		await expect(status).toHaveText("This comment was not accepted. Check the text and try again.");
		await expect(editor).toBeEditable();
		const comment = "Local annotation from exact source";
		await editor.fill(comment);
		await add.click();
		await expect(status).toHaveText("Saved privately. Not sent to Pi.");
		await page.locator("#comments > summary").click();
		await expect(page.getByRole("list", { name: "Saved comments" }).getByRole("listitem")).toHaveText(
			`${comment}Ask Pi…`,
		);
		await page.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(status).toHaveText("Private comments disconnected.");
		await toolbar.getByRole("button", { name: "Comment", exact: true }).click();
		await pairPreview(page, terminal);
		await editor.fill("Keep this text on the original version");
		await routeNextComment(page, "add", async (route) => {
			const fields = new URLSearchParams(route.request().postData() ?? "");
			const capability = fields.get("capability");
			assert.ok(capability !== null);
			const closed = await route.fetch({ postData: new URLSearchParams({ action: "close", capability }).toString() });
			expect(closed.ok()).toBe(true);
			await route.fulfill({ status: 409, json: { kind: "error", reason: "binding-changed" } });
		});
		await add.click();
		await expect(status).toHaveText(
			"This tab no longer matches the conversation. Reopen the artefact from Pi. A previous submission may have saved on this version. This tab cannot recover the submission after a reload.",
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
}
