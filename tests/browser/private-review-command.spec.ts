import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import type { DisposableTempDir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { closeReview, launchReviewTerminal, pairPreview } from "./private-review-fixture.ts";

const launchPi = launchReviewTerminal.bind(undefined, new URL("private-review-command-terminal.ts", import.meta.url));

const initialText = "Private notes from the viewer";
const privateText = "\n<i>Private notes</i> 🦊\nA second line with & and quotes.";
const originalContext = "<em>Original context</em> & details";
const submittedComment = "<b>Submitted annotation</b> 🐿️\nSecond line.";

type Terminal = ReturnType<typeof launchPi>;
type ReviewPage = Readonly<
	Pick<
		Page,
		| "goto"
		| "getByRole"
		| "locator"
		| "waitForResponse"
		| "keyboard"
		| "url"
		| "route"
		| "waitForRequest"
		| "getByTitle"
		| "getByText"
	>
>;

async function run(page: ReviewPage, terminal: Readonly<Terminal>, invocation: string) {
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
	expect(admitted.headers()["content-security-policy"]).toContain("default-src 'none'");
	await expect(proceed).toBeHidden();
	return { wait: () => terminal.reply("closed") };
}

async function saveDraft(page: ReviewPage, terminal: Readonly<Terminal>, args: string): Promise<void> {
	const closed = await run(page, terminal, `/artefacts-review ${args}`);
	const editor = page.getByRole("textbox");
	await expect(editor).toHaveValue(initialText);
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
}

async function openSelected(page: ReviewPage, terminal: Readonly<Terminal>): Promise<void> {
	terminal.command("/artefacts open");
	expect(await terminal.reply("choose-artefact")).toBe(true);
	terminal.send("\r");
	const url = await terminal.reply("opened");
	assert.ok(typeof url === "string");
	expect(await terminal.reply("preview-ready")).toBe(true);
	await page.goto(url);
}

test("Run opens the exact publication from the Pi viewer and returns to review", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-run-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openSelected(page, terminal);
	await page.getByRole("button", { name: "Run", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Interactive preview" });
	await expect(
		dialog.frameLocator("iframe").frameLocator("iframe").getByText("Authored content", { exact: true }),
	).toBeVisible();
	await dialog.getByRole("button", { name: "Close" }).click();
	await expect(page.getByRole("button", { name: "Point on page", exact: true })).toBeEnabled();
	await terminal.quit();
});

test("Escape closes the Run dialog without cancelling the element picker", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-run-picker-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openSelected(page, terminal);
	const pick = page.getByRole("button", { name: "Point on page", exact: true });
	await pick.click();
	await pairPreview(page, terminal);
	const frame = page.getByTitle("Limited source-derived preview", { exact: true });
	await frame.evaluate((node) => {
		node.style.height = "280px";
		window.scrollTo(0, 0);
	});
	await pick.click();
	const target = frame.contentFrame().getByText(originalContext, { exact: true });
	await expect(target).toHaveJSProperty("tabIndex", 0);

	const runButton = page.getByRole("button", { name: "Run", exact: true });
	await expect(frame).toBeInViewport({ ratio: 1 });
	await expect(runButton).toBeInViewport({ ratio: 1 });
	await runButton.click();
	const dialog = page.getByRole("dialog", { name: "Interactive preview" });
	await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
	await page.keyboard.down("Escape");
	await expect(runButton).toBeFocused();
	await page.keyboard.down("Escape");
	await page.keyboard.up("Escape");
	await expect(pick).toHaveAttribute("aria-pressed", "true");
	await target.click();
	await expect(page.getByRole("textbox", { name: "Comment on this detail" })).toBeVisible();
	await closeReview(page);
	await terminal.quit();
});

async function addPins(page: ReviewPage, terminal: Readonly<Terminal>): Promise<void> {
	await openSelected(page, terminal);
	const pick = page.getByRole("button", { name: "Point on page", exact: true });
	await pick.click();
	await pairPreview(page, terminal);
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const publishPin = async (element: Locator, comment: string) => {
		await pick.click();
		await expect(element).toHaveJSProperty("tabIndex", 0);
		await element.click();
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		await page.getByRole("textbox", { name: "Comment on this detail" }).fill(comment);
		await page.getByRole("button", { name: "Keep private" }).click();
		await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();
	};
	await publishPin(preview.getByText(originalContext, { exact: true }), "Text pin");
	await publishPin(preview.getByRole("separator"), "Rule pin");
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await page.getByRole("textbox", { name: "Comment on the page" }).fill(initialText);
	await expect(page.locator("#draft-status")).toHaveText("Draft saved privately.");
	await closeReview(page);
}

async function addAnnotation(page: ReviewPage, terminal: Readonly<Terminal>, args: string): Promise<void> {
	const closed = await run(page, terminal, `/artefacts-review annotate ${args}`);
	await expect(page.getByRole("heading", { name: "Whole-document annotations" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Save private draft" })).toHaveCount(0);
	await expect(page.locator("body")).not.toContainText("Private notes");
	const annotation = page.getByRole("textbox", { name: "Whole-document comment" });
	await expect(annotation).toHaveJSProperty("spellcheck", false);
	await expect(annotation).toHaveAttribute("autocomplete", "off");
	await expect(annotation).toHaveAttribute("autocapitalize", "off");
	await expect(annotation).toHaveAttribute("autocorrect", "off");
	await expect(annotation).toHaveValue("");
	await annotation.fill(submittedComment);
	await annotation.focus();
	await page.keyboard.press("Tab");
	await expect(page.getByRole("button", { name: "Add annotation" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("heading", { name: "Annotation added" })).toBeVisible();
	await page.getByRole("button", { name: "Close", exact: true }).click();
	await expect(page.getByRole("heading", { name: "Annotation form closed" })).toBeVisible();
	await closed.wait();
}

async function switchBranchAndQuit(terminal: Readonly<Terminal>): Promise<void> {
	await checkPrivacy(terminal);
	const sibling = terminal.reply("sibling");
	terminal.send({ persistSibling: true });
	expect(await sibling).toBe(true);
	await terminal.quit();
}

async function checkPrivacy(terminal: Readonly<Terminal>): Promise<void> {
	const checked = terminal.reply("checked");
	terminal.send({ check: true });
	expect(await checked).toBe(true);
}

async function expectOriginalDraft(page: ReviewPage, terminal: Readonly<Terminal>, args: string): Promise<void> {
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

	const editor = page.getByRole("textbox");
	const closed = await run(page, terminal, `/artefacts-review ${args}`);
	await expect(editor).toHaveValue(privateText);
	terminal.send("\u001B");
	await closed.wait();
}

function afterRestart(
	tuiMode: "regular" | "fullscreen",
	title: string,
	verify: (page: ReviewPage, terminal: Readonly<Terminal>, args: string) => Promise<void>,
): void {
	test.describe(`Private review in ${tuiMode} Pi`, () => {
		const review: { scratch?: DisposableTempDir; args?: string } = {};

		test.beforeAll(
			"Edit a viewer draft in the command and add a separate annotation before switching branches",
			async ({ browser }) => {
				review.scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-terminal-"));
				await using page = await browser.newPage();
				await using terminal = launchPi(tuiMode, review.scratch.path, "initial");
				const args = await terminal.reply("ready");
				assert.ok(typeof args === "string");
				review.args = args;
				await addPins(page, terminal);
				await saveDraft(page, terminal, args);
				await addAnnotation(page, terminal, args);
				await switchBranchAndQuit(terminal);
			},
		);

		test.afterAll(async () => {
			await review.scratch?.remove();
		});

		test(title, async ({ page }) => {
			assert.ok(review.scratch !== undefined && review.args !== undefined);
			await using terminal = launchPi(tuiMode, review.scratch.path, "resume");
			expect(await terminal.reply("ready")).toBe(true);
			await verify(page, terminal, review.args);
			await checkPrivacy(terminal);
			await terminal.quit();
		});
	});
}

for (const tuiMode of ["regular", "fullscreen"] as const) {
	afterRestart(
		tuiMode,
		"lists escaped pin context separately from private drafts after restart",
		async (page, terminal, args) => {
			const closed = await run(page, terminal, `/artefacts-review annotate ${args}`);
			const submitted = page.getByRole("list", { name: "Submitted annotations" });
			const items = submitted.getByRole("listitem");
			await expect(items).toHaveCount(3);
			await expect(items.nth(0)).toContainText("Whole-artefact comment");
			await expect(items.nth(0)).toContainText(submittedComment);
			await expect(items.nth(1)).toContainText("Element pin");
			await expect(items.nth(1)).toContainText("Rule pin");
			await expect(items.nth(1)).toContainText("Open the exact version in Preview to locate this pin.");
			await expect(items.nth(2)).toContainText("Element pin");
			await expect(items.nth(2)).toContainText("Text pin");
			await expect(items.nth(2)).toContainText(originalContext);
			await expect(items.nth(2)).toContainText("example<id>");
			await expect(submitted.locator("b, em, id")).toHaveCount(0);
			await expect(page.locator("script, iframe")).toHaveCount(0);
			await expect(page.getByRole("button", { name: "Point on page" })).toHaveCount(0);
			await expect(page.getByRole("textbox", { name: "Whole-document comment" })).toBeEnabled();
			await expect(page.locator("body")).not.toContainText("Private notes");
			terminal.send("\u001B");
			await closed.wait();
			await expectOriginalDraft(page, terminal, args);
		},
	);

	afterRestart(
		tuiMode,
		"restores the private draft on its original branch and discards it",
		async (page, terminal, args) => {
			await expectOriginalDraft(page, terminal, args);
			const editor = page.getByRole("textbox");
			const close = page.getByRole("button", { name: "Close", exact: true });
			let closed = await run(page, terminal, `/artefacts-review discard ${args}`);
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
			await expect(page.getByRole("heading", { name: "Private draft form closed" })).toBeVisible();
			await closed.wait();

			closed = await run(page, terminal, `/artefacts-review ${args}`);
			await expect(editor).toHaveValue("");
			terminal.send("\u001B");
			await closed.wait();
		},
	);
}
