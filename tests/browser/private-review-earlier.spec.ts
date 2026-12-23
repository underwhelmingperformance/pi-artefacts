import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, readdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Locator, Page, Request, Route } from "@playwright/test";
import pMap from "p-map";

import { exactReviewSelection } from "../../src/domain/exact-review-draft.ts";
import {
	closeReview,
	isCommentAction,
	isEarlierRead,
	openPreview,
	pairPreview,
	publishLaterPreview,
	routeNextComment,
} from "./private-review-fixture.ts";
import { addElementPin, holdFrameGeometry, launchPi, smoke, submitComment } from "./private-review-form-fixture.ts";

test("reads a reply to a sent question from the next version", smoke, async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-replies-"));
	await using terminal = launchPi("regular", scratch.path, "earlier-pins");
	const ready = await terminal.reply("ready");
	assert.ok(typeof ready === "string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, terminal);
	const question = "Has the timetable changed?";
	await page.getByRole("textbox", { name: "Comment on the page" }).fill(question);
	await submitComment(page, page.getByRole("button", { name: "Keep private" }), question);
	await page.getByText("Comments", { exact: true }).click();
	await page.getByRole("checkbox", { name: "Select comment 1", exact: true }).check();
	await page.getByRole("button", { name: "Share selected…" }).click();
	await page.getByRole("button", { name: "Send only", exact: true }).click();
	await expect(page.locator("#comment-status")).toContainText("Comments sent to Pi.");

	const text = "Yes, the weekend times have changed.";
	terminal.send({ answer: text, selection: exactReviewSelection(JSON.parse(ready)) });
	expect(await terminal.reply("answered")).toBe(text);
	await publishLaterPreview(terminal, 2);
	const opened = page.waitForEvent("popup");
	await page.getByRole("button", { name: "Open version 2" }).click();
	const latest = await opened;
	await latest.getByText("Comments", { exact: true }).click();
	await pairPreview(latest, terminal);
	const earlier = latest.locator("#earlier-pins");
	await earlier.getByText("Earlier comments", { exact: true }).click();
	const item = earlier.getByRole("listitem").filter({ hasText: question });
	await expect(item).toContainText("Original version 1");
	await expect(item).toContainText("Sent");
	await expect(item.getByRole("button", { name: "View original" })).toBeVisible();
	const replies = item.getByRole("button", { name: "Replies" });
	await replies.press("Enter");
	const thread = latest.getByRole("dialog", { name: "Replies from Pi" });
	await expect(thread).toContainText("Original version 1");
	await expect(thread.locator("blockquote")).toHaveText(question);
	await expect(thread.getByRole("listitem")).toHaveText([text]);
	await latest.keyboard.press("Escape");
	await expect(replies).toBeFocused();
	await closeReview(latest);
	await terminal.quit();
});

test("warns about unconfirmed delivery in earlier comments without offering to send or read replies", async ({
	page,
}) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-delivery-"));
	await using terminal = launchPi("regular", scratch.path, "earlier-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, terminal);
	const comment = "Has the timetable changed?";
	const pin = {
		kind: "document",
		annotationId: "annotation_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		placement: "a".repeat(64),
		version: 1,
		comment,
	};
	await routeNextComment(page, "earlier", (route) =>
		route.fulfill({ json: { kind: "earlier", pins: [{ ...pin, delivery: "pending" }] } }),
	);
	const earlier = page.locator("#earlier-pins");
	await earlier.getByText("Earlier comments", { exact: true }).click();
	const item = earlier.getByRole("listitem").filter({ hasText: comment });
	await expect(item).toContainText(
		"Delivery unconfirmed. Check the original Pi conversation before sending this text again.",
	);
	await expect(item.getByRole("button", { includeHidden: true })).toHaveText(["View original"]);
	await expect(item.getByRole("button", { name: "View original" })).toBeEnabled();
	await expect(item.getByRole("checkbox")).toHaveCount(0);
	await closeReview(page);
	await terminal.quit();
});

function earlierPinPage(comment: string) {
	return {
		kind: "earlier",
		pins: [{ kind: "pin", annotationId: "annotation_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", version: 1, comment }],
	};
}

function focusOwner(expected: Readonly<Pick<Element, "id" | "tagName">>): string | undefined {
	if (!document.hasFocus()) {
		return "outside the document";
	}
	const active = document.activeElement;
	if (active === expected) {
		return "expected control";
	}
	if (active === null) {
		return undefined;
	}
	const { id } = active;
	return id === "" ? active.tagName : id;
}

async function clickPagerWithoutFocusing(
	button: Readonly<Pick<Locator, "evaluate" | "click" | "getAttribute">>,
): Promise<void> {
	await button.evaluate((node) => {
		if (!(node instanceof HTMLButtonElement)) {
			throw new Error("Expected an Earlier paging button");
		}
		delete node.dataset["fixturePointerClick"];
		// Suppress Chromium's mouse-down focus default without cancelling the native click.
		node.addEventListener(
			"pointerdown",
			(event) => {
				if (event.isTrusted && event.isPrimary && event.pointerType === "mouse" && event.button === 0) {
					event.preventDefault();
				}
			},
			{ once: true },
		);
		node.addEventListener(
			"click",
			(event) => {
				node.dataset["fixturePointerClick"] = String(
					event.isTrusted && event instanceof PointerEvent && event.pointerType === "mouse" && event.button === 0,
				);
			},
			{ capture: true, once: true },
		);
	});
	await button.click();
	const trustedClick = await button.getAttribute("data-fixture-pointer-click");
	expect(trustedClick, "expected a trusted mouse click").toBe("true");
}

async function roundTripWithSameActiveElement(
	page: Readonly<Pick<Page, "bringToFront" | "evaluate" | "evaluateHandle">>,
	foreground: Readonly<Pick<Page, "bringToFront">>,
): Promise<void> {
	const active = await page.evaluateHandle(() => {
		const { promise, resolve } = Promise.withResolvers<Element | null>();
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				resolve(document.activeElement);
			});
		});
		return promise;
	});
	try {
		await foreground.bringToFront();
		await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
		expect(await page.evaluate((element) => document.activeElement === element, active)).toBe(true);
		await page.bringToFront();
		await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
		expect(await page.evaluate((element) => document.activeElement === element, active)).toBe(true);
	} finally {
		await active.dispose();
	}
}

async function preserveEarlierSelectionDuringSelectedRead(
	page: Readonly<Pick<Page, "route" | "unrouteAll" | "evaluate">>,
	summary: Readonly<Locator>,
	selectedRow: Readonly<Locator>,
	comment: Readonly<Locator>,
	note: string,
): Promise<void> {
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const intercept = async (route: Route) => {
		if (new URLSearchParams(route.request().postData() ?? "").get("action") !== "read") {
			await route.fallback();
			return;
		}
		try {
			const response = await route.fetch();
			expect(response.status()).toBe(200);
			expect(await response.json()).toMatchObject({ kind: "page" });
			arrived.resolve();
			await release.promise;
			await route.fulfill({ response });
		} catch (error) {
			arrived.reject(error);
			throw error;
		}
	};
	await page.route("**/comments", intercept);
	try {
		await summary.click();
		await arrived.promise;
		await expect(comment).toBeVisible();
		const oldSelectedRow = await selectedRow.elementHandle();
		const selected = await comment.evaluateHandle((item) => {
			const text = item.firstChild;
			if (!(text instanceof Text)) {
				throw new Error("Expected earlier comment text");
			}
			document.getSelection()?.setBaseAndExtent(text, 0, text, text.length);
			return item.closest("li");
		});
		try {
			expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(note);
			release.resolve();
			await expect.poll(() => oldSelectedRow.evaluate((node) => node.isConnected)).toBe(false);
			await expect(selectedRow).toBeVisible();
			expect(await comment.evaluate((item, previous) => item.closest("li") === previous, selected)).toBe(true);
			expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(note);
		} finally {
			await Promise.all([oldSelectedRow.dispose(), selected.dispose()]);
		}
	} finally {
		release.resolve();
		await page.unrouteAll({ behavior: "wait" });
	}
}

async function withholdOriginalEntry(scratch: string): Promise<AsyncDisposable & { readonly entry: string }> {
	const artefacts = join(scratch, "agent", "artefacts", "artefacts");
	const [artefact] = await readdir(artefacts);
	assert.ok(artefact !== undefined);
	const entry = join(artefacts, artefact, "versions", "1", "files", "index.html");
	const withheld = join(scratch, "withheld-original-entry");
	await rename(entry, withheld);
	return { entry, [Symbol.asyncDispose]: () => rename(withheld, entry) };
}

async function publishTargetlessPreview(
	page: Readonly<Pick<Page, "getByTitle" | "getByRole" | "locator" | "waitForResponse" | "goto">>,
	terminal: Readonly<Pick<ReturnType<typeof launchPi>, "send" | "reply">>,
) {
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const pick = page.getByRole("button", { name: "Point on page", exact: true, includeHidden: true });
	const note = "Keep the closed path comment readable.";
	await openPreview(page, terminal);
	await pick.click();
	await pairPreview(page, terminal);
	await addElementPin(page, preview, "Closed path", note);
	await closeReview(page);
	await publishLaterPreview(terminal, 2, "targetless");
	return { preview, pick, note };
}

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`reads Earlier in targetless Preview without historical payload and hides it in Exact source in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-pins-targetless-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		const { preview, pick, note } = await publishTargetlessPreview(page, terminal);
		{
			await using original = await withholdOriginalEntry(scratch.path);
			await expect(readFile(original.entry)).rejects.toHaveProperty("code", "ENOENT");
			await openPreview(page, terminal);
			await expect(preview.getByText("Route preview without targets", { exact: true })).toBeVisible();
			await expect(page.getByTitle("Limited source-derived preview", { exact: true })).toHaveAttribute(
				"sandbox",
				"allow-scripts",
			);
			await expect(pick).toHaveCount(0);
			await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
			await pairPreview(page, terminal);
			await page.locator("#comments > summary").click();
			const pane = page.locator("#earlier-pins");
			const earlier = pane.getByText("Earlier comments", { exact: true });
			const [historical] = await Promise.all([
				page.waitForResponse((reply) => isEarlierRead(reply.request())),
				earlier.click(),
			]);
			expect(historical.status()).toBe(200);
			const row = pane.getByRole("listitem");
			await expect(row.getByText("Original version 1", { exact: true })).toBeVisible();
			await expect(row.getByText(note, { exact: true })).toBeVisible();
			await expect(row.getByRole("button", { includeHidden: true })).toHaveText(["View original"]);
			await expect(page.locator("#pin-markers button")).toHaveCount(0);
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await expect(pane).toBeHidden();
			await expect(page.locator("#source-version")).toHaveText("Exact source — version 2");
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await expect(pane).toHaveJSProperty("open", false);
			await expect(row).toHaveCount(0);
			let alreadyFailed = false;
			await page.route("**/comments", async (route) => {
				if (!isEarlierRead(route.request())) {
					await route.fallback();
					return;
				}
				if (alreadyFailed) {
					await route.fulfill({ status: 200, json: earlierPinPage(note) });
					return;
				}
				alreadyFailed = true;
				await route.fulfill({ status: 503, json: { kind: "error", reason: "unverified" } });
			});
			try {
				await earlier.click();
				const pager = pane.getByRole("button", { name: "Newest earlier comments" });
				await expect(pane.getByRole("status")).toHaveText(
					"Could not read checked history. Start again with Newest earlier comments.",
				);
				await expect(pager).toBeEnabled();
				await pager.press("Enter");
				await expect(row.getByText(note, { exact: true })).toBeVisible();
				await expect(pager).toBeFocused();
			} finally {
				await page.unrouteAll({ behavior: "wait" });
			}
			await closeReview(page);
		}
		await terminal.quit();
	});

	test(`hides Earlier on a source-only version with earlier comments in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-pins-source-only-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		await publishTargetlessPreview(page, terminal);
		await publishLaterPreview(terminal, 3, "source-only");
		await openPreview(page, terminal);
		await expect(page.getByRole("button", { name: "Limited source-derived preview", exact: true })).toBeDisabled();
		await page.locator("#comments > summary").click();
		await pairPreview(page, terminal);
		await expect(page.getByText("No comments yet.")).toBeVisible();
		await expect(page.locator("#earlier-pins")).toHaveCount(0);
		await closeReview(page);
		await terminal.quit();
	});

	test(`reads Earlier only on explicit open and keeps real Add independent in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-independent-add-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let earlierRequests = 0;
		let holdExplicit = false;
		await page.route("**/comments", async (route) => {
			if (!isEarlierRead(route.request())) {
				await route.fallback();
				return;
			}
			earlierRequests++;
			if (!holdExplicit) {
				await route.fallback();
				return;
			}
			try {
				const response = await route.fetch();
				expect(response.status()).toBe(200);
				expect(await response.json()).toStrictEqual({ kind: "earlier", pins: [] });
				held.resolve();
				await release.promise;
				await route.fulfill({ response });
			} catch (error) {
				held.reject(error);
				throw error;
			}
		});
		try {
			const summary = page.locator("#comments > summary");
			const earlier = page.locator("#earlier-pins");
			const editor = page.getByRole("textbox", { name: "Comment on the page" });
			const add = page.getByRole("button", { name: "Keep private" });
			const pick = page.getByRole("button", { name: "Point on page", exact: true });
			const items = page.getByRole("list", { name: "Saved comments" }).getByRole("listitem");
			const status = page.locator("#comment-status");
			const expectAdd = async (text: string, code: 200 | 400) => {
				const completed = page.waitForResponse((response) => {
					const fields = new URLSearchParams(response.request().postData() ?? "");
					const action = code === 400 ? "save-draft" : "add";
					return isCommentAction(response.request(), action) && fields.get("comment") === text;
				});
				if (code === 400) {
					await editor.fill(text);
				}
				await add.focus();
				await page.keyboard.press("Enter");
				const response = await completed;
				expect(response.status()).toBe(code);
				if (code === 400) {
					expect(await response.json()).toStrictEqual({ kind: "error", reason: "invalid" });
					await expect(status).toHaveText("This comment was not accepted. Check the text and try again.");
					await expect(editor).toHaveValue(text);
				} else {
					expect(await response.json()).toMatchObject({ kind: "page", saved: true });
					await expect(status).toHaveText("Saved privately. Not sent to Pi.");
					await expect(page.locator("#comment-composer")).toBeHidden();
					await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
					await expect(editor).toHaveValue("");
				}
				await expect(editor).toBeEditable();
				await expect(editor).toBeFocused();
			};
			await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
			await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
			await summary.click();
			await expect(page.locator("#comments")).toHaveJSProperty("open", true);
			expect(earlierRequests, "opening Comments must not fetch history").toBe(0);
			await pairPreview(page, terminal);
			await expect(editor).toBeFocused();
			await expect(add).toBeEnabled();
			expect(earlierRequests, "pairing must not fetch history").toBe(0);
			await expect(earlier).toHaveJSProperty("open", false);
			await expectAdd("\t", 400);
			await expect(items).toHaveCount(0);
			await editor.fill("Before opening Earlier.");
			await expectAdd("Before opening Earlier.", 200);
			await expect(items).toHaveText(["Before opening Earlier.Ask Pi…"]);
			expect(earlierRequests, "selected controls must not fetch history").toBe(0);

			holdExplicit = true;
			await earlier.locator("summary").press("Enter");
			await held.promise;
			await expect(editor).toBeEditable();
			await expect(add).toBeEnabled();
			await pick.click();
			await expect(pick).toHaveAttribute("aria-pressed", "true");
			await pick.click();
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await expect(add).toBeEnabled();
			await expectAdd("\t", 400);
			await expect(items).toHaveText(["Before opening Earlier.Ask Pi…"]);
			const draft = "Keep this route step-free.";
			await editor.fill("");
			await page.keyboard.type(draft);
			await expect(editor).toHaveValue(draft);
			await expectAdd(draft, 200);
			await expect(items).toHaveText([`${draft}Ask Pi…`, "Before opening Earlier.Ask Pi…"]);
			release.resolve();
			await expect(earlier.getByRole("status")).toHaveText("No comments in checked history.");
			await expect(editor).toBeFocused();
			expect(earlierRequests).toBe(1);
			await closeReview(page);
		} finally {
			release.resolve();
			await page.unrouteAll({ behavior: "wait" });
		}
		await terminal.quit();
	});

	test(`keeps one Earlier transport across disclosure collapse and admits selected Add in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-continuation-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const earlier = page.locator("#earlier-pins > summary");
		const comments = page.locator("#comments > summary");
		const historyStatus = page.locator("#earlier-pins-status");
		const historyRows = page.locator("#earlier-pins li");
		const editor = page.getByRole("textbox", { name: "Comment on the page" });
		const add = page.getByRole("button", { name: "Keep private", exact: true });
		const openComments = async () => {
			const [refreshed] = await Promise.all([
				page.waitForResponse((response) => isCommentAction(response.request(), "read")),
				comments.press("Enter"),
			]);
			expect(refreshed.status(), "selected refresh on Comments open").toBe(200);
			await expect(add).toBeEnabled();
		};
		await expect(add).toBeEnabled();
		await openComments();

		const old = {
			note: "Retired history reply",
			held: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		const current = {
			note: "Current history reply",
			held: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		const views: { view: string | null; capability: string | null; hasCursor: boolean }[] = [];
		const failed: Request[] = [];
		const additions: (string | null)[] = [];
		page.on("requestfailed", (request) => {
			if (isEarlierRead(request)) {
				failed.push(request);
			}
		});
		await page.route("**/comments", async (route) => {
			const fields = new URLSearchParams(route.request().postData() ?? "");
			if (fields.get("action") === "add") {
				additions.push(fields.get("comment"));
			}
			if (!isEarlierRead(route.request())) {
				await route.fallback();
				return;
			}
			const exchange = [old, current][views.length];
			views.push({ view: fields.get("view"), capability: fields.get("capability"), hasCursor: fields.has("cursor") });
			if (!exchange) {
				await route.fallback();
				return;
			}
			exchange.held.resolve();
			await exchange.release.promise;
			await route.fulfill({ status: 200, json: earlierPinPage(exchange.note) });
		});
		try {
			await test.step("hold the original reply and reopen both disclosures", async () => {
				await earlier.press("Enter");
				await old.held.promise;
				await earlier.press("Enter");
				await expect(historyStatus).toHaveText("");
				await earlier.press("Enter");
				await expect(historyStatus).toHaveText("Reading earlier comments…");
				await comments.press("Enter");
				await expect(historyStatus).toHaveText("");
				await openComments();
				await expect(historyStatus).toHaveText("Reading earlier comments…");
			});
			await test.step("admit selected Add once without replacing or aborting the held transport", async () => {
				const draft = "Keep this selected comment.";
				await expect(editor).toBeEditable();
				await editor.fill(draft);
				const [saved] = await Promise.all([
					page.waitForResponse((response) => isCommentAction(response.request(), "add")),
					add.click(),
				]);
				expect(saved.status()).toBe(200);
				expect(await saved.json()).toMatchObject({ kind: "page", saved: true });
				await expect(page.locator("#comment-composer")).toBeHidden();
				await expect(comments).toBeFocused();
				await expect(page.locator("#submitted-annotations li")).toHaveText([`${draft}Ask Pi…`]);
				expect(additions).toStrictEqual([draft]);
				expect(views).toHaveLength(1);
				expect(failed).toStrictEqual([]);
			});
			await test.step("discard the retired reply and publish only the current reply", async () => {
				const finished = page.waitForEvent("requestfinished", isEarlierRead);
				old.release.resolve();
				await Promise.all([finished, current.held.promise]);
				await expect(historyRows).toHaveCount(0);
				const [retired, replacement] = views;
				expect(views).toHaveLength(2);
				expect(replacement).toStrictEqual({
					view: expect.stringMatching(/^[a-f0-9]{64}$/u),
					capability: retired?.capability,
					hasCursor: false,
				});
				expect(replacement?.view).not.toBe(retired?.view);
				current.release.resolve();
				await expect(historyRows).toHaveText([`Original version 1${current.note}`]);
				await expect(comments).toBeFocused();
				expect(failed).toStrictEqual([]);
			});
		} finally {
			old.release.resolve();
			current.release.resolve();
			await page.unrouteAll({ behavior: "wait" });
		}
		await closeReview(page);
		await terminal.quit();
	});

	test(`retires Earlier on a coalesced disclosure close and reopen in ${tuiMode} Pi`, smoke, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-coalesced-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const note = "Keep this historical pin visible.";
		const retiredNote = "Do not render this retired pin.";
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const add = page.getByRole("button", { name: "Keep private", exact: true });
		const pane = page.locator("#earlier-pins");
		await page.locator("#comments > summary").click();
		await expect(add).toBeEnabled();
		const expectedRows = [`Original version 1${note}`];
		const outcomes = await pMap(
			["earlier-pins", "comments"],
			async (disclosure) => {
				if (disclosure === "comments") {
					await page.getByRole("button", { name: "Exact source", exact: true }).click();
					await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
				}
				const list = pane.locator("ol");
				const rows = list.locator("li");
				const watched = await list.evaluateHandle((element) => {
					const rendered = Promise.withResolvers<(string | null)[]>();
					let didRender = false;
					const observer = new MutationObserver((records) => {
						const inserted = records.flatMap(({ addedNodes }) => Array.from(addedNodes, (row) => row.textContent));
						if (inserted.length > 0) {
							didRender = true;
							rendered.resolve(inserted);
							observer.disconnect();
						}
					});
					observer.observe(element, { childList: true });
					return {
						rendered: rendered.promise,
						hasRendered: () => didRender,
						stop: () => {
							observer.disconnect();
							rendered.resolve([]);
						},
					};
				});
				const original = { held: Promise.withResolvers<Request>(), release: Promise.withResolvers<void>() };
				const replacement = { held: Promise.withResolvers<Request>(), release: Promise.withResolvers<void>() };
				const requests: Request[] = [];
				let releasedOriginal = false;
				let prematureReplacement = false;
				await page.route("**/comments", async (route) => {
					const request = route.request();
					if (!isEarlierRead(request)) {
						await route.fallback();
						return;
					}
					const exchange = [original, replacement][requests.length];
					requests.push(request);
					prematureReplacement ||= requests.length > 1 && !releasedOriginal;
					if (exchange === undefined) {
						await route.abort();
						return;
					}
					exchange.held.resolve(request);
					await exchange.release.promise;
					await route.fulfill({
						status: 200,
						json: {
							kind: "earlier",
							pins: [
								{
									kind: "pin",
									annotationId: "annotation_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
									version: 1,
									comment: exchange === original ? retiredNote : note,
								},
							],
						},
					});
				});
				try {
					await expect(pane).toHaveJSProperty("open", false);
					await pane.locator("summary").click();
					const held = await original.held.promise;
					await expect(pane.getByRole("status")).toHaveText("Reading earlier comments…");
					const toggle = await page.locator(`#${disclosure}`).evaluate(async (element) => {
						if (!(element instanceof HTMLDetailsElement)) {
							throw new TypeError("Expected a native disclosure");
						}
						const notification = Promise.withResolvers<{ oldState: string; newState: string; trusted: boolean }>();
						element.addEventListener(
							"toggle",
							(event) => {
								notification.resolve({ oldState: event.oldState, newState: event.newState, trusted: event.isTrusted });
							},
							{ once: true },
						);
						const states = [element.open];
						element.open = false;
						states.push(element.open);
						element.open = true;
						states.push(element.open);
						return { states, notification: await notification.promise };
					});
					expect(toggle).toStrictEqual({
						states: [true, false, true],
						notification: { oldState: "open", newState: "open", trusted: true },
					});
					await expect(add).toBeEnabled();
					await expect(preview.getByText("Step-free access", { exact: true })).toBeVisible();
					expect(requests).toStrictEqual([held]);
					const finished = page.waitForEvent("requestfinished", (request) => request === held);
					const published = watched.evaluate(async ({ rendered }) => ({ rows: await rendered }));
					releasedOriginal = true;
					original.release.resolve();
					const first = await Promise.race([published, replacement.held.promise]);
					await finished;
					if ("rows" in first) {
						return { disclosure, publishedBeforeReplacement: first.rows, requests: requests.length };
					}
					await expect(rows).toHaveCount(0);
					const requested = new URLSearchParams(held.postData() ?? "");
					const refreshed = new URLSearchParams(first.postData() ?? "");
					expect(requested.get("capability")).toMatch(/^[a-f0-9]{64}$/u);
					expect(requested.get("view")).toMatch(/^[a-f0-9]{64}$/u);
					expect(requested.has("cursor")).toBe(false);
					expect(refreshed.get("view")).toMatch(/^[a-f0-9]{64}$/u);
					expect({
						capability: refreshed.get("capability"),
						cursor: refreshed.has("cursor"),
						newView: refreshed.get("view") !== requested.get("view"),
					}).toStrictEqual({
						capability: requested.get("capability"),
						cursor: false,
						newView: true,
					});
					expect(prematureReplacement).toBe(false);
					expect(
						await watched.evaluate(({ hasRendered }) => hasRendered()),
						"the retired reply must not insert rows",
					).toBe(false);
					replacement.release.resolve();
					await expect(published).resolves.toStrictEqual({ rows: expectedRows });
					await expect(rows).toHaveText(expectedRows);
					return { disclosure, publishedBeforeReplacement: [], requests: requests.length };
				} finally {
					original.release.resolve();
					replacement.release.resolve();
					await page.unrouteAll({ behavior: "wait" });
					await watched.evaluate(({ stop }) => {
						stop();
					});
					await watched.dispose();
				}
			},
			{ concurrency: 1 },
		);
		await closeReview(page);
		await terminal.quit();
		expect(outcomes).toStrictEqual([
			{ disclosure: "earlier-pins", publishedBeforeReplacement: [], requests: 2 },
			{ disclosure: "comments", publishedBeforeReplacement: [], requests: 2 },
		]);
	});

	test(`scopes Earlier to the open disclosure, Preview and current pairing in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-pairing-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const add = page.getByRole("button", { name: "Keep private", exact: true });
		const comments = page.locator("#comments > summary");
		const pane = page.locator("#earlier-pins");
		const earlier = pane.locator("summary");
		const sourceRead = Promise.withResolvers<void>();
		const releaseSource = Promise.withResolvers<void>();
		const closeRead = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		const capabilities: (string | null)[] = [];
		const cancelled: Request[] = [];
		page.on("requestfailed", (request) => {
			if (isEarlierRead(request)) {
				cancelled.push(request);
			}
		});
		const intercept = async (route: Route) => {
			const req = route.request();
			if (!isEarlierRead(req)) {
				await route.fallback();
				return;
			}
			const pending = [sourceRead, closeRead][capabilities.length];
			capabilities.push(new URLSearchParams(req.postData() ?? "").get("capability"));
			if (!pending) {
				await route.fallback();
				return;
			}
			pending.resolve();
			if (pending === sourceRead) {
				await releaseSource.promise;
				await route.fulfill({ status: 200, json: { kind: "earlier", pins: [] } });
				return;
			}
			// Keep Playwright's route held until after observing the browser's own cancellation.
			await releaseClose.promise;
			await route.abort();
		};
		await page.route("**/comments", intercept);
		try {
			await whole.click();
			await comments.press("Enter");
			await earlier.press("Enter");
			await expect(pane.getByRole("status")).toHaveText("Pair with Pi to read earlier comments.");
			expect(capabilities).toStrictEqual([]);
			await pairPreview(page, terminal);
			await sourceRead.promise;
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await expect(pane).toBeHidden();
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await expect(pane).toHaveJSProperty("open", false);
			await expect(add).toBeEnabled();
			await earlier.press("Enter");
			await expect(pane.getByRole("status")).toHaveText("Reading earlier comments…");
			expect(capabilities).toHaveLength(1);
			expect(cancelled).toStrictEqual([]);
			const sourceFinished = page.waitForEvent("requestfinished", isEarlierRead);
			releaseSource.resolve();
			await Promise.all([sourceFinished, closeRead.promise]);
			await closeReview(page);
			await expect
				.poll(() => cancelled.length, { message: "checked Close must abort the held Earlier request" })
				.toBe(1);
			releaseClose.resolve();
			await expect(pane).toHaveJSProperty("open", false);

			await whole.click();
			await comments.press("Enter");
			await pairPreview(page, terminal);
			await expect(add).toBeEnabled();
			expect(capabilities).toStrictEqual([capabilities[0], capabilities[0]]);
			await earlier.press("Enter");
			await expect(pane.getByRole("status")).toHaveText("No comments in checked history.");
			expect(capabilities).toHaveLength(3);
			expect(capabilities[2]).not.toBe(capabilities[0]);
			await closeReview(page);
		} finally {
			releaseSource.resolve();
			releaseClose.resolve();
			await test.step("drain the intercepted Earlier responses", () => page.unrouteAll({ behavior: "wait" }));
		}
		await terminal.quit();
	});

	test(`does not focus a late Earlier failure after a tab round trip in ${tuiMode} Pi`, async ({ context, page }) => {
		await page.setViewportSize({ width: 1360, height: 900 });
		await page.addInitScript(() => {
			let shellFocusIns = 0;
			document.addEventListener("focusin", () => {
				document.documentElement.dataset["shellFocusIns"] = String(++shellFocusIns);
			});
		});
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-failure-tab-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		await expect(page.getByRole("button", { name: "Point on page", exact: true })).toBeEnabled();
		await page.locator("#comments > summary").click();
		await expect(page.getByText("No comments yet.")).toBeVisible();
		await expect(page.getByRole("button", { name: "Keep private" })).toBeEnabled();
		const root = page.locator("html");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const admitted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const intercept = async (route: Route) => {
			if (isEarlierRead(route.request())) {
				admitted.resolve();
				await release.promise;
			}
			await route.fallback();
		};
		const cdp = await context.newCDPSession(page);
		const foreground = await context.newPage();
		await page.route("**/comments", intercept);
		try {
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
			await page.bringToFront();
			await page.locator("#earlier-pins > summary").click();
			await admitted.promise;
			// A shell button receives another focusin on tab return; the opaque frame keeps the shell owner unchanged.
			await frame.contentFrame().getByRole("heading", { name: "Harbour walking routes", exact: true }).click();
			await expect(frame).toBeFocused();
			const shellFocusIns = await root.getAttribute("data-shell-focus-ins");
			await roundTripWithSameActiveElement(page, foreground);
			expect(await root.getAttribute("data-shell-focus-ins")).toBe(shellFocusIns);
			const ended = terminal.reply("viewer-review-ended");
			terminal.send({ endViewerReview: true });
			expect(await ended).toBe(true);
			const unavailable = page.waitForResponse((response) => isEarlierRead(response.request()));
			release.resolve();
			const response = await unavailable;
			expect(response.status()).toBe(404);
			expect(await response.json()).toStrictEqual({ kind: "error", reason: "unavailable" });
			await expect(page.locator("#comment-status")).toHaveText(
				"This tab is no longer connected to Pi. Choose Whole artefact to pair again.",
			);
			await expect(page.getByRole("button", { name: "Keep private" })).toBeDisabled();
			const focus = await frame.evaluate((node) => ({
				keptFrame: document.activeElement === node,
				shellControl: document.activeElement?.id,
			}));
			expect(focus, "a late Earlier failure must not take focus").toStrictEqual({
				keptFrame: true,
				shellControl: "",
			});
		} finally {
			release.resolve();
			await page.unrouteAll({ behavior: "wait" });
			await foreground.close();
		}
		await terminal.quit();
	});

	for (const focused of ["marker", "Locate"] as const) {
		test(`returns focus from a removed ${focused} to Comments on Earlier authority loss in ${tuiMode} Pi`, async ({
			page,
		}) => {
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-failure-focus-"));
			await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			const admitted = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			try {
				await publishLaterPreview(terminal, 2);
				await openPreview(page, terminal);
				const preview = page.getByTitle("Limited source-derived preview", { exact: true });
				await page.getByRole("button", { name: "Point on page", exact: true }).click();
				await pairPreview(page, terminal);
				const selectedNote = "Keep this selected pin until review ends.";
				await addElementPin(page, preview.contentFrame(), "Harbour walking routes", selectedNote);
				const summary = page.locator("#comments > summary");
				await Promise.all([
					page.waitForResponse((response) => isCommentAction(response.request(), "read")),
					summary.click(),
				]);
				await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
				await expect(page.getByRole("button", { name: "Keep private" })).toBeEnabled();
				await page.route("**/comments", async (route) => {
					if (isEarlierRead(route.request())) {
						admitted.resolve();
						await release.promise;
					}
					await route.fallback();
				});
				await page.locator("#earlier-pins > summary").click();
				await admitted.promise;
				await expect(page.getByRole("button", { name: "Newest earlier comments" })).toBeDisabled();
				const row = page.locator("#submitted-annotations li");
				await expect(row).toContainText(selectedNote);
				const locate = row.getByRole("button", { name: "Locate Harbour walking routes" });
				const markers = page.locator("#pin-markers button");
				await locate.click();
				await expect(markers).toBeFocused();
				if (focused === "Locate") {
					await page.keyboard.press("Enter");
					await expect(locate).toBeFocused();
				}
				expect(await page.evaluate(() => document.hasFocus())).toBe(true);
				const ended = terminal.reply("viewer-review-ended");
				terminal.send({ endViewerReview: true });
				expect(await ended).toBe(true);
				const unavailable = page.waitForResponse((response) => isEarlierRead(response.request()));
				release.resolve();
				const response = await unavailable;
				expect(response.status()).toBe(404);
				expect(await response.json()).toStrictEqual({ kind: "error", reason: "unavailable" });
				await expect(page.locator("#comment-status")).toHaveText(
					"This tab is no longer connected to Pi. Choose Whole artefact to pair again.",
				);
				await expect(row).toHaveCount(0);
				await expect(markers).toHaveCount(0);
				const active = await summary.evaluate((node) =>
					document.activeElement === node ? "Comments" : document.activeElement?.tagName,
				);
				expect(active, "expiry must return focus from the removed pin control to Comments").toBe("Comments");
			} finally {
				release.resolve();
				try {
					await page.unrouteAll({ behavior: "wait" });
				} finally {
					await terminal.quit();
				}
			}
		});
	}

	test(`preserves row selection across panes and selected marker focus during Earlier in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await holdFrameGeometry(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-selected-row-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const preview = frame.contentFrame();
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Point on page", exact: true }).click();
		await pairPreview(page, terminal);
		const earlierNote = "Keep the earlier access pin.";
		await addElementPin(page, preview, "Step-free access", earlierNote);
		await closeReview(page);
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Point on page", exact: true }).click();
		await pairPreview(page, terminal);
		const selectedNote = "Keep this selected comment text.";
		await addElementPin(page, preview, "Harbour walking routes", selectedNote);
		await Promise.all([
			page.waitForResponse((response) => {
				const fields = new URLSearchParams(response.request().postData() ?? "");
				return fields.get("action") === "read";
			}),
			page.locator("#comments > summary").click(),
		]);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await expect(page.getByRole("button", { name: "Keep private" })).toBeEnabled();
		const pane = page.locator("#earlier-pins");
		await pane.locator("summary").click();
		await expect(pane.getByText(earlierNote, { exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		await expect(pane).toBeHidden();
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const intercept = async (route: Route) => {
			if (!isEarlierRead(route.request())) {
				await route.fallback();
				return;
			}
			arrived.resolve();
			await release.promise;
			await route.fulfill({ status: 200, json: earlierPinPage(earlierNote) });
		};
		await page.route("**/comments", intercept);
		try {
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await pane.locator("summary").click();
			await arrived.promise;
			const markers = page.locator("#pin-markers button");
			await expect(markers).toHaveCount(1);
			await expect(pane.getByText(earlierNote, { exact: true })).toHaveCount(0);
			const row = page.getByRole("list", { name: "Saved comments" }).getByRole("listitem");
			await expect(row).toContainText(selectedNote);
			const locate = row.getByRole("button", { name: "Locate Harbour walking routes" });
			await locate.click();
			await expect(markers).toBeFocused();
			await frame.scrollIntoViewIfNeeded();
			const marker = await markers.elementHandle();
			const selectedRow = await row.elementHandle();
			await row.getByText(selectedNote, { exact: true }).evaluate((message) => {
				document.getSelection()?.selectAllChildren(message);
			});
			try {
				expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selectedNote);
				await expect(markers).toBeFocused();
				release.resolve();
				await expect(pane.getByText(earlierNote, { exact: true })).toBeVisible();
				await expect(markers).toBeInViewport();
				await expect(markers).toHaveCount(1);
				await expect(markers).toBeFocused();
				expect(await markers.evaluate((item, previous) => item === previous, marker)).toBe(true);
				expect(await row.evaluate((item, previous) => item === previous, selectedRow)).toBe(true);
				expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selectedNote);
				const root = page.locator("html");
				await root.evaluate((node) => {
					node.dataset["frameMessage"] = "hold-current";
				});
				await frame.evaluate((node) => {
					node.style.width = `${node.clientWidth - 20}px`;
				});
				await expect(root).toHaveAttribute("data-message-pending", "");
				await expect(page.locator("#pin-markers")).toHaveCSS("opacity", "0");
				await expect(markers).toBeFocused();
				await markers.press("Enter");
				await expect(locate).toBeFocused();
				await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
				await expect(page.locator("#pin-markers")).toHaveCSS("opacity", "1");
				await expect(locate).toBeFocused();
			} finally {
				await Promise.all([selectedRow.dispose(), marker.dispose()]);
			}
		} finally {
			release.resolve();
			await page.unrouteAll({ behavior: "wait" });
		}
		const details = page.locator("#comments");
		const summary = page.locator("#comments > summary");
		await summary.click();
		await expect(details).not.toHaveAttribute("open", "");
		await preserveEarlierSelectionDuringSelectedRead(
			page,
			summary,
			page.getByRole("list", { name: "Saved comments" }).getByRole("listitem"),
			pane.getByText(earlierNote, { exact: true }),
			earlierNote,
		);
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps the same keyboard pager across controlled Earlier pages in ${tuiMode} Pi`, async ({ context, page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-paging-tab-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		interface EarlierReply {
			readonly kind: "earlier";
			readonly pins: readonly {
				readonly kind: "pin";
				readonly annotationId: string;
				readonly version: number;
				readonly comment: string;
			}[];
			readonly cursor?: string;
		}
		const newest: EarlierReply = { kind: "earlier", pins: [], cursor: "1".repeat(64) };
		const nextEmpty: EarlierReply = { kind: "earlier", pins: [], cursor: "2".repeat(64) };
		const restartedNewest: EarlierReply = { kind: "earlier", pins: [], cursor: "4".repeat(64) };
		const restartedNext: EarlierReply = { kind: "earlier", pins: [], cursor: "5".repeat(64) };
		const full: EarlierReply = {
			kind: "earlier",
			pins: Array.from({ length: 10 }, (_, index) => ({
				kind: "pin",
				annotationId: `annotation_aaaaaaaa-aaaa-4aaa-8aaa-${String(10 - index).padStart(12, "0")}`,
				version: 1,
				comment: `Earlier access pin ${10 - index}.`,
			})),
			cursor: "3".repeat(64),
		};
		const note = "Keep the original terminal pin.";
		const last: EarlierReply = {
			kind: "earlier",
			pins: [
				{ kind: "pin", annotationId: "annotation_aaaaaaaa-aaaa-4aaa-8aaa-000000000000", version: 1, comment: note },
			],
		};
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		await page.locator("#comments > summary").click();
		const pane = page.locator("#earlier-pins");
		const pager = pane.getByRole("button");
		const status = pane.getByRole("status");
		const editor = page.getByRole("textbox", { name: "Comment on the page" });
		const empty = "No comments in this part of checked history.";
		const exchangePage = async (
			activate: () => Promise<void>,
			json: EarlierReply | { readonly kind: "error"; readonly reason: "unavailable" },
			whileHeld?: () => Promise<void>,
		) => {
			const held = Promise.withResolvers<Request>();
			const deliver = Promise.withResolvers<void>();
			await page.route("**/comments", async (route) => {
				const request = route.request();
				if (!isEarlierRead(request)) {
					await route.fallback();
					return;
				}
				held.resolve(request);
				await deliver.promise;
				await route.fulfill({ status: json.kind === "earlier" ? 200 : 404, json });
			});
			try {
				const [, request] = await Promise.all([activate(), held.promise]);
				await expect(pager).toBeDisabled();
				await whileHeld?.();
				const postData = request.postData();
				const fields = new URLSearchParams(postData ?? "");
				return { postData, cursor: fields.get("cursor"), view: fields.get("view") };
			} finally {
				deliver.resolve();
				await page.unrouteAll({ behavior: "wait" });
			}
		};
		const initial = await exchangePage(() => pane.locator("summary").click(), newest);
		expect(initial.cursor).toBeNull();
		expect(initial.view).toMatch(/^[a-f0-9]{64}$/u);
		await expect(status).toHaveText(empty);
		await expect(pager).toHaveAccessibleName("More earlier comments");
		const originalPager = await pager.elementHandle();
		const cdp = await context.newCDPSession(page);
		const foreground = await context.newPage();
		try {
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
			await page.bringToFront();
			const pressPager = async () => {
				await expect(pager).toBeEnabled();
				await pager.press("Enter");
			};
			const expectSamePagerFocused = async () => {
				await expect(pager).toBeFocused();
				expect(await pager.evaluate((node, original) => node === original, originalPager)).toBe(true);
			};
			const second = await exchangePage(pressPager, nextEmpty, expectSamePagerFocused);
			expect(second).toMatchObject({ cursor: newest.cursor, view: initial.view });
			await expect(status).toHaveText(empty);
			await expect(pager).toBeEnabled();
			await expectSamePagerFocused();
			const third = await exchangePage(pressPager, full, expectSamePagerFocused);
			expect(third).toMatchObject({ cursor: nextEmpty.cursor, view: initial.view });
			const populated = full.pins.map(({ comment }) => `Original version 1${comment}`);
			await expect(pane.getByRole("listitem")).toHaveText(populated);
			await expect(pager).toHaveAccessibleName("More earlier comments");
			await expectSamePagerFocused();

			const refused = await test.step("refuse the continuation without admitting it upstream", async () => {
				await page.route("**/comments", async (route) => {
					if (!isEarlierRead(route.request())) {
						await route.fallback();
						return;
					}
					await route.fulfill({ status: 409, json: { kind: "error", reason: "conflict" } });
				});
				try {
					const [response] = await Promise.all([
						page.waitForResponse((reply) => isEarlierRead(reply.request())),
						pressPager(),
					]);
					expect(response.status()).toBe(409);
					await expect(status).toHaveText("An earlier read is still finishing. Try again with More earlier comments.");
					await expect(pane.getByRole("listitem")).toHaveText(populated);
					await expect(pager).toHaveAccessibleName("More earlier comments");
					await expectSamePagerFocused();
					return response.request().postData();
				} finally {
					await page.unrouteAll({ behavior: "wait" });
				}
			});
			const retried = await exchangePage(pressPager, last, async () => {
				await expectSamePagerFocused();
				await roundTripWithSameActiveElement(page, foreground);
			});
			expect(retried).toStrictEqual({ cursor: full.cursor, view: initial.view, postData: refused });
			await expect(pane.getByRole("listitem")).toHaveText([`Original version 1${note}`]);
			await expect(pane.getByRole("listitem").getByRole("button", { includeHidden: true })).toHaveCount(0);
			await expect(pager).toHaveAccessibleName("Newest earlier comments");
			await expectSamePagerFocused();

			const body = page.locator("body");
			const restarted = await exchangePage(pressPager, restartedNewest, async () => {
				await expectSamePagerFocused();
				await page.getByRole("heading", { name: "Private review", exact: true }).click();
				expect(await body.evaluate(focusOwner)).toBe("expected control");
			});
			expect(restarted.cursor).toBeNull();
			expect(restarted.view).toMatch(/^[a-f0-9]{64}$/u);
			expect(restarted.view).not.toBe(initial.view);
			await expect(status).toHaveText(empty);
			expect(await body.evaluate(focusOwner), "paging must not focus the pager again").toBe("expected control");

			const draft = "Keep this selected draft after Earlier paging.";
			await editor.fill(draft);
			const add = page.getByRole("button", { name: "Keep private", exact: true });
			await add.focus();
			const afterRestart = await exchangePage(
				() => clickPagerWithoutFocusing(pager),
				restartedNext,
				async () => {
					await expect(add).toBeFocused();
					await expect(add).toBeEnabled();
					await expect(editor).toBeEditable();
				},
			);
			expect(afterRestart).toMatchObject({ cursor: restartedNewest.cursor, view: restarted.view });
			await expect(pager).toBeEnabled();
			await expect(add).toBeFocused();
			await expect(editor).toHaveValue(draft);

			await editor.focus();
			const expired = await exchangePage(
				() => clickPagerWithoutFocusing(pager),
				{ kind: "error", reason: "unavailable" },
				async () => {
					await expect(editor).toBeFocused();
					const ended = terminal.reply("viewer-review-ended");
					terminal.send({ endViewerReview: true });
					expect(await ended).toBe(true);
				},
			);
			expect(expired).toMatchObject({ cursor: restartedNext.cursor, view: restarted.view });
			await expect(page.locator("#comment-status")).toHaveText(
				"This tab is no longer connected to Pi. Choose Whole artefact to pair again.",
			);
			await expect(pane).toHaveJSProperty("open", false);
			await expect(editor).toBeFocused();
			await expect(editor).toHaveValue(draft);
			await expect(add).toBeDisabled();
		} finally {
			await Promise.all([foreground.close(), originalPager.dispose()]);
		}
		await terminal.quit();
	});
}

test("collapsing earlier comments leaves the current comment and its marker usable", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-mixed-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await holdFrameGeometry(page);
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Point on page" }).click();
	await pairPreview(page, terminal);
	const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	await addElementPin(page, frame, "Ferry times", "Check the new sailings.");
	await page.locator("#comments > summary").click();
	const selected = page.getByRole("list", { name: "Saved comments" });
	const locate = selected.getByRole("button", { name: "Locate Ferry times" });
	await expect(locate).toBeEnabled();
	const disclosure = page.getByText("Earlier comments", { exact: true });
	const arriving = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await page.route("**/comments", async (route) => {
		if (!isEarlierRead(route.request())) {
			await route.continue();
			return;
		}
		const response = await route.fetch();
		arriving.resolve();
		await release.promise;
		await route.fulfill({ response });
	});
	const root = page.locator("html");
	let watch = "";
	try {
		await disclosure.press("Enter");
		await arriving.promise;
		await root.evaluate((node) => {
			node.dataset["frameMessage"] = "hold";
		});
		await locate.press("Enter");
		await expect(root).toHaveAttribute("data-message-pending", "");
		await expect(locate).toBeFocused();
		watch = (await root.getAttribute("data-message-watch")) ?? "";
		assert.notEqual(watch, "");
	} finally {
		release.resolve();
	}
	const previous = page.locator("#earlier-pins").getByRole("button", { name: "Locate Ferry times" });
	await expect(previous).toBeEnabled();
	await expect(root).not.toHaveAttribute("data-message-watch", watch);
	await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
	const group = page.getByRole("button", { name: /Show 2 overlapping pin comments near Ferry times/u });
	await expect(group).toBeFocused();
	await previous.press("Enter");
	await expect(group).toBeFocused();
	await group.press("Enter");
	await expect(locate).toBeFocused();
	await disclosure.press("Enter");
	await expect(page.locator("#pin-markers button")).toHaveCount(1);
	await expect(selected.getByRole("listitem")).not.toHaveAttribute("data-marker-group");
	await locate.press("Enter");
	await expect(page.getByRole("button", { name: /^Show comment on Ferry times/u })).toBeFocused();
	await closeReview(page);
	await terminal.quit();
});

test("keeps marker focus when earlier comments and an added comment arrive before the next measurement", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1360, height: 900 });
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-measurement-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await holdFrameGeometry(page);
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Point on page" }).click();
	await pairPreview(page, terminal);
	const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	await addElementPin(page, frame, "New route", "Check this route.");
	const summary = page.locator("#comments > summary");
	await summary.click();
	const locate = page.getByRole("button", { name: "Locate New route" });
	await expect(locate).toBeEnabled();
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	const note = "Review the map.";
	await page.getByRole("textbox", { name: "Comment on the page" }).fill(note);
	const earlier = Promise.withResolvers<void>();
	const added = Promise.withResolvers<void>();
	const showEarlier = Promise.withResolvers<void>();
	const showAdded = Promise.withResolvers<void>();
	await page.route("**/comments", async (route) => {
		const request = route.request();
		const history = isEarlierRead(request);
		if (!history && new URLSearchParams(request.postData() ?? "").get("action") !== "add") {
			await route.continue();
			return;
		}
		const response = await route.fetch();
		(history ? earlier : added).resolve();
		await (history ? showEarlier : showAdded).promise;
		await route.fulfill({ response });
	});
	const root = page.locator("html");
	const marker = page.getByRole("button", { name: /^Show comment on New route/u });
	try {
		await page.getByText("Earlier comments", { exact: true }).press("Enter");
		await earlier.promise;
		await page.getByRole("button", { name: "Keep private" }).click();
		await added.promise;
		await locate.press("Enter");
		await expect(marker).toBeFocused();
		await root.evaluate((node) => {
			node.dataset["frameMessage"] = "hold";
		});
		showEarlier.resolve();
		await expect(root).toHaveAttribute("data-message-pending", "");
		await expect(summary).toBeFocused();
	} finally {
		showEarlier.resolve();
		showAdded.resolve();
	}
	await expect(page.getByText(note, { exact: true })).toBeVisible();
	await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
	await expect(marker).toBeFocused();
	await closeReview(page);
	await terminal.quit();
});

test("moving an earlier pin out of a group clears the highlight for both comments", async ({ page }) => {
	await page.setViewportSize({ width: 1360, height: 900 });
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-move-group-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Point on page" }).click();
	await pairPreview(page, terminal);
	const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	await addElementPin(page, frame, "Ferry times", "Check the new sailings.");
	await page.locator("#comments > summary").click();
	await page.getByText("Earlier comments", { exact: true }).press("Enter");
	await page.getByRole("button", { name: /Show 2 overlapping pin comments near Ferry times/u }).press("Enter");
	const highlighted = page.locator("#comments [data-marker-group]");
	await expect(highlighted).toHaveCount(2);
	const row = page.locator("#earlier-pins li").filter({ hasText: "Add the operator’s name." });
	await row.getByRole("button", { name: "Move pin" }).click();
	const destination = frame.getByText("New route", { exact: true });
	await expect(destination).toHaveJSProperty("tabIndex", 0);
	await destination.click();
	await page.getByRole("button", { name: "Confirm placement" }).click();
	await expect(row.getByRole("button", { name: "Locate New route" })).toBeEnabled();
	await expect(highlighted).toHaveCount(0);
	await closeReview(page);
	await terminal.quit();
});

test("reopening earlier comments preserves the highlighted group of current comments", async ({ page }) => {
	await page.setViewportSize({ width: 1360, height: 900 });
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-group-"));
	await using terminal = launchPi("regular", scratch.path, "submitted-pins");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await publishLaterPreview(terminal, 2);
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Point on page" }).click();
	await pairPreview(page, terminal);
	const frame = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	await addElementPin(page, frame, "New route", "Check this route.");
	await addElementPin(page, frame, "New route", "Include a scale.");
	const summary = page.locator("#comments > summary");
	await summary.click();
	await page.getByText("Earlier comments", { exact: true }).press("Enter");
	const earlier = page.locator("#earlier-pins").getByRole("button", { name: "Locate Ferry times" });
	await expect(earlier).toBeEnabled();
	await summary.press("Enter");
	await expect(page.locator("#pin-markers button")).toHaveCount(2);
	await page.getByRole("button", { name: /^Show 2 overlapping pin comments near New route/u }).press("Enter");
	await expect(earlier).toBeEnabled();
	await expect(page.locator("#submitted-annotations [data-marker-group]")).toHaveText([
		/Include a scale/u,
		/Check this route/u,
	]);
	await closeReview(page);
	await terminal.quit();
});
