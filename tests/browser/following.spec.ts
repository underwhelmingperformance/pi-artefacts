import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import type { CheckedPublishedSnapshot } from "../../src/server/inert-preview.ts";
import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";
import { closeReview, openPreview, pairPreview, publishLaterPreview } from "./private-review-fixture.ts";
import { launchPi } from "./private-review-form-fixture.ts";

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
	await latest.getByRole("button", { name: "Pick element", exact: true }).click();
	await pairPreview(latest, terminal);
	await closeReview(latest);
	await latest.close();
	await dialog.getByRole("button", { name: "Keep reading version 1" }).click();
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
		const preview = dialog.frameLocator("iframe:visible");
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
		await dialog.getByRole("button", { name: "Return to version 1" }).click();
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
			const preview = page.getByRole("dialog").frameLocator("iframe:visible");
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
		const disclosure = dialog.frameLocator("iframe:visible").getByText("Expand section");
		const enterPreview = async () => {
			await expect(dialog.getByRole("status")).toContainText("Following version 1");
			await expect(dialog.getByRole("button", { name: "Return to version 1" })).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(disclosure).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(dialog.frameLocator("iframe:visible").getByText("Details", { exact: true })).toBeVisible();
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
	const pick = page.getByRole("button", { name: "Pick element", exact: true });
	await pick.click();
	await pairPreview(page, terminal);
	await pick.click();
	await expect(pick).toHaveAttribute("aria-pressed", "true");
	const follow = page.getByRole("button", { name: "Follow", exact: true });
	await follow.click();
	await page.getByRole("button", { name: "Return to version 1" }).press("Escape");
	await expect(follow).toBeFocused();
	await expect(pick).toHaveAttribute("aria-pressed", "true");
	await pick.click();
	await closeReview(page);
	await terminal.quit();
});

test("Follow keeps the visible columns when new tables and code share a prefix", async ({ page }) => {
	const cells = "<td>identifier</td>".repeat(15);
	const code = "some code  ".repeat(20);
	const blocksFor = (label: string) =>
		`<table><tr>${cells}<td>${label}</td>${cells}</tr></table><pre><code>${code}${label}${code}</code></pre>`;
	const existing = blocksFor("old");
	const viewer = await startFollowing(revision(1, existing));
	try {
		await page.goto(viewer.url);
		await page.getByRole("button", { name: "Follow", exact: true }).click();
		const preview = page.getByRole("dialog").frameLocator("iframe:visible");
		await expect(preview.getByRole("heading")).toHaveText("Edition 1");
		const blocks = preview.locator("table, pre");
		const offsets = () => blocks.evaluateAll((nodes) => nodes.map((node) => node.scrollLeft));
		await blocks.evaluateAll((nodes) => {
			for (const [index, node] of nodes.entries()) {
				node.scrollLeft = 250 * (index + 1);
			}
		});
		expect(await offsets()).toStrictEqual([250, 500]);
		viewer.select(revision(2, blocksFor("new") + existing));
		await expect(preview.getByRole("heading")).toHaveText("Edition 2");
		expect(await offsets()).toStrictEqual([0, 0, 250, 500]);
	} finally {
		await viewer.close();
	}
});
