import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import type { CheckedPublishedSnapshot } from "../../src/server/inert-preview.ts";
import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";
import { closeReview, openPreview, pairPreview } from "./private-review-fixture.ts";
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
		readFollowing: (displayed, guard) => {
			const current = selected;
			guard(() => current === selected);
			if (!current) {
				return Promise.reject(new Error("Missing selection"));
			}
			return Promise.resolve(current.version.ref.version === displayed ? undefined : current);
		},
	});
	return {
		...viewer,
		select: (snapshot?: CheckedPublishedSnapshot) => {
			selected = snapshot;
		},
	};
}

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
		await disclosure.click();
		await expect(disclosure).toBeFocused();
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
		await disclosure.click();
		await expect(disclosure).toBeFocused();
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
