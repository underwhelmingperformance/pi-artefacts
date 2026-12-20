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

test("reviews competing matches and manually places a missing pin without editing a draft", async ({ page }) => {
	await page.setViewportSize({ width: 1360, height: 850 });
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-confirm-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const editor = page.getByRole("textbox", { name: "Whole-artefact comment" });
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
	await original.focus();
	await page.keyboard.down("Enter");
	const dialog = page.getByRole("dialog", { name: "Original version 1" });
	await expect(dialog).toContainText("Explain why the former path is closed.");
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	const historical = dialog.getByTitle("Version 1 preview");
	await expect(historical).toHaveAttribute("sandbox", "");
	await expect(historical).toBeVisible();
	const preview = historical.contentFrame();
	await expect(preview.locator("#original-pin")).toHaveText("Closed path");
	await expect(preview.locator("#original-pin")).toBeInViewport();
	await expect(preview.getByText("New route", { exact: true })).toHaveCount(0);
	await dialog.getByRole("button", { name: "Return to version 2" }).press("Enter");
	await expect(dialog).toHaveCount(0);
	await expect(original).toBeFocused();
	expect(await frame.locator("body").evaluate(() => scrollY)).toBe(position);
	await expect(editor).toHaveValue(draft);
	await pane.getByRole("button", { name: "Newest earlier pins" }).click();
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
		const editor = page.getByRole("textbox", { name: "Whole-artefact comment" });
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
			await expect(dialog.getByRole("status")).toContainText("Return to the current version and refresh Earlier pins.");
			await expect(dialog.locator("iframe")).toHaveCount(0);
			await dialog.getByRole("button", { name: "Return to version 2" }).click();
			await expect(original).toBeFocused();
			await closeReview(page);
		} else {
			await expect(page.locator("#comment-status")).toContainText(
				change === "binding changes" ? "The binding changed." : "Review ended.",
			);
			await expect(dialog).toHaveCount(0);
			await expect(row).toHaveCount(0);
			await expect(page.getByRole("button", { name: "Add comment" })).toBeDisabled();
		}
		await expect(editor).toHaveValue(draft);
		await terminal.quit();
	});
}

test("confirms a manual placement only while the selected point on a tall element is visible", async ({ page }) => {
	await page.addInitScript(() => {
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
	});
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
	await row.getByRole("button", { name: "Place pin" }).click();
	const preview = page.getByTitle("Limited source-derived preview", { exact: true });
	const frame = preview.contentFrame();
	const block = frame.locator("pre");
	await expect(block).toHaveJSProperty("tabIndex", 0);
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
	const placed = page.waitForResponse(
		(response) => new URLSearchParams(response.request().postData() ?? "").get("action") === "place",
	);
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

test("reloads earlier pins after the preview disconnects during confirmation", async ({ page }) => {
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
	const row = pane.getByRole("listitem").filter({ hasText: "Clarify which route is step-free." });
	await row.getByRole("button", { name: "Review matches" }).click();
	const saved = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await page.route(
		"**/comments",
		async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			saved.resolve();
			await release.promise;
		},
		{ times: 1 },
	);
	try {
		await page.getByRole("button", { name: "Confirm placement" }).click();
		await saved.promise;
		const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		await frame.locator("body").evaluate(() => {
			location.reload();
		});
		await expect(pane.locator("#earlier-pins-status")).toContainText("Could not verify the pin placement.");
		await expect(row).toHaveCount(0);
	} finally {
		release.resolve();
	}
	await pane.getByRole("button", { name: "Newest earlier pins" }).click();
	await expect(row.getByRole("button", { name: "Locate Field review" })).toBeEnabled();
	await closeReview(page);
	await terminal.quit();
});

test("quotes a Unicode selection across paragraphs and locates it after reopening review", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-selection-"));
	await using terminal = launchPi("regular", scratch.path, "quote");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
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
	const editor = page.getByRole("textbox", { name: "Text comment" });
	await expect(editor).toBeFocused();
	await expect(page.locator("#comment-target bdi")).toHaveText(exact);
	await editor.fill("Keep this passage");
	await page.getByRole("button", { name: "Add comment" }).click();
	await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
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
