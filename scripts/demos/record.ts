import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import pMap from "p-map";

import { testEnvironment } from "../../tests/harness/test-profile.ts";
import { studio } from "./recording.ts";
import { firstReply, prompt, revisePrompt, startPi } from "./session.ts";

function configuredPath(key: string) {
	const value = process.env[key];
	return value === "" ? undefined : value;
}

await using resources = new AsyncDisposableStack();
const prefix = join(tmpdir(), "pi-artefacts-demo-");
const scratch = resources.use(await mkdtempDisposable(prefix));
const home = await realpath(scratch.path);
const cache =
	process.platform === "darwin"
		? join(homedir(), "Library", "Caches")
		: (configuredPath("XDG_CACHE_HOME") ?? join(homedir(), ".cache"));
const browsers = configuredPath("PLAYWRIGHT_BROWSERS_PATH") ?? join(cache, "ms-playwright");
const base = configuredPath("INIT_CWD") ?? process.cwd();
const env = testEnvironment(home, process.env);
for (const key of Object.keys(process.env)) {
	if (!Object.hasOwn(env, key)) {
		delete process.env[key];
	}
}
Object.assign(process.env, env, { TMPDIR: home, TEMP: home, TMP: home, JITI_FS_CACHE: "false" });
process.env["PLAYWRIGHT_BROWSERS_PATH"] = browsers === "0" ? browsers : resolve(base, browsers);
process.chdir(home);
// Playwright reads PWDEBUG at import time and can force the inspector to open on the desktop.
const { chromium, expect } = await import("@playwright/test");
const executablePath = process.env["ARTEFACTS_TEST_BROWSER_EXECUTABLE"];
const browser = await chromium.launch({
	...(executablePath === undefined ? { channel: "chromium" } : { executablePath }),
	env: process.env,
	args: ["--use-mock-keychain", "--password-store=basic"],
	chromiumSandbox: true,
});
resources.defer(() => browser.close());
const context = await browser.newContext({
	viewport: { width: 1280, height: 720 },
	serviceWorkers: "block",
	colorScheme: "dark",
	locale: "en-GB",
	timezoneId: "UTC",
});
const stage = await context.newPage();
await stage.setViewportSize({ width: 1280, height: 800 });
const record = await studio(stage, home);
const page = await context.newPage();
const html = await readFile(new URL("eclipse.html", import.meta.url), "utf8");
await page.setViewportSize({ width: 1100, height: 530 });
await page.setContent(html);
const image = await page.locator("#sky").screenshot();
await page.setViewportSize({ width: 1280, height: 720 });

{
	await using earlier = await startPi(home);
	await earlier.init();
	await earlier.publishPage(
		"A solar eclipse",
		"Why eclipses are rare",
		"<p>Most months, the Moon’s shadow passes above or below Earth because the Moon’s orbit is tilted.</p>",
	);
	await earlier.publishPage(
		"The phases of the Moon",
		"From new Moon to full Moon",
		"<p>As the Moon orbits Earth, we see different amounts of its sunlit half.</p>",
	);
}

const pi = resources.use(await startPi(home));
await pi.init();
const main = await record("create", page);
function nextFrame(expected: string) {
	let seen = false;
	void pi.screen.frame((text) => {
		seen = text.includes(expected);
		return seen;
	});
	return async () => {
		await expect.poll(() => seen, { message: `Waiting for Pi to display ${expected}` }).toBe(true);
	};
}

async function enter(text: string, expected = "") {
	const painted = nextFrame(expected);
	for (const character of text) {
		pi.screen.input(character);
	}
	await painted();
}
await pMap(
	prompt.match(/.{1,3}/gu) ?? [],
	async (part) => {
		await enter(part);
		await main.capture({ data: pi.drain(), caption: "Ask Pi for an interactive explanation." }, 2);
	},
	{ concurrency: 1 },
);
await main.capture({ data: pi.drain() }, 28);
pi.screen.input("\u0015");
const done = nextFrame(firstReply);
const first = await pi.publish(html, image);
await done();
async function openSelection(version: number, showPicker?: () => Promise<void>) {
	const choose = nextFrame(`→ 1. A solar eclipse · v${version}`);
	async function select() {
		await choose();
		await showPicker?.();
		pi.screen.input("\r");
	}
	const [url] = await Promise.all([pi.picker(), select()]);
	return url;
}
const url = await openSelection(1, () =>
	main.capture({ data: pi.drain(), caption: "Type /artefacts and choose the published version." }, 48),
);
await page.goto(url);
const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
await preview.getByRole("heading", { name: "A solar eclipse" }).waitFor();
await main.show("Open the preview in your browser. Scripts are off.");
await main.click(page.getByRole("button", { name: "Run", exact: true }), "Choose Run to try the interactive version.");
const interactive = page.frameLocator("#interactive-preview iframe").frameLocator("iframe");
const totality = interactive.getByRole("button", { name: "Totality" });
await totality.waitFor();
await main.show("Explore the eclipse from first contact to emergence.");
await main.click(totality, "Move the Moon across the Sun.");
assert.equal(await totality.getAttribute("aria-pressed"), "true");
declare const document: {
	readonly getAnimations: () => readonly {
		readonly pause: () => void;
		readonly finished: Promise<unknown>;
		currentTime: number;
	}[];
};
const sky = interactive.locator("#sky");
await pMap(
	Array.from({ length: 15 }, (_, index) => index * 50),
	async (time) => {
		await sky.evaluate((_, instant) => {
			for (const transition of document.getAnimations()) {
				transition.pause();
				transition.currentTime = instant;
			}
		}, time);
		await main.show("Move the Moon across the Sun.", 1);
	},
	{ concurrency: 1 },
);
await main.show("At totality, the Sun’s corona comes into view.", 55);
const button = (name: string) => page.getByRole("button", { name, exact: true });
await main.click(button("Close"), "Return to the diagram to ask a question.");
await main.finish();

const review = await record("review", page);
await review.click(button("Whole artefact"), "Choose where to add a comment.");
async function pair(camera = review, tab = page) {
	const pairing = tab.locator("#pairing-code");
	await pairing.filter({ hasText: /^[a-f0-9]{8}$/u }).waitFor();
	const code = await pairing.textContent();
	assert.ok(code !== null);
	assert.match(code, /^[a-f0-9]{8}$/u);
	const previewImage = tab.frameLocator("#rendition-viewport iframe").getByRole("img", {
		name:
			tab === page
				? "The Moon covers part of the Sun, leaving a bright crescent."
				: "A halo surrounds the Moon during totality.",
	});
	await expect(previewImage).toBeInViewport({ ratio: 1 });
	await camera.show("Press F8 in Pi to compare the code for this tab.", 42, tab);
	const comparison = nextFrame(`Press Enter only if your tab shows ${code}.`);
	pi.screen.input("\u001B[19~");
	await comparison();
	await camera.capture({ data: pi.drain(), caption: "Press Enter in Pi only if the codes match." }, 52);
	const paired = nextFrame("Browser paired.");
	pi.screen.input("\r");
	await paired();
	await camera.click(
		tab.getByRole("button", { name: "Continue in this tab", exact: true }),
		"Continue in the paired tab.",
	);
}
await pair();
const privateNote = "Try a lunar eclipse next.";
const question = "Why can’t I see the corona around this crescent?";
const answer =
	"The bright crescent hides the Sun’s faint outer atmosphere, the corona. At totality the Moon blocks the entire disc, so the corona becomes visible.";
await page.getByRole("textbox", { name: "Comment on the page" }).fill(privateNote);
await page.locator("#draft-status").filter({ hasText: "Draft saved privately." }).waitFor();
await review.show("Keep an idea for later.", 35);
await review.click(button("Keep private"), "Save a note without sending it to Pi.");
await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
await expect(page.locator("#comment-composer")).toBeHidden();
await review.click(button("Point on page"), "Choose a detail in the diagram.");
await page.getByRole("status", { name: "Element picker" }).filter({ hasText: "Keyboard:" }).waitFor();
const eclipse = preview.getByRole("img", { name: "The Moon covers part of the Sun, leaving a bright crescent." });
const crescent = { x: 0.57, y: 0.5 };
await review.click(eclipse, "Point to the bright crescent.", crescent);
await page.getByRole("textbox", { name: "Comment on this detail" }).fill(question);
await page.locator("#draft-status").filter({ hasText: "Draft saved privately." }).waitFor();
await review.show("Ask about the bright crescent.", 35);
await review.click(button("Ask Pi…"), "Check what Pi will see.");
const dialog = page.getByRole("dialog", { name: "Send to Pi?" });
await expect(dialog).toContainText(question);
await expect(dialog).not.toContainText(privateNote);
await expect(dialog.getByRole("button", { name: "Ask Pi", exact: true })).toBeEnabled();
await review.show("Check the conversation, the diagram and your question.", 48);
await pi.ask(
	async () => {
		await review.click(dialog.getByRole("button", { name: "Ask Pi", exact: true }), "Ask Pi for a reply.");
		await expect(page.locator("#comment-status")).toContainText("Pi started a reply");
	},
	question,
	privateNote,
	answer,
);
await review.show("Pi has your question. The other note stays private.", 42);
await review.click(page.getByText("Comments", { exact: true }), "Open Comments to read the reply.");
await pair();
await expect(page.getByRole("list", { name: "Saved comments" })).toContainText(privateNote);
const marker = page.getByRole("button", { name: /^Show comment on Image/u });
await expect(marker).toBeVisible();
const pin = await marker.boundingBox();
const picture = await eclipse.boundingBox();
assert.ok(pin && picture);
const horizontal = picture.x + picture.width * crescent.x;
const vertical = picture.y + picture.height * crescent.y;
assert.ok(horizontal >= pin.x && horizontal < pin.x + pin.width && vertical >= pin.y && vertical < pin.y + pin.height);
await review.click(button("Replies"), "Read the reply on the original comment.");
const thread = page.getByRole("dialog", { name: "Replies from Pi" });
await expect(thread.locator("blockquote")).toHaveText(question);
await expect(thread.getByRole("listitem")).toHaveText([answer]);
await review.show("The question and Pi’s reply stay together.", 80);
await review.click(
	thread.getByRole("button", { name: "Close", exact: true }),
	"Close the reply to return to the comments.",
);
await review.click(button("Disconnect comments"), "Close the private comments to return to Pi.");
await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
await review.finish();

const revisions = await record("revisions", page);
await revisions.click(button("Follow"), "Follow new publications from this conversation.");
const following = page.getByRole("dialog", { name: "Follow updates" }).frameLocator("iframe:not([inert])");
await following.getByRole("heading", { name: "A solar eclipse" }).waitFor();
await revisions.show("Version 1 stays visible while Pi works on the revision.", 48);
const explanation = "At totality, the Sun’s faint outer atmosphere becomes visible. This halo is the corona.";
const revision = html
	.replace("<script>", '<script src="../libraries/pi-data.js"></script><script>')
	.replace("The Moon covers part of the Sun, leaving a bright crescent.", "A halo surrounds the Moon during totality.")
	.replace(
		"In the outer shadow, you see the Sun as a crescent.</figcaption>",
		"During totality, the Moon covers the Sun’s disc.</figcaption>",
	)
	.replace("</p>", `</p><p>${explanation}</p>`)
	.replace("show(phases[0])", "show(phases[1])");
const illustration = await context.newPage();
await illustration.setViewportSize({ width: 1100, height: 530 });
await illustration.setContent(revision);
const halo = await illustration.locator("#sky").screenshot({ animations: "disabled" });
await illustration.close();
await enter(revisePrompt, revisePrompt);
await revisions.capture({ data: pi.drain(), caption: "Ask for the change in the same conversation." }, 64);
pi.screen.input("\u0015");
await pi.publish(revision, halo, first);
await following.getByText(explanation).waitFor();
await revisions.show("Version 2 appears with the new explanation and illustration.", 58);
const openedRevision = page.waitForEvent("popup");
await revisions.click(button("Open version 2"), "Open the revision in a new tab.");
const newer = await openedRevision;
await newer.frameLocator("#rendition-viewport iframe").getByText(explanation).waitFor();
await revisions.show("Read version 2 while the original stays open.", 48, newer);
await revisions.click(newer.getByText("Comments", { exact: true }), "Find the question behind this change.");
await pair(revisions, newer);
const earlier = newer.locator("#earlier-pins");
await revisions.click(earlier.getByText("Earlier comments", { exact: true }), "Open comments from version 1.");
const originalQuestion = earlier.getByRole("listitem").filter({ hasText: question });
await expect(originalQuestion).toContainText("Original version 1");
await expect(earlier).toContainText(privateNote);
await revisions.click(
	originalQuestion.getByRole("button", { name: "Replies", exact: true }),
	"Read the original answer beside the new diagram.",
);
const originalThread = newer.getByRole("dialog", { name: "Replies from Pi" });
await expect(originalThread).toContainText("Original version 1");
await expect(originalThread.locator("blockquote")).toHaveText(question);
await expect(originalThread.getByRole("listitem")).toHaveText([answer]);
await revisions.show("The original question and answer are still available from version 2.", 64, newer);
await originalThread.getByRole("button", { name: "Close", exact: true }).click();
await newer.getByRole("button", { name: "Disconnect comments" }).click();
await expect(newer.locator("#comment-status")).toHaveText("Private comments disconnected.");
await newer.close();
await revisions.click(button("Exit Follow and return to version 1"), "Exit Follow to return to the original.");
await preview.getByRole("heading", { name: "A solar eclipse" }).waitFor();
await revisions.click(button("Keep reading version 1"), "Dismiss the offer to open version 2 in this tab.");
await expect(button("Open version 2")).toBeHidden();
await revisions.show("Your original comments stay with version 1.");
await revisions.finish();

const gallery = await record("gallery", page);
const library = await openSelection(2, async () => {
	await gallery.capture({ data: pi.drain(), caption: "Open /artefacts to find the original eclipse diagram." }, 44);
	const selected = nextFrame("→ Library in browser · this workspace");
	pi.screen.input("\u001B[B");
	pi.screen.input("\u001B[B");
	pi.screen.input("\u001B[B");
	await selected();
	await gallery.capture({ data: pi.drain(), caption: "Browse the library across conversations." }, 38);
});
await page.goto(library);
const search = page.getByRole("searchbox", { name: "Search" });
const results = page.getByRole("region", { name: "Results" });
const phases = results.getByRole("listitem").filter({ hasText: "From first contact to emergence" });
await expect(results.getByRole("heading", { name: "The phases of the Moon" })).toBeInViewport();
await gallery.show("Search for “eclipse”.", 25);
await search.fill("eclipse");
await gallery.click(button("Search"), "Search for “eclipse”.");
async function checkResults() {
	await expect(search).toHaveValue("eclipse");
	await expect(search).toHaveAccessibleDescription(
		"Search titles, descriptions and text in the latest published version.",
	);
	await expect(page.getByRole("combobox", { name: "Created in" })).toHaveValue("workspace");
	await expect(results.getByRole("heading", { level: 3 })).toHaveText(["A solar eclipse", "A solar eclipse"]);
	await expect(results.getByText("Why eclipses are rare")).toBeInViewport();
	await expect(phases.getByText("From first contact to emergence")).toBeInViewport();
}
await checkResults();
await gallery.show("Two titles match. Look for “From first contact to emergence”.", 52);
await gallery.click(phases.getByRole("link", { name: "History for A solar eclipse" }), "Open its history.");
await expect(page.getByRole("region", { name: "Published versions" }).getByRole("heading", { level: 3 })).toHaveText([
	"Version 2: A solar eclipse",
	"Version 1: A solar eclipse",
]);
const firstVersion = button("Open version 1 of A solar eclipse");
await expect(firstVersion).toBeInViewport();
await gallery.show("Version 1 has the diagram from before the corona update.", 46);
const openedHistory = page.waitForEvent("popup");
await gallery.click(firstVersion, "Open version 1 in a new tab.");
const original = await openedHistory;
const diagram = original.frameLocator("#rendition-viewport iframe");
await expect(original.getByText("Version 1", { exact: true })).toBeInViewport();
await expect(original.getByText("Read-only", { exact: true })).toBeInViewport();
await expect(
	diagram.getByRole("img", { name: "The Moon covers part of the Sun, leaving a bright crescent." }),
).toBeInViewport({ ratio: 1 });
assert.equal(await diagram.getByText(explanation).count(), 0);
await gallery.show("Version 1 shows the crescent. This tab is read-only.", 57, original);
await original.close();
await gallery.click(page.getByRole("link", { name: "Back to results" }), "Close the tab and return to your results.");
await checkResults();
await gallery.show("The library kept your search in this workspace.", 40);
await page.goto(
	await openSelection(2, () =>
		gallery.capture({ data: pi.drain(), caption: "Open /artefacts again. Pi still has version 2 selected." }, 60),
	),
);
await gallery.finish();

await preview.getByText(explanation).waitFor();
const data = await record("data", page);
const access = button("Run with data");
const app = page.getByRole("dialog", { name: "Run with data" }).frameLocator("iframe").frameLocator("iframe");
async function allowRun() {
	const confirmation = nextFrame("Allow this page to read, change and delete its local documents?");
	await data.click(access, "Choose Run with data to let the page remember a setting.");
	await confirmation();
	const selected = nextFrame("→ Allow for this run");
	pi.screen.input("\u001B[B");
	await selected();
	await data.capture({ data: pi.drain(), caption: "Check the version and approve access in Pi for this run." }, 58);
	pi.screen.input("\r");
}
await allowRun();
const remember = app.getByRole("button", { name: "Remember phase" });
await remember.waitFor();
await data.click(app.getByRole("button", { name: "Emergence" }), "Choose your favourite phase.");
await app.locator("#sky").evaluate(async () => {
	await Promise.all(document.getAnimations().map(({ finished }) => finished));
});
await data.click(remember, "Save this choice on your computer.");
const bookmark = app.getByRole("button", { name: "Saved · Emergence" });
await bookmark.waitFor();
await data.show("Only the page has access. Pi needs separate permission.");
await data.click(button("Close"), "Closing the page ends its access.");
await allowRun();
await bookmark.waitFor();
await app.getByRole("button", { name: "Emergence", pressed: true }).waitFor();
await app.locator("#sky").evaluate(async () => {
	await Promise.all(document.getAnimations().map(({ finished }) => finished));
});
await data.show("The next approved run restores your saved phase.", 55);
await data.finish();
await button("Close").click();
const save = await record("export", page);
await save.click(page.getByText("Export", { exact: true }), "Open Export on the version you want to keep.");
const download = page.getByRole("link", { name: "Download static HTML (version 2)" });
await download.waitFor();
await page
	.getByText("Interactive HTML is unavailable. This page needs Pi for local documents.", { exact: true })
	.waitFor();
await save.show("Static HTML excludes scripts, comments and local data.", 46);
const downloading = page.waitForEvent("download");
await save.click(download, "Save the self-contained HTML file.");
const file = join(home, "eclipse.html");
const saved = await downloading;
await saved.saveAs(file);
const offline = await browser.newContext({
	offline: true,
	viewport: { width: 1280, height: 720 },
	colorScheme: "dark",
});
await page.close();
const copy = await offline.newPage();
await copy.goto(pathToFileURL(file).href);
await copy.getByText(explanation).waitFor();
const exported = await readFile(file, "utf8");
for (const text of [question, privateNote, answer]) {
	assert.ok(!exported.includes(text));
}
await save.show("Open the saved file offline, outside Pi.", 56, copy);
await save.finish();
