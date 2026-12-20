import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import pMap from "p-map";

import { earlierNotes, originalComment } from "./earlier-pin-notes.ts";
import {
	closeReview,
	isEarlierRead,
	launchReviewTerminal,
	openPreview,
	pairPreview,
	publishLaterPreview,
} from "./private-review-fixture.ts";

const launchPi = launchReviewTerminal.bind(undefined, new URL("private-review-form-terminal.ts", import.meta.url));

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`locates only unambiguous earlier pins on the new version in ${tuiMode} Pi`, async ({ page }) => {
		const narrow = tuiMode === "fullscreen";
		await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1360, height: 850 });
		await page.emulateMedia({ colorScheme: narrow ? "dark" : "light", reducedMotion: "reduce" });
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-pins-"));
		await using terminal = launchPi(tuiMode, scratch.path, "submitted-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const start = page.getByRole("button", { name: "Whole artefact", exact: true });
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await start.click();
		await pairPreview(page, terminal);
		await page.locator("#comments > summary").click();
		const pane = page.locator("#earlier-pins");
		const [historical] = await Promise.all([
			page.waitForResponse((reply) => isEarlierRead(reply.request())),
			pane.getByText("Earlier pins", { exact: true }).click(),
		]);
		expect(historical.status()).toBe(200);
		await expect(pane.getByRole("listitem")).toHaveCount(earlierNotes.length);
		await expect(pane.getByText(originalComment, { exact: true })).toHaveCount(0);
		await pMap(
			earlierNotes,
			async ([label, comment]) => {
				const row = pane.getByRole("listitem").filter({ hasText: comment });
				await expect(row.getByText("Original version 1", { exact: true })).toBeVisible();
				await expect(row.getByText(comment, { exact: true })).toBeVisible();
				if (["Ferry times", "Step-free access", "Read the harbour safety note"].includes(label)) {
					await expect(row.getByRole("button", { name: `Locate ${label}` })).toBeVisible();
					return;
				}
				await expect(row.getByRole("button", { includeHidden: true })).toHaveCount(0);
			},
			{ concurrency: 1 },
		);
		await expect(page.locator("#pin-markers button")).toHaveCount(3);
		const locate = pane.getByRole("button", { name: "Locate Read the harbour safety note" });
		await locate.press("Enter");
		const marker = page.getByRole("button", { name: /^Show comment on Read the harbour safety note/u });
		await expect(marker).toBeFocused();
		await expect(marker).toBeInViewport();
		await marker.press("Enter");
		await expect(locate).toBeFocused();
		await pane.getByText("Earlier pins", { exact: true }).press("Enter");
		await expect(page.locator("#pin-markers button")).toHaveCount(0);
		await expect(page.getByText("Version 2", { exact: true })).toBeVisible();
		await expect(page.getByRole("region", { name: "Limited source-derived preview" })).toBeVisible();
		await closeReview(page);
		await terminal.quit();
	});

	for (const next of ["start picking", "confirm a target"] as const) {
		test(`checks an idle Pi review before trying to ${next} in ${tuiMode} Pi`, async ({ page }) => {
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-idle-review-"));
			await using terminal = launchPi(tuiMode, scratch.path, "initial");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
			const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
			const heading = page
				.getByTitle("Limited source-derived preview", { exact: true })
				.contentFrame()
				.getByRole("heading", { name: "Demo report", exact: true });
			const editor = page.getByRole("textbox", { name: "Element comment" });
			const draft = "Unsubmitted text to keep";
			await pick.click();
			await pairPreview(page, terminal);
			await expect(pick).toBeEnabled();
			await pick.press("Enter");
			await expect(heading).toBeFocused();
			if (next === "start picking") {
				await page.keyboard.press("Enter");
				await editor.fill(draft);
			}
			const ended = terminal.reply("viewer-review-ended");
			terminal.send({ endViewerReview: true });
			expect(await ended).toBe(true);
			await (next === "start picking" ? pick.press("Enter") : page.keyboard.press("Enter"));
			await expect(page.locator("#comment-status")).toContainText("Review ended.");
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await expect(whole).toBeFocused();
			if (next === "start picking") {
				await expect(editor).toHaveAccessibleDescription(/choose Pick element again/u);
				await expect(editor).toHaveValue(draft);
				await expect(editor).toBeEnabled();
				await expect(editor).toHaveJSProperty("readOnly", true);
				await expect(page.getByRole("button", { name: "Add comment" })).toBeDisabled();
			} else {
				await expect(editor).toBeHidden();
			}
			await pick.click();
			await pairPreview(page, terminal);
			await expect(pick).toBeEnabled();
			await pick.press("Enter");
			await expect(heading).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(editor).toBeFocused();
			await expect(editor).toHaveValue(next === "start picking" ? draft : "");
			await closeReview(page);
			await terminal.quit();
		});
	}

	test(`keeps a pin draft and exact Add across acknowledged Close in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-close-pin-draft-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const first = preview.getByRole("heading", { name: "First target", exact: true });
		const disclosure = preview.getByText("Disclosure", { exact: true });
		const composer = page.getByRole("region", { name: "Element pin" });
		const editor = composer.getByRole("textbox");
		const add = composer.getByRole("button", { name: "Add comment" });
		const draft = "Keep this pin draft across Close";
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		await expect(first).toBeFocused();
		await page.keyboard.press("Enter");
		await editor.fill(draft);
		await closeReview(page);
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(draft);
		await expect(editor).toHaveAccessibleDescription(/choose Pick element again/u);
		await expect(add).toBeDisabled();
		await pick.click();
		await pairPreview(page, terminal);
		await expect(add).toBeDisabled();
		await pick.click();
		await expect(first).toBeFocused();
		await disclosure.click();
		await expect(editor).toHaveAccessibleDescription(/Disclosure/u);
		await expect(editor).toHaveValue(draft);

		const savedAttempt = Promise.withResolvers<URLSearchParams>();
		await page.route(
			"**/comments",
			async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				savedAttempt.resolve(new URLSearchParams(route.request().postData() ?? ""));
				await route.abort();
			},
			{ times: 1 },
		);
		await add.click();
		const original = await savedAttempt.promise;
		await expect(page.locator("#comment-status")).toContainText("Retry Add comment to check the same submission.");
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(page.locator("#comment-status")).toContainText("Review closed.");
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(draft);
		await expect(add).toBeDisabled();
		await whole.click();
		await pairPreview(page, terminal);
		const replayed = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await add.click();
		const replayRequest = await replayed;
		const replay = new URLSearchParams(replayRequest.postData() ?? "");
		expect(replay.get("capability")).not.toBe(original.get("capability"));
		replay.delete("capability");
		original.delete("capability");
		expect([...replay]).toStrictEqual([...original]);
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		await page.getByText("Comments", { exact: true }).click();
		await expect(page.getByRole("listitem").filter({ hasText: draft })).toHaveCount(1);
		await closeReview(page);
		await terminal.quit();
	});

	test(`recovers an interrupted submission after Pi stops responding in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-viewer-interrupted-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const comment = page.getByRole("button", { name: "Whole artefact", exact: true });
		await comment.click();
		await pairPreview(page, terminal);
		const composer = page.getByRole("region", { name: "Whole artefact" });
		const editor = composer.getByRole("textbox", { name: "Whole-artefact comment" });
		const add = composer.getByRole("button", { name: "Add comment" });
		const close = page.getByRole("button", { name: "Close review" });
		const status = page.locator("#comment-status");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const comments = page.getByText("Comments", { exact: true });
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
}
