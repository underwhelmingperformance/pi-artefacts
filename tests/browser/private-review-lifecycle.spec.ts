import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Locator } from "@playwright/test";
import pMap from "p-map";

import { earlierNotes, originalComment } from "./earlier-pin-notes.ts";
import {
	closeReview,
	isCommentAction,
	isEarlierRead,
	launchReviewTerminal,
	openPreview,
	pairPreview,
	publishLaterPreview,
	routeNextComment,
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
			pane.getByText("Earlier comments", { exact: true }).click(),
		]);
		expect(historical.status()).toBe(200);
		await expect(pane.getByRole("listitem")).toHaveCount(earlierNotes.length + 4);
		const quoted = pane.getByRole("listitem").filter({ hasText: "Check the weekend timetable." });
		await expect(quoted.locator("blockquote")).toHaveText("Saturday sailings only.");
		await quoted.getByRole("button", { name: "Locate text" }).click();
		const rendition = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		await expect
			.poll(() =>
				rendition
					.locator("body")
					.evaluate(() =>
						[...(CSS.highlights.get("review-quote") ?? [])].map((range) =>
							range instanceof Range ? range.toString() : undefined,
						),
					),
			)
			.toStrictEqual(["Saturday sailings only."]);
		const originalButton = quoted.getByRole("button", { name: "View original" });
		await originalButton.click();
		const originalPreview = page.getByTitle("Version 1 preview").contentFrame();
		await expect(originalPreview.locator("mark#original-pin")).toHaveText("Saturday sailings only.");
		await page.getByRole("button", { name: "Return to version 2" }).click();
		await expect(originalButton).toBeFocused();
		const whole = pane.getByRole("listitem").filter({ hasText: originalComment });
		await expect(whole.getByText("Whole artefact", { exact: true })).toBeVisible();
		await expect(whole.getByRole("button", { includeHidden: true })).toHaveText(["View original"]);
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
				await expect(row.getByRole("button", { name: /Locate/u, includeHidden: true })).toHaveCount(0);
				const action = label === "Closed path" ? "Place pin" : "Review matches";
				await expect(row.getByRole("button", { name: action, exact: true })).toBeEnabled();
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
		await pane.getByText("Earlier comments", { exact: true }).press("Enter");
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
			const pick = page.getByRole("button", { name: "Point on page", exact: true });
			const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
			const heading = page
				.getByTitle("Limited source-derived preview", { exact: true })
				.contentFrame()
				.getByRole("heading", { name: "Demo report", exact: true });
			const editor = page.getByRole("textbox", { name: "Comment on this detail" });
			const draft = "Unsubmitted text to keep";
			await pick.click();
			await pairPreview(page, terminal);
			await expect(pick).toBeEnabled();
			await pick.press("Enter");
			await expect(heading).toBeFocused();
			if (next === "start picking") {
				await page.keyboard.press("Enter");
				await editor.fill(draft);
				await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
			}
			const ended = terminal.reply("viewer-review-ended");
			terminal.send({ endViewerReview: true });
			expect(await ended).toBe(true);
			await (next === "start picking" ? pick.press("Enter") : page.keyboard.press("Enter"));
			await expect(page.locator("#comment-status")).toContainText("This tab is no longer connected to Pi.");
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await expect(whole).toBeFocused();
			if (next === "start picking") {
				await expect(editor).toHaveAccessibleDescription(/choose Point on page again/u);
				await expect(editor).toHaveValue(draft);
				await expect(editor).toBeEnabled();
				await expect(editor).toHaveJSProperty("readOnly", true);
				await expect(page.getByRole("button", { name: "Keep private" })).toBeDisabled();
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

	test(`autosaves a private draft and consumes it when added in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-autosave-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const editor = page.getByRole("textbox", { name: "Comment on the page" });
		const draft = "A private note to recover";
		await whole.click();
		await pairPreview(page, terminal);
		await editor.fill(draft);
		await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
		await closeReview(page);
		await page.reload();
		await whole.click();
		await pairPreview(page, terminal);
		await expect(editor).toHaveValue(draft);
		await page.getByRole("button", { name: "Keep private" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		await closeReview(page);
		await page.reload();
		await whole.click();
		await pairPreview(page, terminal);
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue("");
		await page.locator("#comments > summary").click();
		await expect(page.getByRole("listitem").filter({ hasText: draft })).toHaveCount(1);
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps a pin draft and exact Add across acknowledged Close in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-close-pin-draft-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const first = preview.getByRole("heading", { name: "First target", exact: true });
		const disclosure = preview.getByText("Disclosure", { exact: true });
		const composer = page.getByRole("region", { name: "Selected detail" });
		const editor = composer.getByRole("textbox");
		const add = composer.getByRole("button", { name: "Keep private" });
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
		await expect(editor).toHaveAccessibleDescription(/choose Point on page again/u);
		await expect(add).toBeDisabled();
		await pick.click();
		await pairPreview(page, terminal);
		await expect(editor).toHaveAccessibleDescription(/First target/u);
		await expect(add).toBeEnabled();
		await pick.click();
		await expect(first).toBeFocused();
		await disclosure.click();
		await expect(editor).toHaveAccessibleDescription(/Disclosure/u);
		await expect(editor).toHaveValue(draft);

		const savedAttempt = Promise.withResolvers<URLSearchParams>();
		await routeNextComment(page, "add", async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			savedAttempt.resolve(new URLSearchParams(route.request().postData() ?? ""));
			await route.abort();
		});
		await add.click();
		const original = await savedAttempt.promise;
		expect(original.get("draftRevision")).toMatch(/^[1-9]\d*$/u);
		await expect(page.locator("#comment-status")).toContainText("Try saving again to check the same submission.");
		await page.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(page.locator("#comment-status")).toContainText("Private comments disconnected.");
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(draft);
		await expect(add).toBeDisabled();
		await whole.click();
		await pairPreview(page, terminal);
		const replayed = page.waitForRequest((request) => isCommentAction(request, "add"));
		await add.click();
		const replayRequest = await replayed;
		const replay = new URLSearchParams(replayRequest.postData() ?? "");
		expect(replay.get("capability")).not.toBe(original.get("capability"));
		replay.delete("capability");
		original.delete("capability");
		expect([...replay]).toStrictEqual([...original]);
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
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
		const editor = composer.getByRole("textbox", { name: "Comment on the page" });
		const add = composer.getByRole("button", { name: "Keep private" });
		const close = page.getByRole("button", { name: "Disconnect comments" });
		const status = page.locator("#comment-status");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const comments = page.locator("#comments > summary");
		const interruptedText = "Keep this text when Pi cannot be reached";
		await editor.fill(interruptedText);
		const addResponded = Promise.withResolvers<void>();
		const releaseAdd = Promise.withResolvers<void>();
		await routeNextComment(page, "add", async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			addResponded.resolve();
			await releaseAdd.promise;
		});
		await add.click();
		try {
			await addResponded.promise;
			await expect(close).toBeEnabled();
			const abortedAdd = page.waitForEvent("requestfailed", (request) => isCommentAction(request, "add"));
			await routeNextComment(page, "close", (route) => route.abort());
			await close.click();
			await abortedAdd;
			await expect(status).toContainText("Pi didn’t confirm the disconnection.");
			await expect(editor).toHaveValue(interruptedText);
			await expect(editor).not.toBeEditable();
		} finally {
			releaseAdd.resolve();
		}
		await routeNextComment(page, "close", async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			await route.abort();
		});
		await close.click();
		await expect(status).toContainText("Pi didn’t confirm the disconnection.");
		await page.getByRole("button", { name: "Hide comments in this tab" }).click();
		await expect(status).toHaveText(
			"Comments hidden in this tab. Pi didn’t confirm the disconnection. A previous submission may have saved. Pair with Pi to check the same submission.",
		);
		await expect(close).toBeHidden();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();

		const check = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await check).toBe(true);

		await page.reload();
		await expect(status).toContainText("A previous submission may have saved.");
		await expect(composer).toBeHidden();
		await routeNextComment(page, "prepare", (route) =>
			route.fulfill({ status: 409, json: { kind: "error", reason: "binding-changed" } }),
		);
		await comments.click();
		await expect(status).toContainText("This tab no longer matches the conversation.");
		await expect(composer).toBeHidden();
		await expect(page.locator("#whole-artefact-comment")).toHaveValue("");
		await expect(comment).toBeDisabled();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();

		await page.reload();
		await comment.click();
		await expect(editor).toBeDisabled();
		await expect(editor).toHaveValue("");
		await pairPreview(page, terminal);
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(interruptedText);
		await expect(editor).toBeEnabled();
		await expect(editor).not.toBeEditable();
		await expect(add).toBeEnabled();
		await add.click();
		await expect(status).toHaveText("Saved privately. Not sent to Pi.");
		await comments.click();
		await expect(page.getByRole("listitem").filter({ hasText: interruptedText })).toHaveCount(1);
		await closeReview(page);
		await terminal.quit();
	});
}

test("groups the available comment targets and guides passage selection before pairing", async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 568 });
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-comment-targets-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);

	const targets = page.getByRole("group", { name: "Comment", exact: true });
	const choices = targets.getByRole("button");
	await expect(choices).toHaveText(["Whole artefact", "Select text", "Point on page"]);
	await expect(targets).toBeInViewport({ ratio: 1 });
	await page.getByRole("button", { name: "Exact source" }).press("Enter");
	await expect(choices).toHaveText(["Whole artefact"]);
	await page.getByRole("button", { name: "Limited source-derived preview" }).press("Enter");
	await targets.getByRole("button", { name: "Select text" }).press("Enter");
	const frame = page.getByTitle("Limited source-derived preview", { exact: true });
	await expect(frame).toBeFocused();
	await expect(frame).toHaveAccessibleDescription(/Select text.*Comment on selection/u);
	await expect(page.locator("#pairing-code")).toBeEmpty();
	await frame.contentFrame().getByText("Quarterly breakdown", { exact: true }).press("Enter");
	await page.keyboard.press("ControlOrMeta+a");
	await targets.getByRole("button", { name: "Use passage" }).press("Enter");
	await pairPreview(page, terminal);
	const editor = page.getByRole("textbox", { name: "Comment on this text" });
	await expect(editor).toBeFocused();
	await expect(editor).toHaveAccessibleDescription(/^Demo report.*End of report$/u);
	await closeReview(page);
	await terminal.quit();
});

for (const action of ["Comment on selection", "Use passage"]) {
	test(`keeps a long passage, the editor and Keep private in view on a narrow screen after ${action}`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: 320, height: 480 });
		await page.emulateMedia({ colorScheme: "dark" });
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-comment-panel-"));
		await using terminal = launchPi("regular", scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		if (action === "Use passage") {
			await page.getByRole("button", { name: "Whole artefact" }).click();
			await pairPreview(page, terminal);
			await expect(page.getByRole("textbox", { name: "Comment on the page" })).toBeEditable();
		}
		await page.getByRole("button", { name: "Select text" }).click();
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		if (action === "Use passage") {
			await page.evaluate(() => {
				window.scrollTo(0, 0);
			});
			await expect(frame).not.toBeInViewport();
		}
		await frame
			.contentFrame()
			.locator("p")
			.filter({ hasText: "Long paragraph" })
			.evaluate((paragraph) => {
				document.getSelection()?.selectAllChildren(paragraph);
			});
		const button = page.getByRole("button", { name: action });
		await expect(button).toBeVisible();
		await button.click();
		if (action === "Comment on selection") {
			await pairPreview(page, terminal);
		}

		const composer = page.getByRole("region", { name: "Selected text" });
		const editor = composer.getByRole("textbox", { name: "Comment on this text" });
		await expect(editor).toBeFocused();
		const add = composer.getByRole("button", { name: "Keep private" });
		const ask = composer.getByRole("button", { name: "Ask Pi…" });
		const target = composer.getByRole("status").filter({ hasText: "Long paragraph" });
		const checkPanel = async () => {
			await expect(target).toBeInViewport({ ratio: 1 });
			await expect(editor).toBeInViewport({ ratio: 1 });
			await expect(add).toBeInViewport({ ratio: 1 });
			await expect(ask).toBeInViewport({ ratio: 1 });
		};
		await checkPanel();
		await page.evaluate(() => {
			visualViewport?.addEventListener(
				"resize",
				() => {
					document.documentElement.dataset["resized"] = "";
				},
				{ once: true },
			);
		});
		await page.setViewportSize({ width: 320, height: 320 });
		await expect(page.locator("html")).toHaveAttribute("data-resized", "");
		await checkPanel();
		await editor.fill("Check this passage.");
		await expect(composer.getByText("Draft saved privately.")).toBeVisible();
		await checkPanel();
		await editor.press("Shift+Tab");
		await expect(target).toBeFocused();
		await target.press("End");
		await expect.poll(() => target.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
		await target.press("Tab");
		await expect(editor).toBeFocused();
		await add.press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		await closeReview(page);
		await terminal.quit();
	});
}

test("keeps a recovered comment and its quotation out of an unpaired duplicate tab", async ({ page, context }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-duplicate-review-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	await expect(page.getByRole("button", { name: "Point on page", exact: true })).toBeEnabled();
	await preview.getByRole("heading", { name: "Demo report" }).evaluate((heading) => {
		document.getSelection()?.selectAllChildren(heading);
	});
	await page.getByRole("button", { name: "Comment on selection" }).click();
	const note = "My unconfirmed private comment";
	await page.getByRole("textbox", { name: "Comment on this text" }).fill(note);
	await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
	await routeNextComment(page, "add", (route) => route.abort());
	await page.getByRole("button", { name: "Keep private" }).click();
	await expect(page.locator("#comment-status")).toContainText("Try saving again");

	const opened = context.waitForEvent("page");
	await page.evaluate(() => {
		window.open(location.href, "_blank");
	});
	const duplicate = await opened;
	await expect(duplicate.locator("#comment-status")).toContainText("A previous submission may have saved.");
	await duplicate.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await expect(duplicate.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
	const editor = duplicate.locator("#whole-artefact-comment");
	await expect(editor).toBeDisabled();
	await expect(editor).toHaveValue("");
	await expect(duplicate.locator("#comment-target")).toBeHidden();
	await expect(duplicate.locator("#comment-target bdi")).toBeEmpty();
	await pairPreview(duplicate, terminal);
	await expect(editor).toHaveValue(note);
	await expect(editor).toHaveAccessibleDescription("Demo report");
	await expect(editor).not.toBeEditable();
	await duplicate.getByRole("button", { name: "Disconnect comments" }).click();
	await expect(duplicate.locator("#comment-status")).toContainText("Private comments disconnected.");
	await terminal.quit();
});

for (const action of ["Discard draft", "Retry draft"]) {
	test(`stops picking on ${action} and keeps discarded text out of the saved draft`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-discard-pick-"));
		await using terminal = launchPi("regular", scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const editor = page.locator("#comment-composer").getByRole("textbox");
		await whole.click();
		await pairPreview(page, terminal);
		await editor.fill("Discard this");
		await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
		const trigger = page.getByRole("button", { name: action });
		if (action === "Retry draft") {
			await routeNextComment(page, "discard-draft", async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				await route.abort();
			});
			await page.getByRole("button", { name: "Discard draft" }).click();
			await expect(trigger).toBeVisible();
		}
		await pick.click();
		await expect(preview.getByRole("heading", { name: "First target", exact: true })).toBeFocused();
		const discarded = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		await routeNextComment(page, "discard-draft", async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			discarded.resolve();
			await resume.promise;
			await route.fulfill({ response });
		});
		try {
			await trigger.click();
			await discarded.promise;
			await expect(pick).toBeDisabled();
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await preview.getByText("Disclosure", { exact: true }).click();
		} finally {
			resume.resolve();
		}
		await expect(editor).toHaveValue("");
		await closeReview(page);
		await page.reload();
		await whole.click();
		await pairPreview(page, terminal);
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue("");
		await closeReview(page);
		await terminal.quit();
	});
}

test("clears discarded text if the element becomes unavailable during discard", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-discard-target-"));
	await using terminal = launchPi("regular", scratch.path, "pin-layout");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const pick = page.getByRole("button", { name: "Point on page", exact: true });
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const editor = page.locator("#comment-composer").getByRole("textbox");
	await pick.click();
	await pairPreview(page, terminal);
	await pick.click();
	await expect(preview.getByRole("heading", { name: "First target", exact: true })).toBeFocused();
	await page.keyboard.press("Enter");
	await editor.fill("Discard this");
	await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
	const discarded = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	await routeNextComment(page, "discard-draft", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		discarded.resolve();
		await resume.promise;
		await route.fulfill({ response });
	});
	await page.getByRole("button", { name: "Discard draft" }).click();
	await discarded.promise;
	try {
		await page.getByRole("button", { name: "Exact source" }).click();
		await expect(editor).toHaveAccessibleDescription(/choose Point on page again/u);
	} finally {
		resume.resolve();
	}
	await expect(editor).toHaveValue("");
	await closeReview(page);
	await terminal.quit();
});

test("freezes unsaved text when background saving loses review authority", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-draft-expired-"));
	await using terminal = launchPi("regular", scratch.path, "source-only");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const open = page.getByRole("button", { name: "Comment", exact: true });
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	await open.click();
	await pairPreview(page, terminal);
	await expect(editor).toBeEditable();
	const ended = terminal.reply("viewer-review-ended");
	terminal.send({ endViewerReview: true });
	expect(await ended).toBe(true);
	await editor.fill("Remember this");
	await expect(page.locator("#comment-status")).toContainText("This tab is no longer connected to Pi.");
	await expect(editor).not.toBeEditable();
	await expect(page.getByRole("button", { name: "Keep private" })).toBeDisabled();
	await open.click();
	await pairPreview(page, terminal);
	await expect(editor).toBeEditable();
	await expect(editor).toHaveValue("Remember this");
	await closeReview(page);
	await terminal.quit();
});

test("keeps Add active while opening Comments during a pending save", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-draft-flush-"));
	await using terminal = launchPi("regular", scratch.path, "pin-layout");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	const saved = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await routeNextComment(page, "save-draft", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		saved.resolve();
		await release.promise;
		await route.fulfill({ response });
	});
	await editor.fill("Review the junction");
	await page.getByRole("button", { name: "Keep private" }).click();
	await saved.promise;
	try {
		await page.locator("#comments").evaluate(async (details) => {
			const toggled = Promise.withResolvers<void>();
			details.addEventListener(
				"toggle",
				() => {
					toggled.resolve();
				},
				{ once: true },
			);
			details.setAttribute("open", "");
			await toggled.promise;
		});
	} finally {
		release.resolve();
	}
	await expect(page.locator("#submitted-annotations li")).toHaveText(["Review the junctionAsk Pi…"]);
	await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
	await closeReview(page);
	await terminal.quit();
});

test("clears a rejection after the corrected draft saves", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-draft-invalid-"));
	await using terminal = launchPi("regular", scratch.path, "pin-layout");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	await editor.fill("Check\tthis");
	await expect(page.locator("#comment-status")).toContainText("This comment was not accepted.");
	await editor.fill("Check this");
	await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
	await expect(page.locator("#comment-status")).toBeEmpty();
	await closeReview(page);
	await terminal.quit();
});

test("adds the latest edit after a lost autosave response", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-draft-lost-"));
	await using terminal = launchPi("regular", scratch.path, "pin-layout");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	await routeNextComment(page, "save-draft", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		await route.abort();
	});
	await editor.fill("First edit");
	await expect(page.getByRole("button", { name: "Retry draft" })).toBeVisible();
	await editor.fill("Second edit");
	await page.getByRole("button", { name: "Keep private" }).click();
	await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
	await page.locator("#comments > summary").click();
	await expect(page.locator("#comments").getByRole("listitem")).toHaveText(["Second editAsk Pi…"]);
	await closeReview(page);
	await terminal.quit();
});

test("offers a draft retry when pairing from Comments without the editor", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-retry-load-"));
	await using terminal = launchPi("regular", scratch.path, "pin-layout");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	await page.locator("#comments > summary").click();
	await routeNextComment(page, "draft", (route) => route.abort());
	await pairPreview(page, terminal);
	const retry = page.getByRole("button", { name: "Retry draft" });
	await expect(retry).toBeVisible();
	await retry.click();
	await expect(page.getByRole("button", { name: "Whole artefact", exact: true })).toBeEnabled();
	await expect(retry).toBeHidden();
	await closeReview(page);
	await terminal.quit();
});

test("keeps both edits when another tab saves first and checks the revision on discard", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-draft-conflict-"));
	await using terminal = launchPi("regular", scratch.path, "pin-layout");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	const draftStatus = page.locator("#draft-status");
	await whole.click();
	await pairPreview(page, terminal);
	const remote = "Another tab saved this";
	const local = "My local edit";
	const competingSave = Promise.withResolvers<void>();
	const releaseSave = Promise.withResolvers<void>();
	await routeNextComment(page, "save-draft", async (route) => {
		const fields = new URLSearchParams(route.request().postData() ?? "");
		fields.set("operation", "operation_00000000-0000-4000-8000-000000000001");
		fields.set("comment", remote);
		const parallel = await route.fetch({ postData: fields.toString() });
		expect(parallel.status()).toBe(200);
		competingSave.resolve();
		await releaseSave.promise;
		await route.continue();
	});
	await editor.fill(local);
	await competingSave.promise;
	try {
		await page.getByRole("button", { name: "Disconnect comments" }).click();
	} finally {
		releaseSave.resolve();
	}
	await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
	await expect(draftStatus).toContainText("conflicts with the saved draft");
	await expect(editor).toHaveValue(local);
	await whole.click();
	await pairPreview(page, terminal);
	await expect(page.locator("#draft-conflict blockquote")).toHaveText(remote);
	await expect(editor).toHaveValue(local);
	await expect(page.getByRole("button", { name: "Keep private" })).toBeDisabled();
	const pick = page.getByRole("button", { name: "Point on page", exact: true });
	await pick.click();
	await expect(pick).toHaveAttribute("aria-pressed", "true");
	await page.getByRole("button", { name: "Keep my edits" }).click();
	await expect(pick).toHaveAttribute("aria-pressed", "false");
	await expect(editor).toBeEditable();
	await expect(draftStatus).toHaveText("Draft saved privately.");
	await closeReview(page);
	await page.reload();
	await whole.click();
	await pairPreview(page, terminal);
	await expect(editor).toHaveValue(local);
	await page.getByRole("button", { name: "Discard draft" }).click();
	await expect(editor).toHaveValue("");
	await closeReview(page);
	await page.reload();
	await whole.click();
	await pairPreview(page, terminal);
	await expect(editor).toBeEditable();
	await expect(editor).toHaveValue("");
	await closeReview(page);
	await terminal.quit();
});

function quoteHighlight(passage: Readonly<Locator>) {
	return passage.evaluate((node) => ({
		dimmed: CSS.highlights.has("review-quote-background"),
		text: Array.from(CSS.highlights.get("review-quote") ?? [], (range) =>
			range instanceof Range && node.contains(range.commonAncestorContainer) ? range.toString() : undefined,
		),
	}));
}

test("coalesces earlier quote navigation while a match is pending", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-match-quote-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	await page.locator("#comments > summary").click();
	const pane = page.locator("#earlier-pins");
	await pane.locator("summary").click();
	const row = pane.getByRole("listitem").filter({ hasText: "Identify the quay under review." });
	const review = row.getByRole("button", { name: "Review matches" });
	const chooser = page.getByRole("region", { name: "Place earlier quote" });
	const confirm = chooser.getByRole("button", { name: "Confirm placement" });
	await routeNextComment(page, "quote-match", (route) => route.abort());
	await review.click();
	await expect(chooser).toContainText("Could not load this match.");
	await expect(confirm).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(review).toBeFocused();

	const pending = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const requests: string[] = [];
	page.on("request", (request) => {
		if (isCommentAction(request, "quote-match")) {
			requests.push(new URLSearchParams(request.postData() ?? "").get("index") ?? "");
		}
	});
	await routeNextComment(page, "quote-match", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		pending.resolve();
		await release.promise;
		await route.fulfill({ response });
	});
	try {
		await review.click();
		await pending.promise;
		await expect(confirm).toBeFocused();
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowLeft");
		await page.keyboard.press("ArrowLeft");
		await expect(confirm).toBeDisabled();
	} finally {
		release.resolve();
	}
	await expect(chooser).toContainText("3 of 3");
	await expect(confirm).toBeEnabled();
	expect(requests).toStrictEqual(["0", "2"]);
	const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const last = frame.getByText("Field review", { exact: true }).last();
	await expect.poll(() => quoteHighlight(last)).toStrictEqual({ dimmed: true, text: ["Field review"] });
	const loading = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	await routeNextComment(page, "quote-match", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		loading.resolve();
		await finish.promise;
		await route.fulfill({ response });
	});
	try {
		await last.click();
		await page.keyboard.press("ArrowLeft");
		await loading.promise;
		await expect(confirm).toBeDisabled();
		await page.keyboard.press("Escape");
		await expect(review).toBeFocused();
	} finally {
		finish.resolve();
	}
	await closeReview(page);
	await terminal.quit();
});

function delayPlacementReports() {
	const held: { event?: MessageEvent<unknown> } = {};
	addEventListener("message", (event) => {
		const data: unknown = event.data;
		const { dataset } = document.documentElement;
		const delay = dataset["delayReport"];
		if (
			delay === undefined ||
			data === null ||
			typeof data !== "object" ||
			!("kind" in data) ||
			data.kind !== delay ||
			(delay === "spotlight-visibility" && "point" in data && data.point !== "outside")
		) {
			return;
		}
		event.stopImmediatePropagation();
		dataset["reportPending"] = delay;
		held.event = new MessageEvent("message", { data, origin: event.origin, source: event.source });
	});
	addEventListener("release-report", () => {
		const { dataset } = document.documentElement;
		delete dataset["delayReport"];
		delete dataset["reportPending"];
		if (held.event) {
			dispatchEvent(held.event);
			delete held.event;
		}
	});
}

test("confirms a quotation across inline markup only while the text is visible in its scroll container", async ({
	page,
}) => {
	await page.addInitScript(delayPlacementReports);
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-clip-quote-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	await page.locator("#comments > summary").click();
	const pane = page.locator("#earlier-pins");
	await pane.locator("summary").click();
	const row = pane.getByRole("listitem").filter({ hasText: "Include a scale on the map." });
	await row.getByRole("button", { name: "Choose passage" }).click();
	const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const block = frame.locator("pre");
	await block.evaluate((node) => {
		document.getSelection()?.setBaseAndExtent(node.firstChild!, 0, node.lastChild!, 2);
	});
	await page.getByRole("button", { name: "Use selection", exact: true }).press("Enter");
	const confirm = page.getByRole("button", { name: "Confirm placement" });
	await expect(confirm).toBeEnabled();
	await expect.poll(() => quoteHighlight(block)).toStrictEqual({ dimmed: true, text: ["Harbour"] });
	const placements: string[] = [];
	page.on("request", (request) => {
		if (isCommentAction(request, "place-quote")) {
			placements.push(new URLSearchParams(request.postData() ?? "").get("source") ?? "");
		}
	});
	const root = page.locator("html");
	const chooser = page.getByRole("region", { name: "Place earlier quote" });
	await pMap(
		["quote-preview", "confirm-quote-ack"],
		async (delay) => {
			await expect(confirm).toBeFocused();
			await root.evaluate((node, kind) => {
				node.dataset["delayReport"] = kind;
			}, delay);
			if (delay === "confirm-quote-ack") {
				await page.keyboard.press("Enter");
				await expect(root).toHaveAttribute("data-report-pending", delay);
			}
			await block.evaluate((node) => {
				const [quote] = CSS.highlights.get("review-quote")!;
				if (!(quote instanceof Range)) {
					throw new Error("Missing quotation");
				}
				node.scrollLeft = quote.getBoundingClientRect().right - node.getBoundingClientRect().left / 2;
			});
			if (delay === "quote-preview") {
				await expect(root).toHaveAttribute("data-report-pending", delay);
				await expect(confirm).toBeEnabled();
				await page.keyboard.press("Enter");
			}
			await expect(chooser).toContainText("Bring the passage into view");
			await page.evaluate(() => dispatchEvent(new Event("release-report")));
			await expect(confirm).toBeDisabled();
			expect(placements).toStrictEqual([]);
			await block.evaluate((node) => {
				node.scrollLeft = 0;
			});
			await expect(confirm).toBeEnabled();
		},
		{ concurrency: 1 },
	);
	await confirm.press("Enter");
	await expect(row.getByRole("button", { name: "Locate text" })).toBeFocused();
	expect(placements).toStrictEqual(["manual"]);
	await closeReview(page);
	await terminal.quit();
});

test("remembers the chosen occurrence and replacement passage for earlier quotes", async ({ page }) => {
	await page.addInitScript(delayPlacementReports);
	await page.setViewportSize({ width: 1360, height: 850 });
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-place-quote-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	const pane = page.locator("#earlier-pins");
	const openEarlier = async () => {
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		await page.locator("#comments > summary").click();
		await pane.locator("summary").click();
	};
	await openEarlier();
	const repeated = pane.getByRole("listitem").filter({ hasText: "Identify the quay under review." });
	const missing = pane.getByRole("listitem").filter({ hasText: "Include a scale on the map." });
	const locateMatch = repeated.getByRole("button", { name: "Locate text" });
	const locateReplacement = missing.getByRole("button", { name: "Locate text" });
	const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const matches = frame.getByText("Field review", { exact: true });
	const replacement = frame.getByText("Updated map", { exact: true });
	const chooser = page.getByRole("region", { name: "Place earlier quote" });
	const confirm = chooser.getByRole("button", { name: "Confirm placement" });
	const review = repeated.getByRole("button", { name: "Review matches" });
	await expect(review).toBeEnabled();
	await review.press("Enter");
	await expect(chooser).toContainText("1 of 3");
	await expect(confirm).toBeFocused();
	await expect.poll(() => quoteHighlight(matches.first())).toStrictEqual({ dimmed: true, text: ["Field review"] });
	const root = page.locator("html");
	await root.evaluate((node) => {
		node.dataset["delayReport"] = "confirm-quote-ack";
	});
	await page.keyboard.press("Enter");
	await expect(root).toHaveAttribute("data-report-pending", "confirm-quote-ack");
	await chooser.getByRole("button", { name: "Next match" }).press("Enter");
	await expect(chooser).toContainText("2 of 3");
	await expect.poll(() => quoteHighlight(matches.nth(1))).toStrictEqual({ dimmed: true, text: ["Field review"] });
	await page.evaluate(() => dispatchEvent(new Event("release-report")));
	await expect(confirm).toBeEnabled();
	await confirm.press("Enter");
	await expect(locateMatch).toBeFocused();
	await expect.poll(() => quoteHighlight(matches.nth(1))).toStrictEqual({ dimmed: false, text: [] });

	await missing.getByRole("button", { name: "Choose passage" }).click();
	await replacement.evaluate((node) => {
		node.style.display = "contents";
	});
	await replacement.selectText();
	await page.getByRole("button", { name: "Use selection", exact: true }).click();
	await expect(chooser.locator("blockquote")).toHaveText("Updated map");
	await expect.poll(() => quoteHighlight(replacement)).toStrictEqual({ dimmed: true, text: ["Updated map"] });
	const disclosure = frame.getByText("Map details", { exact: true });
	await disclosure.click();
	await expect(confirm).toBeDisabled();
	await disclosure.click();
	await expect(confirm).toBeEnabled();
	await confirm.click();
	await expect(locateReplacement).toBeFocused();
	const choose = missing.getByRole("button", { name: "Choose passage" });
	await choose.click();
	await matches.first().selectText();
	const use = page.getByRole("button", { name: "Use selection", exact: true });
	await expect(use).toBeVisible();
	await use.press("Escape");
	await expect(chooser).toBeHidden();
	await expect(choose).toBeFocused();
	await closeReview(page);
	await page.reload();
	await openEarlier();
	await expect(locateMatch).toBeEnabled();
	await locateMatch.press("Enter");
	await expect.poll(() => quoteHighlight(matches.nth(1))).toStrictEqual({ dimmed: false, text: ["Field review"] });
	await expect(missing.locator("blockquote")).toHaveText(["Old map", "Updated map"]);
	await locateReplacement.press("Enter");
	await expect.poll(() => quoteHighlight(replacement)).toStrictEqual({ dimmed: false, text: ["Updated map"] });
	await closeReview(page);
	await terminal.quit();
});

test("reviews competing matches and manually places a missing pin without editing a draft", async ({ page }) => {
	await page.setViewportSize({ width: 1360, height: 850 });
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-confirm-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	const draft = "Private note about the map";
	await editor.fill(draft);
	await page.locator("#comments > summary").click();
	const pane = page.locator("#earlier-pins");
	await pane.locator("summary").click();
	const row = pane.getByRole("listitem").filter({ hasText: "Clarify which route is step-free." });
	const review = row.getByRole("button", { name: "Review matches" });
	const confirm = page.getByRole("button", { name: "Confirm placement" });
	const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	await review.focus();
	await page.keyboard.down("Enter");
	const chooser = page.getByRole("region", { name: "Place earlier pin" });
	await expect(chooser).toContainText("1 of 4");
	await expect(frame.locator('[data-review-candidate="1"][data-current]')).toBeVisible();
	await expect(confirm).toBeFocused();
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(confirm).toBeFocused();
	await frame.getByText("North quay access notes.", { exact: true }).click();
	await page.keyboard.press("ArrowRight");
	await expect(chooser).toContainText("2 of 4");
	await expect(frame.locator('[data-review-candidate="2"][data-current]')).toBeVisible();
	const [suggestion, point] = await Promise.all([
		frame.locator("[data-review-option]").nth(1).boundingBox(),
		frame.locator("[data-review-point]").boundingBox(),
	]);
	assert.ok(suggestion && point);
	expect(point.x + point.width / 2).toBeCloseTo(suggestion.x + suggestion.width * 0.2, 0);
	expect(point.y + point.height / 2).toBeCloseTo(suggestion.y + suggestion.height * 0.75, 0);
	await expect(confirm).toBeEnabled();
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Input.synthesizePinchGesture", {
		x: 1100,
		y: 200,
		scaleFactor: 3,
		relativeSpeed: 2000,
		gestureSourceType: "touch",
	});
	await expect.poll(() => page.evaluate(() => visualViewport?.offsetLeft)).toBeGreaterThan(point.x + point.width);
	await expect(confirm).toBeDisabled();
	await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
	await expect(confirm).toBeEnabled();
	await frame.getByText("New route", { exact: true }).evaluate(() => {
		window.scrollTo(0, document.body.scrollHeight);
	});
	await expect(confirm).toBeDisabled();
	await expect(chooser).toContainText("Match out of view", { useInnerText: true });
	await page.keyboard.press("Escape");
	await expect(frame.locator("[data-review-spotlight]")).toHaveCount(0);
	await expect(review).toBeFocused();
	await expect(row.getByRole("button", { name: /Locate/u })).toHaveCount(0);
	await review.click();
	await frame.locator('[data-review-candidate="2"] span').click();
	await expect(chooser).toContainText("2 of 4 · Target 4");
	await frame.locator('[data-review-candidate="1"] span').click();
	await expect(chooser).toContainText("1 of 4 · Target 3");
	await chooser.getByRole("button", { name: "Next match" }).click();
	await expect(confirm).toBeEnabled();
	await confirm.press("Enter");
	await expect(row.getByRole("button", { name: "Locate Field review" })).toBeFocused();
	await expect(editor).toHaveValue(draft);
	await page.setViewportSize({ width: 390, height: 844 });
	const missing = pane.getByRole("listitem").filter({ hasText: "Explain why the former path is closed." });
	await missing.getByRole("button", { name: "Place pin" }).click();

	const route = frame.getByText("New route", { exact: true });
	await expect(route).toHaveJSProperty("tabIndex", 0);
	await route.click();
	await expect(chooser).toContainText("New route");
	await confirm.click();
	await expect(missing.getByRole("button", { name: "Locate New route" })).toBeFocused();
	await page.setViewportSize({ width: 390, height: 400 });
	const original = missing.getByRole("button", { name: "View original" });
	const position = await frame.locator("body").evaluate(() => scrollY);
	const historyLength = await page.evaluate(() => history.length);
	const dialog = page.getByRole("dialog", { name: "Original version 1" });
	const historical = dialog.getByTitle("Version 1 preview");
	const preview = historical.contentFrame();
	await routeNextComment(page, "check", async (check) => {
		const response = await check.fetch();
		await expect(historical).toBeHidden();
		await preview.locator("body").evaluate(() => {
			window.scrollTo(0, 0);
		});
		await check.fulfill({ response });
	});
	await original.focus();
	await page.keyboard.down("Enter");
	await expect(dialog).toContainText("Explain why the former path is closed.");
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(historical).toHaveAttribute("sandbox", "");
	await expect(historical).toBeVisible();
	await expect(preview.locator("#original-pin")).toHaveText("Closed path");
	await expect(preview.locator("#original-pin")).toBeInViewport();
	await expect(preview.getByText("New route", { exact: true })).toHaveCount(0);
	await dialog.getByRole("button", { name: "Return to version 2" }).press("Enter");
	await expect(dialog).toHaveCount(0);
	await expect(original).toBeFocused();
	expect(await page.evaluate(() => history.length)).toBe(historyLength);
	expect(await frame.locator("body").evaluate(() => scrollY)).toBe(position);
	await expect(editor).toHaveValue(draft);
	await pane.getByRole("button", { name: "Newest earlier comments" }).click();
	await expect(pane.locator("#earlier-pins-status")).toHaveText("");
	await expect(missing.getByRole("button", { name: "Locate New route" })).toBeEnabled();
	await expect(row.getByRole("button", { name: "Locate Field review" })).toBeEnabled();
	await closeReview(page);
	await terminal.quit();
});

for (const change of ["review ends", "binding changes", "request fails"] as const) {
	test(`recovers when the ${change} while opening an original pin`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-original-pin-"));
		await using terminal = launchPi("regular", scratch.path, "submitted-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const editor = page.getByRole("textbox", { name: "Comment on the page" });
		const draft = "Keep this private draft.";
		await editor.fill(draft);
		await page.locator("#comments > summary").click();
		const pane = page.locator("#earlier-pins");
		await pane.locator("summary").click();
		const row = pane.getByRole("listitem").filter({ hasText: "Explain why the former path is closed." });
		await page.route(/\/rendition\?original=/u, async (route) => {
			if (change === "request fails") {
				await route.abort();
				return;
			}
			if (change === "binding changes") {
				await publishLaterPreview(terminal, 3);
			} else {
				const ended = terminal.reply("viewer-review-ended");
				terminal.send({ endViewerReview: true });
				expect(await ended).toBe(true);
			}
			await route.continue();
		});
		const original = row.getByRole("button", { name: "View original" });
		await original.click();
		const dialog = page.getByRole("dialog", { name: "Original version 1" });
		if (change === "request fails") {
			await expect(dialog.getByRole("status")).toContainText(
				"Return to the current version and refresh Earlier comments.",
			);
			await expect(dialog.locator("iframe")).toHaveCount(0);
			await dialog.getByRole("button", { name: "Return to version 2" }).click();
			await expect(original).toBeFocused();
			await closeReview(page);
		} else {
			await expect(page.locator("#comment-status")).toContainText(
				change === "binding changes"
					? "This tab no longer matches the conversation."
					: "This tab is no longer connected to Pi.",
			);
			await expect(dialog).toHaveCount(0);
			await expect(row).toHaveCount(0);
			await expect(page.getByRole("button", { name: "Keep private" })).toBeDisabled();
		}
		await expect(editor).toHaveValue(draft);
		await terminal.quit();
	});
}

test("confirms a manual placement only while the selected point on a tall element is visible", async ({ page }) => {
	await page.addInitScript(delayPlacementReports);
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-place-point-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	await page.locator("#comments > summary").click();
	const pane = page.locator("#earlier-pins");
	await pane.locator("summary").click();
	const row = pane.getByRole("listitem").filter({ hasText: "Explain why the former path is closed." });
	const preview = page.getByTitle("Limited source-derived preview", { exact: true });
	const frame = preview.contentFrame();
	const transparent = frame.getByText("Field report", { exact: true });
	await transparent.evaluate((node) => {
		node.style.opacity = "0";
	});
	await row.getByRole("button", { name: "Place pin" }).click();
	const block = frame.locator("pre");
	await expect(block).toHaveJSProperty("tabIndex", 0);
	await expect(transparent).toHaveJSProperty("tabIndex", -1);
	await transparent.click();
	await block.click({ position: { x: 70, y: 25 } });
	const confirm = page.getByRole("button", { name: "Confirm placement" });
	await expect(confirm).toBeEnabled();
	expect(await block.evaluate((node) => node.getBoundingClientRect().top + 25)).toBeGreaterThanOrEqual(0);
	const marker = frame.locator("[data-review-point]");
	await expect(marker).toBeInViewport();
	const [target, point] = await Promise.all([block.boundingBox(), marker.boundingBox()]);
	assert.ok(target && point);
	const placements: string[] = [];
	page.on("request", (request) => {
		const fields = new URLSearchParams(request.postData() ?? "");
		if (fields.get("action") === "place") {
			placements.push(fields.get("choice") ?? "");
		}
	});
	const chooser = page.getByRole("region", { name: "Place earlier pin" });
	const layout = () => Promise.all([preview.boundingBox(), confirm.boundingBox()]);
	const initial = await layout();
	const root = page.locator("html");
	await pMap(
		["spotlight-visibility", "confirm-spotlight-ack"],
		async (delay) => {
			await expect(confirm).toBeFocused();
			await expect(confirm).toBeEnabled();
			expect(await chooser.ariaSnapshot()).not.toContain("Match out of view");
			await root.evaluate((node, kind) => {
				node.dataset["delayReport"] = kind;
			}, delay);
			if (delay === "confirm-spotlight-ack") {
				await page.keyboard.press("Enter");
				await expect(root).toHaveAttribute("data-report-pending", delay);
			}
			await block.evaluate((node) => {
				node.scrollIntoView({ block: "center" });
			});
			await expect(block).toBeInViewport();
			await expect(marker).toBeHidden();
			if (delay === "spotlight-visibility") {
				await expect(root).toHaveAttribute("data-report-pending", delay);
				await expect(confirm).toBeEnabled();
				await page.keyboard.press("Enter");
			}
			await expect(chooser).toContainText("Match out of view", { useInnerText: true });
			expect(await chooser.ariaSnapshot()).toContain("Match out of view");
			expect(await layout()).toStrictEqual(initial);
			await page.evaluate(() => dispatchEvent(new Event("release-report")));
			await expect(confirm).toBeDisabled();
			expect(placements).toStrictEqual([]);
			await block.evaluate((node) => {
				node.scrollIntoView({ block: "start" });
			});
			await expect(marker).toBeInViewport();
		},
		{ concurrency: 1 },
	);
	const placed = page.waitForResponse((response) => isCommentAction(response.request(), "place"));
	await confirm.click();
	const response = await placed;
	const reply: unknown = await response.json();
	assert.ok(typeof reply === "object" && reply && "point" in reply);
	assert.ok(typeof reply.point === "object" && reply.point && "position" in reply.point);
	const { position } = reply.point;
	assert.ok(typeof position === "object" && position && "x" in position && "y" in position);
	assert.ok(typeof position.x === "number" && typeof position.y === "number");
	expect(point.x + point.width / 2).toBeCloseTo(target.x + target.width * position.x, 0);
	expect(point.y + point.height / 2).toBeCloseTo(target.y + target.height * position.y, 0);
	await expect(row.getByRole("button", { name: /Locate Harbour conditions/u })).toBeFocused();
	await closeReview(page);
	await terminal.quit();
});

for (const { target, comment, action, locate } of [
	{ target: "pin", comment: "Clarify which route is step-free.", action: "place", locate: "Locate Field review" },
	{ target: "passage", comment: "Identify the quay under review.", action: "place-quote", locate: "Locate text" },
] as const) {
	test(`reloads earlier comments after the preview disconnects during confirmation of a ${target}`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-place-reload-"));
		await using terminal = launchPi("regular", scratch.path, "submitted-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		await page.locator("#comments > summary").click();
		const pane = page.locator("#earlier-pins");
		await pane.locator("summary").click();
		const row = pane.getByRole("listitem").filter({ hasText: comment });
		await row.getByRole("button", { name: "Review matches" }).click();
		const saved = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await routeNextComment(page, action, async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			saved.resolve();
			await release.promise;
		});
		try {
			await page.getByRole("button", { name: "Confirm placement" }).click();
			await saved.promise;
			const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
			await frame.locator("body").evaluate(() => {
				location.reload();
			});
			await expect(pane.locator("#earlier-pins-status")).toContainText(`Could not verify the ${target} placement.`);
			await expect(row).toHaveCount(0);
		} finally {
			release.resolve();
		}
		await pane.getByRole("button", { name: "Newest earlier comments" }).click();
		await expect(row.getByRole("button", { name: locate })).toBeEnabled();
		await closeReview(page);
		await terminal.quit();
	});
}

for (const draft of ["empty", "saved", "reloaded"]) {
	test(`quotes a Unicode selection across paragraphs and locates it after reopening review (draft: ${draft})`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-selection-"));
		await using terminal = launchPi("regular", scratch.path, "quote");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const whole = page.getByRole("textbox", { name: "Comment on the page" });
		await expect(whole).toBeEditable();
		if (draft !== "empty") {
			await whole.fill("Unfinished");
			await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
		}
		await closeReview(page);
		if (draft === "reloaded") {
			await page.reload();
		}
		const rendition = page.getByTitle("Limited source-derived preview", { exact: true });
		await rendition.scrollIntoViewIfNeeded();
		const preview = rendition.contentFrame();
		const exact = "cafe\u0301 🌍\nand\n🧑‍🚀";
		await preview.locator("details").evaluate((details) => {
			const first = details.querySelector("p")?.firstChild;
			const last = details.querySelector("p:last-child")?.lastChild;
			if (!first || !last) {
				throw new Error("Missing review text");
			}
			document.getSelection()?.setBaseAndExtent(last, "🧑‍🚀".length, first, 4);
		});
		await page.getByRole("button", { name: "Comment on selection" }).click();
		await pairPreview(page, terminal);
		const editor = page.getByRole("textbox", { name: "Comment on this text" });
		await expect(editor).toBeFocused();
		await expect(page.locator("#comment-target bdi")).toHaveText(exact);
		if (draft !== "empty") {
			await expect(page.locator("#draft-conflict")).toBeVisible();
			await expect(page.locator("#saved-target")).toHaveText("Whole artefact");
			await expect(editor).toHaveValue("Unfinished");
			await expect(page.getByRole("button", { name: "Keep private" })).toBeDisabled();
			await page.getByRole("button", { name: "Use selected text" }).click();
		}
		await editor.fill("Keep this passage");
		if (draft === "reloaded") {
			await routeNextComment(page, "draft", (route) => route.abort());
		}
		await page.getByRole("button", { name: "Keep private" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		if (draft === "reloaded") {
			await page.getByRole("button", { name: "Retry draft" }).click();
		} else {
			await expect(page.locator("#comment-composer")).toBeHidden();
			await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		}
		await expect(whole).toBeEditable();
		await expect(whole).toHaveValue("");
		await closeReview(page);
		await page.reload();
		await page.locator("#comments > summary").click();
		await pairPreview(page, terminal);
		const row = page.locator("#submitted-annotations li");
		await expect(row.locator("blockquote")).toHaveText(exact);
		await expect(row).toContainText("Keep this passage");
		await preview.locator("summary").click();
		await row.getByRole("button", { name: "Locate text" }).press("Enter");
		await expect(preview.locator("details")).toHaveAttribute("open", "");
		await expect
			.poll(() =>
				preview
					.locator("body")
					.evaluate(() =>
						Array.from(CSS.highlights.get("review-quote") ?? [], (range) =>
							range instanceof Range ? range.toString() : undefined,
						),
					),
			)
			.toStrictEqual([exact.replaceAll("\n", "")]);
		await closeReview(page);
		await terminal.quit();
	});
}

for (const navigation of ["in the same page", "after reload"]) {
	test(`resolves an interrupted Add at a hidden point ${navigation}`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-retry-add-"));
		await using terminal = launchPi("regular", scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const editor = page.getByRole("textbox", { name: "Comment on the page" });
		const add = page.getByRole("button", { name: "Keep private" });
		await whole.click();
		await pairPreview(page, terminal);
		await editor.fill("Keep this note");
		await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
		await routeNextComment(page, "add", (route) => route.abort());
		await add.click();
		await expect(page.locator("#comment-status")).toContainText("Try saving again");
		await page.getByRole("button", { name: "Disconnect comments" }).click();
		await expect(page.locator("#comment-status")).toContainText("Private comments disconnected.");

		terminal.send({ hiddenPoint: true });
		expect(await terminal.reply("hidden")).toBe(true);
		if (navigation === "after reload") {
			await page.reload();
		}
		await whole.click();
		await pairPreview(page, terminal);
		await add.click();
		await page.getByRole("button", { name: "Use a new submission" }).click();
		await page.getByRole("button", { name: "Refresh comments" }).click();
		await expect(editor).toHaveValue("Keep this note");
		const copy = page.getByRole("button", { name: "Copy to this point" });
		await expect(copy).toBeVisible();
		await expect(add).toBeDisabled();
		await copy.click();
		await expect(editor).toBeEditable();
		await expect(page.locator("#draft-status")).toContainText("Draft stays in this tab");
		await add.click();
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		await closeReview(page);
		await terminal.quit();
	});
}

test("allows local comments without promising a recoverable draft at a hidden point", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-hidden-point-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	terminal.send({ hiddenPoint: true });
	expect(await terminal.reply("hidden")).toBe(true);
	await openPreview(page, terminal);
	const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
	const editor = page.getByRole("textbox", { name: "Comment on the page" });
	await whole.click();
	await pairPreview(page, terminal);
	await expect(page.locator("#draft-status")).toContainText("Draft stays in this tab");
	await expect(page.getByRole("button", { name: "Find earlier draft" })).toBeHidden();
	await editor.fill("Local annotation");
	await closeReview(page);
	await whole.click();
	await pairPreview(page, terminal);
	await expect(editor).toBeEditable();
	await expect(editor).toHaveValue("Local annotation");
	const posted = page.waitForRequest((request) => isCommentAction(request, "add"));
	await page.getByRole("button", { name: "Keep private" }).click();
	const submitted = await posted;
	expect(new URLSearchParams(submitted.postData() ?? "").has("draftRevision")).toBe(false);
	await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
	await page.locator("#comments > summary").click();
	await expect(page.locator("#submitted-annotations li")).toHaveText(["Local annotationAsk Pi…"]);
	await closeReview(page);
	await terminal.quit();
});

test("copies an earlier pin draft only on request after the conversation advances", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-draft-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const pick = page.getByRole("button", { name: "Point on page", exact: true });
	const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
	const editor = page.getByRole("textbox", { name: "Comment on this detail" });
	const blank = page.getByRole("textbox", { name: "Comment on the page" });
	const status = page.locator("#draft-status");
	const draft = "Private notes about the heading";
	await pick.click();
	await pairPreview(page, terminal);
	await expect(pick).toBeEnabled();
	await pick.press("Enter");
	await expect(
		page
			.getByTitle("Limited source-derived preview", { exact: true })
			.contentFrame()
			.getByRole("heading", { name: "Demo report", exact: true }),
	).toBeFocused();
	await page.keyboard.press("Enter");
	await editor.fill(draft);
	await expect(status).toHaveText("Draft saved privately.");
	await closeReview(page);

	terminal.send({ continueConversation: true });
	expect(await terminal.reply("continued")).toBe(true);
	await whole.click();
	await pairPreview(page, terminal);
	const find = page.getByRole("button", { name: "Find earlier draft" });
	const preview = page.getByRole("region", { name: "Earlier private draft" });
	await expect(find).toBeEnabled();
	await expect(blank).toHaveValue("");
	await expect(preview).toBeHidden();
	await find.press("Enter");
	await expect(preview).toBeFocused();
	await expect(preview).toContainText("Demo report");
	await expect(preview.locator("blockquote")).toHaveText(draft);
	await expect(blank).toHaveValue("");
	await preview.getByRole("button", { name: "Dismiss earlier draft" }).click();
	await expect(preview).toBeHidden();
	await expect(find).toBeFocused();
	await expect(blank).toHaveValue("");
	await find.click();
	await preview.getByRole("button", { name: "Copy draft here" }).click();
	await expect(editor).toHaveValue(draft);
	await expect(status).toHaveText("Draft saved privately.");
	await expect(find).toBeHidden();
	await closeReview(page);
	await page.reload();
	await whole.click();
	await pairPreview(page, terminal);
	await expect(editor).toHaveValue(draft);
	await expect(page.locator("#comment-target")).toContainText("Demo report");
	await page.locator("#comments > summary").click();
	await expect(page.getByText("No comments yet.")).toBeVisible();
	await closeReview(page);
	await terminal.quit();
});
