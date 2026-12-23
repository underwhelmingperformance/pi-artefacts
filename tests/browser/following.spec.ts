import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { FrameLocator } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { CheckedPublishedSnapshot } from "../../src/server/inert-preview.ts";
import { startNodeInertPreview, startNodeReviewableInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";
import { closeReview, openPreview, pairPreview, publishLaterPreview } from "./private-review-fixture.ts";
import { launchPi } from "./private-review-form-fixture.ts";

const exitFollow = "Exit Follow and return to version 1";

function revision(version: number, content: string) {
	const snapshot = publishedPreviewFixture(`<h1>Edition ${version}</h1>${content}`);
	return { ...snapshot, version: { ...snapshot.version, ref: { ...snapshot.version.ref, version } } };
}

function section(before: number, passage: string) {
	return `<details><summary>Expand section</summary>${"<p>First section</p>".repeat(before)}<p>${passage}</p>${"<p>Last section</p>".repeat(120)}</details>`;
}

async function startFollowing(opening: CheckedPublishedSnapshot) {
	let selected: CheckedPublishedSnapshot | undefined = opening;
	const viewer = await startNodeInertPreview(opening.version.ref, {
		readPublished: () => Promise.resolve(opening),
		readFollowing: {
			selectedVersion: () => Promise.resolve(() => selected?.version.ref.version),
			read: (displayed, guard) => {
				const current = selected;
				guard(() => current === selected);
				if (!current) {
					return Promise.reject(new Error("Missing selection"));
				}
				return Promise.resolve(current.version.ref.version === displayed ? undefined : current);
			},
		},
	});
	return {
		...viewer,
		select: (snapshot?: CheckedPublishedSnapshot) => {
			selected = snapshot;
		},
	};
}

async function checkChart(frame: FrameLocator) {
	await expect(frame.getByRole("heading", { name: "Sales" })).toHaveCSS("color", "rgb(255, 0, 0)");
	await expect(frame.getByRole("img", { name: "Monthly sales" })).toBeVisible();
	await expect(frame.getByText("October £852")).toHaveCSS("fill", "rgb(0, 0, 128)");
	await expect(frame.locator("svg script, image, link")).toHaveCount(0);
}

test("review and Follow keep the static chart and report unsupported content", async ({ page }) => {
	const source = `<link rel="stylesheet" href="chart.css"><style>h1 { color: red }</style>
		<h1>Sales</h1><svg aria-label="Monthly sales" role="img" viewBox="0 0 300 50">
		<text x="4" y="25" class="total">October £852</text>
		<image href="https://example.invalid/logo.png"/><script>document.title = "changed"</script></svg>`;
	const snapshot = publishedPreviewFixture(source, [
		{ path: "chart.css", mediaType: "text/css", data: ".total { fill: navy }" },
	]);
	const viewer = await startNodeReviewableInertPreview(
		snapshot.version.ref,
		{
			readPublished: () => Promise.resolve(snapshot),
			readFollowing: {
				selectedVersion: () => Promise.resolve(() => 1),
				read: (displayed, guard) => {
					guard(() => true);
					return Promise.resolve(displayed === 1 ? undefined : snapshot);
				},
			},
		},
		{
			monotonicNow: () => 0,
			scheduleExpiry: () => () => {},
			newOperationId,
			run: () => Promise.reject(new Error("Unexpected private access")),
		},
	);
	try {
		await page.goto(viewer.url);
		const warning = "Some parts of an SVG drawing could not be included.";
		await checkChart(page.frameLocator("#rendition-viewport iframe"));
		const limits = page.getByText(/Scripts off.*omissions/iu);
		await limits.click();
		await expect(page.locator("header")).toContainText(warning);
		await limits.click();
		await page.getByRole("button", { name: "Follow", exact: true }).click();
		const dialog = page.getByRole("dialog");
		await checkChart(dialog.frameLocator("iframe:not([inert])"));
		await dialog.getByText("Preview omissions").click();
		await expect(dialog.getByText(warning, { exact: false })).toBeVisible();
		await dialog.getByRole("button", { name: exitFollow }).click();
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		await expect(page.getByRole("region", { name: "Published source" })).toHaveText(source);
	} finally {
		await viewer.close();
	}
});

test("offer the next selection without interrupting the current page", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-update-"));
	await using terminal = launchPi("regular", scratch.path, "earlier-pins");
	expect(typeof (await terminal.reply("ready"))).toBe("string");
	await openPreview(page, terminal);
	const follow = page.getByRole("button", { name: "Follow", exact: true });
	await follow.focus();
	await publishLaterPreview(terminal, 2);
	const choice = page.getByRole("button", { name: "Open version 2" });
	await expect(choice).toBeVisible();
	await expect(follow).toBeFocused();
	await page.getByRole("button", { name: "Keep reading version 1" }).click();
	await expect(choice).toBeHidden();
	await page.waitForResponse("**/follow/selection");
	await expect(choice).toBeHidden();
	await page.setViewportSize({ width: 320, height: 568 });
	await follow.click();
	const dialog = page.getByRole("dialog", { name: "Follow updates" });
	await expect(dialog.getByRole("button", { name: "Open version 2" })).toBeVisible();
	await expect(dialog.getByRole("button", { name: exitFollow })).toBeInViewport({ ratio: 1 });
	await Promise.all([page.waitForResponse("**/follow/selection"), page.keyboard.press("Escape")]);
	await expect(follow).toBeFocused();
	await expect(choice).toBeHidden();
	await publishLaterPreview(terminal, 3);
	const opened = page.waitForEvent("popup");
	await page.getByRole("button", { name: "Open version 3" }).click();
	const latest = await opened;
	await expect(latest.getByText("Version 3", { exact: true })).toBeVisible();
	await expect(page.getByText("Version 1", { exact: true })).toBeVisible();
	await latest.close();
	await terminal.quit();
});

test("a key held across an update cannot dismiss the replacement offer", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-choice-"));
	await using terminal = launchPi("regular", scratch.path, "earlier-pins");
	expect(typeof (await terminal.reply("ready"))).toBe("string");
	let selection = { status: 200, body: "2" };
	await page.route("**/follow/selection", (route) => route.fulfill(selection));
	await openPreview(page, terminal);
	const keep = page.getByRole("button", { name: "Keep reading version 1" });
	await keep.focus();
	await page.keyboard.down("Space");
	selection = { status: 200, body: "3" };
	const next = page.getByRole("button", { name: "Open version 3" });
	await expect(next).toBeVisible();
	await page.keyboard.up("Space");
	await expect(keep).toBeFocused();
	const release = Promise.withResolvers<void>();
	await page.route("**/follow/open/3", async (route) => {
		await release.promise;
		await route.fulfill({ status: 409 });
	});
	await next.click();
	await keep.focus();
	selection = { status: 404, body: "" };
	try {
		await expect(next).toBeHidden();
		await expect(page.getByRole("button", { name: "Follow", exact: true })).toBeFocused();
	} finally {
		release.resolve();
	}
	await expect(page.getByText(/Could not open version 3/u)).toBeVisible();
	await terminal.quit();
});

test("open the followed version with its own export and comments without replacing the original", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-follow-open-"));
	await using terminal = launchPi("regular", scratch.path, "earlier-pins");
	expect(typeof (await terminal.reply("ready"))).toBe("string");
	await openPreview(page, terminal);
	await page.getByRole("button", { name: "Follow", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Follow updates" });
	await expect(dialog.getByRole("status")).toContainText("Following version 1");
	await expect(dialog.getByRole("button", { name: "Open version 1", exact: true })).toBeVisible();
	await dialog.getByRole("button", { name: "Open version 1", exact: true }).focus();
	await publishLaterPreview(terminal, 2);
	await expect(dialog.getByRole("status")).toContainText("Following version 2");
	const open = dialog.getByRole("button", { name: "Open version 2", exact: true });
	await expect(open).toBeVisible();
	await expect(open).toBeFocused();
	await page.route("**/follow/open/2", (route) => route.abort(), { times: 1 });
	await open.click();
	const failed = dialog.getByText(/Could not reach Pi/u);
	await expect(failed).toBeVisible();
	const opened = page.waitForEvent("popup");
	await open.click();
	const latest = await opened;
	await expect(latest.getByText("Version 2", { exact: true })).toBeVisible();
	expect(await latest.evaluate(() => window.opener === null)).toBe(true);
	await expect(failed).toBeHidden();
	await latest.getByText("Export", { exact: true }).click();
	await expect(latest.getByRole("link", { name: "Download static HTML (version 2)" })).toBeVisible();
	await latest.getByText("Export", { exact: true }).click();
	await latest.getByRole("button", { name: "Point on page", exact: true }).click();
	await pairPreview(latest, terminal);
	await closeReview(latest);
	await latest.close();
	await dialog.getByRole("button", { name: exitFollow }).click();
	await expect(page.getByText("Version 1", { exact: true })).toBeVisible();
	const again = page.getByRole("button", { name: "Open version 2" });
	await expect(again).toBeVisible();
	const requested = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await page.route("**/follow/open/2", async (route) => {
		requested.resolve();
		await release.promise;
		await route.continue();
	});
	await again.click();
	try {
		await requested.promise;
		const keep = page.getByRole("button", { name: "Keep reading version 1" });
		await keep.focus();
		await publishLaterPreview(terminal, 3);
		await expect(page.getByRole("button", { name: "Open version 3" })).toBeVisible();
		await expect(keep).toBeFocused();
	} finally {
		release.resolve();
	}
	await expect(page.getByText(/Could not open version 2/u)).toBeVisible();
	await expect(page.getByText("Version 1", { exact: true })).toBeVisible();
	await terminal.quit();
});

test("Follow preserves a reformatted passage and the last working preview", async ({ page }) => {
	const opening = revision(1, section(80, "Read from this passage"));
	const viewer = await startFollowing(opening);
	try {
		await page.route("**/rendition?following=2", (route) => {
			viewer.select();
			return route.continue();
		});
		await page.goto(viewer.url);
		const follow = page.getByRole("button", { name: "Follow", exact: true });
		await follow.click();
		const dialog = page.getByRole("dialog");
		const preview = dialog.frameLocator("iframe:not([inert])");
		await expect(preview.getByRole("heading")).toHaveText("Edition 1");
		await preview.getByText("Expand section").click();
		const passage = preview.getByText("Read from this passage");
		const top = await passage.evaluate((node) => {
			node.scrollIntoView();
			return node.getBoundingClientRect().top;
		});
		const requested = page.waitForRequest("**/rendition?following=2");
		viewer.select(revision(2, section(140, "Read from this passage")));
		await requested;
		await expect(dialog.getByRole("status")).toContainText("Could not update");
		await expect(preview.getByRole("heading")).toHaveText("Edition 1");
		await expect(passage).toBeInViewport();
		viewer.select(revision(3, section(145, "Read from <strong>this</strong> passage")));
		await expect(preview.getByRole("heading")).toHaveText("Edition 3");
		await expect(passage).toBeVisible();
		expect(await passage.evaluate((node) => node.getBoundingClientRect().top)).toBeCloseTo(top, 0);
		viewer.select();
		await expect(dialog.getByRole("status")).toContainText("Could not update");
		await expect(preview.getByRole("heading")).toHaveText("Edition 3");
		viewer.select(opening);
		await expect(preview.getByRole("heading")).toHaveText("Edition 1");
		await expect(passage).toBeInViewport();
		await dialog.getByRole("button", { name: exitFollow }).click();
		await expect(follow).toBeFocused();
		await expect(page.locator("#source")).toContainText("Edition 1");
	} finally {
		await viewer.close();
	}
});

for (const [kind, before, after] of [
	["paragraph", "<p>\n  Read from here\n</p>", "<p>Read from here</p>"],
	["inline markup", "<p>Read from here</p>", "<p>\n   Read \n <em> from </em>   here\n</p>"],
	["preformatted code", "<pre>Read  from here</pre>", "<pre>Read  from here</pre>"],
] as const) {
	test(`Follow keeps the same passage after a change in indentation (${kind})`, async ({ page }) => {
		const repeated = "<p>Repeated paragraph</p>".repeat(70);
		const content = (passage: string) => `${repeated}${passage}${repeated}<pre>Read   from here</pre>`;
		const viewer = await startFollowing(revision(1, content(before)));
		try {
			await page.goto(viewer.url);
			await page.getByRole("button", { name: "Follow", exact: true }).click();
			const preview = page.getByRole("dialog").frameLocator("iframe:not([inert])");
			const passage = preview.getByText("Read from here", { exact: true }).first();
			const top = await passage.evaluate((node) => {
				node.scrollIntoView();
				return node.getBoundingClientRect().top;
			});
			viewer.select(revision(2, repeated + content(after)));
			await expect(preview.getByRole("heading")).toHaveText("Edition 2");
			expect(await passage.evaluate((node) => node.getBoundingClientRect().top)).toBeCloseTo(top, 0);
		} finally {
			await viewer.close();
		}
	});
}

test("Escape closes Follow from a disclosure inside the preview", async ({ page }) => {
	const viewer = await startFollowing(revision(1, section(0, "Details")));
	try {
		await page.goto(viewer.url);
		const follow = page.getByRole("button", { name: "Follow", exact: true });
		await follow.click();
		const dialog = page.getByRole("dialog", { name: "Follow updates" });
		const disclosure = dialog.frameLocator("iframe:not([inert])").getByText("Expand section");
		const enterPreview = async () => {
			await expect(dialog.getByRole("status")).toContainText("Following version 1");
			await expect(dialog.getByRole("button", { name: exitFollow })).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(disclosure).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(dialog.frameLocator("iframe:not([inert])").getByText("Details", { exact: true })).toBeVisible();
		};
		await enterPreview();
		const replay = await page.evaluateHandle(() => {
			const pending = Promise.withResolvers<MessageEvent<unknown>>();
			addEventListener("message", pending.resolve, { capture: true, once: true });
			return async () => {
				const { data, source, origin } = await pending.promise;
				dispatchEvent(new MessageEvent("message", { data, source, origin }));
			};
		});
		await page.keyboard.press("Escape");
		await expect(dialog).toHaveCount(0);
		await expect(follow).toBeFocused();

		await follow.click();
		await enterPreview();
		await replay.evaluate((send) => send());
		await expect(disclosure).toBeFocused();
		await replay.dispose();
	} finally {
		await viewer.close();
	}
});

test("Escape closes Follow without cancelling the element picker", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-follow-picker-"));
	await using terminal = launchPi("regular", scratch.path, "initial");
	expect(typeof (await terminal.reply("ready"))).toBe("string");
	await openPreview(page, terminal);
	const pick = page.getByRole("button", { name: "Point on page", exact: true });
	await pick.click();
	await pairPreview(page, terminal);
	await pick.click();
	await expect(pick).toHaveAttribute("aria-pressed", "true");
	const follow = page.getByRole("button", { name: "Follow", exact: true });
	await follow.click();
	await page.getByRole("button", { name: exitFollow }).press("Escape");
	await expect(follow).toBeFocused();
	await expect(pick).toHaveAttribute("aria-pressed", "true");
	await pick.click();
	await closeReview(page);
	await terminal.quit();
});

test("Follow waits for layout before restoring a scrollable passage", async ({ page }) => {
	const paragraphs = Array.from({ length: 60 }, (_, index) => `<p>Paragraph ${index}</p>`).join("");
	const content = `<style>main { height: 100vh; overflow: auto } p { height: 40px; margin: 0 }</style><main>${paragraphs}</main>`;
	const viewer = await startFollowing(revision(1, content));
	try {
		await page.addInitScript(() => {
			if (!Object.is(parent, globalThis)) {
				addEventListener("message", (event) => {
					if (event.source === parent && innerHeight === 0) {
						document.documentElement.dataset["beforeLayout"] = "";
					}
				});
				return;
			}
			const observer = new MutationObserver(() => {
				const next = document.querySelector('iframe[title="Preview of version 2"]');
				if (next instanceof HTMLIFrameElement) {
					next.style.display = "none";
					observer.disconnect();
				}
			});
			observer.observe(document, { subtree: true, childList: true });
		});
		await page.goto(viewer.url);
		const dialog = page.getByRole("dialog");
		const incoming = dialog.getByTitle("Preview of version 2");
		await page.getByRole("button", { name: "Follow", exact: true }).click();
		const main = dialog.frameLocator("iframe:not([inert])").locator("main");
		await main.evaluate((node) => {
			node.scrollTop = 600;
		});
		viewer.select(revision(2, content));
		await expect(incoming.contentFrame().locator("html")).toHaveAttribute("data-before-layout", "");
		await incoming.evaluate((node) => {
			node.style.display = "";
		});
		await expect(dialog.getByRole("status")).toContainText("Following version 2");
		expect(await main.evaluate((node) => node.scrollTop)).toBe(600);
	} finally {
		await viewer.close();
	}
});

test("Follow keeps a passage in a scrollable main when text is inserted above it", async ({ page }) => {
	const paragraphs = Array.from({ length: 60 }, (_, index) => `<p>Paragraph ${index}</p>`).join("");
	const content = (prefix: string) =>
		`<style>main { height: 100vh; overflow: auto } p { height: 40px; margin: 0 }</style><main>${prefix}${paragraphs}</main>`;
	const viewer = await startFollowing(revision(1, content("")));
	try {
		await page.goto(viewer.url);
		await page.getByRole("button", { name: "Follow", exact: true }).click();
		const preview = page.getByRole("dialog").frameLocator("iframe:not([inert])");
		await expect(preview.getByRole("heading")).toHaveText("Edition 1");
		const main = preview.locator("main");
		await main.evaluate((node) => {
			node.scrollTop = 600;
		});
		const offset = () => main.evaluate((node) => [window.scrollY, node.scrollTop]);
		expect(await offset()).toStrictEqual([0, 600]);
		viewer.select(revision(2, content("")));
		await expect(preview.getByRole("heading")).toHaveText("Edition 2");
		expect(await offset()).toStrictEqual([0, 600]);
		viewer.select(revision(3, `<details><summary>Expand</summary>${content("<p>Inserted paragraph</p>")}</details>`));
		await expect(preview.getByRole("heading")).toHaveText("Edition 3");
		expect(await offset()).toStrictEqual([0, 640]);
		await expect(preview.getByText("Paragraph 15", { exact: true })).toBeInViewport();
		const extra = `<main style="height:80px">${"<p>Other</p>".repeat(10)}</main>`;
		viewer.select(revision(4, extra + content("<p>New introduction</p><p>Extra paragraph</p>")));
		await expect(preview.getByRole("heading")).toHaveText("Edition 4");
		expect(await main.evaluateAll((nodes) => nodes.map((node) => node.scrollTop))).toStrictEqual([0, 680]);
	} finally {
		await viewer.close();
	}
});

test("Follow keeps a visible entry in a reverse list", async ({ page }) => {
	const entries = Array.from({ length: 100 }, (_, index) => `<p>Entry ${index}</p>`).join("");
	const content = (prefix: string) =>
		`<style>main{height:200px;display:flex;flex-direction:column-reverse;overflow:auto}p{flex:0 0 40px;margin:0}</style><main>${prefix}${entries}</main>`;
	const viewer = await startFollowing(revision(1, content("")));
	try {
		await page.goto(viewer.url);
		await page.getByRole("button", { name: "Follow", exact: true }).click();
		const preview = page.getByRole("dialog").frameLocator("iframe:not([inert])");
		await expect(preview.getByRole("heading")).toHaveText("Edition 1");
		const main = preview.locator("main");
		await main.evaluate((node) => {
			node.scrollTop = -800;
		});
		const entry = preview.getByText("Entry 22", { exact: true });
		await expect(entry).toBeInViewport();
		const top = await entry.evaluate((node) => node.getBoundingClientRect().top);
		viewer.select(revision(2, content("<p>New entry</p>")));
		await expect(preview.getByRole("heading")).toHaveText("Edition 2");
		expect(await entry.evaluate((node) => node.getBoundingClientRect().top)).toBe(top);
	} finally {
		await viewer.close();
	}
});

test("Follow keeps the passage when scrolling moves between the page and main", async ({ page }) => {
	const paragraphs = Array.from({ length: 60 }, (_, index) => `<p>Paragraph ${index}</p>`).join("");
	const content = (rule: string) =>
		`<style>h1, p { height: 40px; margin: 0 } ${rule}</style><main>${paragraphs}</main>`;
	const viewer = await startFollowing(revision(1, content("")));
	try {
		await page.goto(viewer.url);
		await page.getByRole("button", { name: "Follow", exact: true }).click();
		const preview = page.getByRole("dialog").frameLocator("iframe:not([inert])");
		const passage = preview.getByText("Paragraph 20", { exact: true });
		await passage.evaluate((node) => {
			node.scrollIntoView();
		});
		const offsets = () => preview.locator("main").evaluate((node) => [window.scrollY, node.scrollTop]);
		expect(await offsets()).toStrictEqual([840, 0]);
		const panel = content("main { height: calc(100vh - 40px); overflow: auto }");
		viewer.select(revision(2, panel));
		await expect(preview.getByRole("heading")).toHaveText("Edition 2");
		expect(await offsets()).toStrictEqual([0, 800]);
		await expect(passage).toBeInViewport();
		const shift = await preview.locator("main").evaluate((node) => node.clientHeight - 1);
		viewer.select(revision(3, `<div style="height:${shift}px">Introduction</div>${panel}`));
		await expect(preview.getByRole("heading")).toHaveText("Edition 3");
		expect(await offsets()).toStrictEqual([shift, 800]);
		await expect(passage).toBeInViewport();
		viewer.select(revision(4, content("")));
		await expect(preview.getByRole("heading")).toHaveText("Edition 4");
		expect(await offsets()).toStrictEqual([800, 0]);
		await expect(passage).toBeInViewport();
	} finally {
		await viewer.close();
	}
});

for (const [panel, scroller, initial, change] of [
	["inner", "main", "", "section{height:300px;overflow:auto}"],
	["outer", "section", "section{height:200px;overflow:auto}", "div{height:300px}"],
] as const) {
	test(`Follow reveals a passage when the ${panel} panel starts scrolling`, async ({ page }) => {
		const entries = Array.from({ length: 100 }, (_, index) => `<p>Line ${index}</p>`).join("");
		const content = (rule: string) =>
			`<style>p{margin:0;height:40px}main{height:200px;overflow:auto}${initial}${rule}</style><main><div></div><section>${entries}</section></main>`;
		const viewer = await startFollowing(revision(1, content("")));
		try {
			await page.goto(viewer.url);
			await page.getByRole("button", { name: "Follow", exact: true }).click();
			const preview = page.getByRole("dialog").frameLocator("iframe:not([inert])");
			await expect(preview.getByRole("heading")).toHaveText("Edition 1");
			await preview.locator(scroller).evaluate((node) => {
				node.scrollTop = 800;
			});
			const entry = preview.getByText("Line 20", { exact: true });
			await expect(entry).toBeInViewport();
			const top = await entry.evaluate((node) => node.getBoundingClientRect().top);
			viewer.select(revision(2, content(change)));
			await expect(preview.getByRole("heading")).toHaveText("Edition 2");
			await expect(entry).toBeInViewport();
			expect(await entry.evaluate((node) => node.getBoundingClientRect().top)).toBe(top);
		} finally {
			await viewer.close();
		}
	});
}

test("Follow keeps the visible line when a partially visible panel gets shorter", async ({ page }) => {
	const entries = Array.from({ length: 60 }, (_, index) => `<p>Line ${index}</p>`).join("");
	const content = (height: number) =>
		`<style>h1,p{height:40px;margin:0}main{height:${height}px;overflow:auto}</style><main>${entries}</main><div style="height:800px"></div>`;
	const viewer = await startFollowing(revision(1, content(600)));
	try {
		await page.goto(viewer.url);
		await page.getByRole("button", { name: "Follow", exact: true }).click();
		const preview = page.getByRole("dialog").frameLocator("iframe:not([inert])");
		await expect(preview.getByRole("heading")).toHaveText("Edition 1");
		await preview.locator("main").evaluate((node) => {
			node.scrollTop = 400;
			window.scrollTo(0, 440);
		});
		const entry = preview.getByText("Line 20", { exact: true });
		await expect(entry).toBeInViewport();
		viewer.select(revision(2, content(200)));
		await expect(preview.getByRole("heading")).toHaveText("Edition 2");
		await expect(entry).toBeInViewport();
	} finally {
		await viewer.close();
	}
});

test("Follow restores nested scroll positions when both areas show the same passage", async ({ page }) => {
	const paragraphs = Array.from({ length: 60 }, (_, index) => `<p>Paragraph ${index}</p>`).join("");
	const content = (prefix: string) => `<style>
		main { height: 300px; overflow: auto }
		section { height: 400px; overflow: auto }
		div { height: 200px }
		p { height: 40px; margin: 0 }
	</style><main>${prefix}<div></div><section>${prefix}${paragraphs}</section><div></div></main>`;
	const viewer = await startFollowing(revision(1, content("")));
	try {
		await page.goto(viewer.url);
		await page.getByRole("button", { name: "Follow", exact: true }).click();
		const preview = page.getByRole("dialog").frameLocator("iframe:not([inert])");
		await expect(preview.getByRole("heading")).toHaveText("Edition 1");
		const areas = preview.locator("main, section");
		const offsets = () => areas.evaluateAll((nodes) => nodes.map((node) => node.scrollTop));
		await preview.locator("main").evaluate((node) => {
			node.scrollTop = 250;
		});
		await preview.locator("section").evaluate((node) => {
			node.scrollTop = 480;
		});
		expect(await offsets()).toStrictEqual([250, 480]);
		viewer.select(revision(2, content("<p>Introduction</p>")));
		await expect(preview.getByRole("heading")).toHaveText("Edition 2");
		expect(await offsets()).toStrictEqual([290, 520]);
	} finally {
		await viewer.close();
	}
});

for (const [kind, style, selector] of [
	["plain", "", "table, pre"],
	["styled", "<style>table{width:100%}</style>", "section, pre"],
	["labelled", "<style>table{width:100%}</style>", "section, pre"],
] as const) {
	test(`Follow keeps the visible columns when new ${kind} tables and code share a prefix`, async ({ page }) => {
		const cells = "<td>identifier</td>".repeat(15);
		const code = "some code  ".repeat(20);
		const blocksFor = (label: string) =>
			`${style}<section>${kind === "labelled" ? `<h2>${label}</h2>` : ""}<table><tr>${cells}<td>${label}</td>${cells}</tr></table></section><pre><code>${code}${label}${code}</code></pre>`;
		const existing = blocksFor("old");
		const viewer = await startFollowing(revision(1, existing));
		try {
			await page.goto(viewer.url);
			await page.getByRole("button", { name: "Follow", exact: true }).click();
			const preview = page.getByRole("dialog").frameLocator("iframe:not([inert])");
			await expect(preview.getByRole("heading", { level: 1 })).toHaveText("Edition 1");
			const blocks = preview.locator(selector);
			const offsets = () => blocks.evaluateAll((nodes) => nodes.map((node) => node.scrollLeft));
			await blocks.evaluateAll((nodes) => {
				for (const [index, node] of nodes.entries()) {
					node.scrollLeft = 250 * (index + 1);
				}
			});
			expect(await offsets()).toStrictEqual([250, 500]);
			const revised =
				kind === "labelled"
					? existing.replace("</section>", "<table hidden><tr><td>Draft</td></tr></table></section>")
					: existing;
			viewer.select(revision(2, blocksFor("new") + revised));
			await expect(preview.getByRole("heading", { level: 1 })).toHaveText("Edition 2");
			expect(await offsets()).toStrictEqual([0, 0, 250, 500]);
		} finally {
			await viewer.close();
		}
	});
}
