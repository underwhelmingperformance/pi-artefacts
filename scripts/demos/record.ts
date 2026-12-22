import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import pMap from "p-map";

import { testEnvironment } from "../../tests/harness/test-profile.ts";
import { studio } from "./recording.ts";
import { firstReply, prompt, startPi } from "./session.ts";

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

async function enter(text: string) {
	const painted = nextFrame("");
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
async function openSelection(showPicker?: () => Promise<void>) {
	const choose = nextFrame("Open a recent artefact on this branch");
	async function select() {
		await choose();
		await showPicker?.();
		pi.screen.input("\r");
	}
	const [url] = await Promise.all([pi.picker(), select()]);
	return url;
}
const url = await openSelection(() =>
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
await main.finish();

const button = (name: string) => page.getByRole("button", { name, exact: true });
await button("Close").click();
const review = await record("review", page);
await review.click(button("Whole artefact"), "Choose where to add a comment.");
const pairing = page.locator("#pairing-code");
await pairing.filter({ hasText: /^[a-f0-9]{8}$/u }).waitFor();
const code = await pairing.textContent();
assert.ok(code !== null);
assert.match(code, /^[a-f0-9]{8}$/u);
const previewImage = preview.getByRole("img", { name: "The Moon covers part of the Sun, leaving a bright crescent." });
await expect(previewImage).toBeInViewport({ ratio: 1 });
await review.show("Press F8 in Pi to compare the code for this tab.", 42);
const comparison = nextFrame(`Press Enter only if your tab shows ${code}.`);
pi.screen.input("\u001B[19~");
await comparison();
await review.capture({ data: pi.drain(), caption: "Press Enter in Pi only if the codes match." }, 52);
const paired = nextFrame("Browser paired.");
pi.screen.input("\r");
await paired();
await review.click(button("Continue review"), "Continue in the paired tab.");
await review.click(button("Pick element"), "Choose the sentence to discuss.");
await page.getByRole("status", { name: "Element picker" }).filter({ hasText: "Keyboard:" }).waitFor();
await review.click(preview.getByText("The Moon passes between", { exact: false }), "Pin a comment to this sentence.");
const editor = page.getByRole("textbox", { name: "Element comment" });
const note = "What is the corona? Explain it here.";
await editor.fill(note);
await page.locator("#draft-status").filter({ hasText: "Draft saved privately." }).waitFor();
await review.show("Your draft stays private.", 35);
await review.click(button("Add comment"), "Save the comment locally.");
await page.locator("#comment-status").filter({ hasText: "Comment added locally" }).waitFor();
await expect(page.locator("#comment-composer")).toBeHidden();
await review.click(page.getByText("Review and send", { exact: true }), "Review your private comments.");
const select = page.getByRole("checkbox", { name: "Select comment 1", exact: true });
await expect(select).not.toBeChecked();
await review.click(select, "Select just the comments you want to share.");
await review.click(button("Send selected"), "Review the selection before sending.");
const dialog = page.getByRole("dialog", { name: "Send comments to Pi?" });
await dialog.getByText(note, { exact: true }).waitFor();
await review.show("Check the original passage and your comment.");
await review.click(dialog.getByRole("button", { name: "Send", exact: true }), "Send the selected feedback to Pi.");
await page.locator("#comment-status").filter({ hasText: "Comments sent to Pi." }).waitFor();
await review.show("Pi will see the comment on your next turn.", 42);
await review.finish();
await page.goto(url);

const revisions = await record("revisions", page);
await revisions.click(button("Follow"), "Follow new publications from this conversation.");
const following = page.getByRole("dialog", { name: "Follow updates" }).frameLocator("iframe:visible");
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
await pi.publish(revision, halo, first);
await following.getByText(explanation).waitFor();
await revisions.show("Version 2 appears with the new explanation and illustration.", 58);
const openedRevision = page.waitForEvent("popup");
await revisions.click(button("Open version 2"), "Open the revision in a new tab.");
const newer = await openedRevision;
await newer.frameLocator("#rendition-viewport iframe").getByText(explanation).waitFor();
await revisions.show("Read version 2 while the original stays open.", 48, newer);
await newer.close();
await revisions.click(button("Exit Follow and return to version 1"), "Exit Follow to return to the original.");
await preview.getByRole("heading", { name: "A solar eclipse" }).waitFor();
await revisions.click(button("Keep reading version 1"), "Dismiss the offer to open version 2 in this tab.");
await expect(button("Open version 2")).toBeHidden();
await revisions.show("Your original comments stay with version 1.");
await revisions.finish();

const gallery = await record("gallery", page);
await page.goto(await pi.gallery());
const search = page.getByRole("searchbox", { name: "Search" });
await search.waitFor();
await gallery.show("Use /artefacts gallery to browse your publications.");
await search.fill("corona");
await gallery.click(button("Search"), "Search the text of the latest version.");
const found = page.getByRole("link", { name: "History for A solar eclipse", exact: true });
await page.getByText("This halo is the corona.", { exact: false }).waitFor();
await gallery.click(found, "Select the result to see its history.");
await page.getByRole("heading", { name: "Version 2: A solar eclipse" }).waitFor();
await gallery.show("Compare publication notes without changing the conversation.", 48);
const openedHistory = page.waitForEvent("popup");
await gallery.click(button("Open version 1 of A solar eclipse"), "Reopen the original explanation.");
const original = await openedHistory;
await original.frameLocator("#rendition-viewport iframe").getByRole("heading", { name: "A solar eclipse" }).waitFor();
assert.equal(await original.frameLocator("#rendition-viewport iframe").getByText(explanation).count(), 0);
await gallery.show("Browsing history leaves Pi’s selection unchanged.", 52, original);
await original.close();
await gallery.finish();

await page.goto(await openSelection());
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
assert.ok(!exported.includes(note));
await save.show("Open the saved file offline, outside Pi.", 56, copy);
await save.finish();
