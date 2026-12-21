import { expect, test } from "@playwright/test";

import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture, sourceFragmentUrl } from "../server/published-preview-fixture.ts";

const longSource = Array.from({ length: 300 }, (_, line) => `${line}: ${"reading ".repeat(100)}`).join("\n");

test("a companion file opens in source and keeps its explicit mode on reload", async ({ page }) => {
	const snapshot = publishedPreviewFixture("Entry", [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const viewer = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(`${viewer.url}?file=1`);
		const source = page.getByRole("region", { name: "Published source" });
		await expect(source).toHaveText("Notes");
		await page.getByRole("button", { name: "Limited source-derived preview" }).click();
		await page.reload();
		await expect(page.getByTitle("Limited source-derived preview").contentFrame().locator("article")).toHaveText(
			"Entry",
		);
		await expect(source).toBeHidden();
		await page.getByRole("button", { name: "Exact source" }).click();
		await expect(source).toHaveText("Notes");
	} finally {
		await viewer.close();
	}
});

test("Back and Forward restore the explicit mode of each file", async ({ page }) => {
	const snapshot = publishedPreviewFixture("Entry", [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const viewer = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(viewer.url);
		const source = page.getByRole("button", { name: "Exact source" });
		const preview = page.getByRole("button", { name: "Limited source-derived preview" });
		const frame = page.getByTitle("Limited source-derived preview");
		await source.click();
		await page.getByRole("link", { name: "notes.txt" }).click();
		await expect(page).toHaveURL(`${viewer.url}?file=1`);
		await preview.click();
		await page.goBack();
		await expect(page.getByRole("region", { name: "Published source" })).toHaveText("Entry");
		await preview.click();
		await page.goForward();
		await expect(page.locator("#selected-file")).toHaveText("notes.txt");
		await expect(frame).toBeVisible();
		await expect(page.locator("#selection-status")).toBeEmpty();
		await source.click();
		await expect(page.getByRole("region", { name: "Published source" })).toHaveText("Notes");
		await page.goBack();
		await expect(page.locator("#selected-file")).toHaveText("index.html");
		await expect(frame).toBeVisible();
	} finally {
		await viewer.close();
	}
});

test("one source reader remembers independent positions, canonical history and keyboard focus", async ({ page }) => {
	const snapshot = publishedPreviewFixture(longSource, [
		{ path: "notes.txt", mediaType: "text/plain", data: longSource },
	]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const region = page.getByRole("region", { name: "Published source" });
		await expect(region).toHaveCount(1);
		const originalDocument = await page.evaluateHandle(() => document);
		const historyLength = await page.evaluate(() => history.length);
		await region.evaluate((element) => {
			element.scrollTo(430, 1207);
		});
		const entryPosition = await region.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft }));
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		await notes.focus();
		await page.keyboard.press("Enter");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(notes).toBeFocused();
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		expect(await region.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft }))).toStrictEqual({
			top: 0,
			left: 0,
		});
		await region.evaluate((element) => {
			element.scrollTo(210, 651);
		});
		await page.getByRole("link", { name: "index.html", exact: true }).click();
		await expect(page).toHaveURL(preview.url);
		expect(await region.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft }))).toStrictEqual(
			entryPosition,
		);
		await page.getByRole("link", { name: "index.html", exact: true }).click();
		expect(await page.evaluate(() => history.length)).toBe(historyLength + 2);
		await page.goBack();
		await expect(notes).toHaveAttribute("aria-current", "page");
		expect(await region.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft }))).toStrictEqual({
			top: 651,
			left: 210,
		});
		await page.goForward();
		await expect(page.getByRole("link", { name: "index.html", exact: true })).toHaveAttribute("aria-current", "page");
		expect(await region.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft }))).toStrictEqual(
			entryPosition,
		);
		expect(await originalDocument.evaluate((original) => original === document)).toBe(true);
		await originalDocument.dispose();
		await page.goto(`${preview.url}?file=1`);
		await expect(notes).toHaveAttribute("aria-current", "page");
		await page.reload();
		await expect(notes).toHaveAttribute("aria-current", "page");
		expect(await region.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft }))).toStrictEqual({
			top: 0,
			left: 0,
		});
	} finally {
		await preview.close();
	}
});

for (const destination of ["index.html", "third.txt"] as const) {
	test(`a delayed selection cannot overwrite a later ${destination} activation`, async ({ page }) => {
		const snapshot = publishedPreviewFixture("Entry", [
			{ path: "notes.txt", mediaType: "text/plain", data: "Notes" },
			{ path: "third.txt", mediaType: "text/plain", data: "Third" },
		]);
		const preview = await startNodeInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
		});
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		await page.route(`${sourceFragmentUrl(preview.url)}?file=1`, async (route) => {
			const response = await route.fetch();
			arrived.resolve();
			await release.promise;
			await route.fulfill({ response });
			finished.resolve();
		});
		try {
			await page.goto(preview.url);
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			const historyLength = await page.evaluate(() => history.length);
			await page.getByRole("link", { name: "notes.txt", exact: true }).click();
			await arrived.promise;
			await expect(page.getByRole("region", { name: "Published source" })).toHaveAttribute("aria-busy", "true");
			await expect(page.locator("code")).toHaveText("Entry");
			await page.getByRole("link", { name: destination, exact: true }).click();
			await expect(page.getByRole("link", { name: destination, exact: true })).toHaveAttribute("aria-current", "page");
			release.resolve();
			await finished.promise;
			await expect(page.locator("code")).toHaveText(destination === "index.html" ? "Entry" : "Third");
			await expect(page).toHaveURL(destination === "index.html" ? preview.url : `${preview.url}?file=2`);
			expect(await page.evaluate(() => history.length)).toBe(historyLength + (destination === "index.html" ? 0 : 1));
		} finally {
			release.resolve();
			await preview.close();
		}
	});
}

test("same-file activation during pending Back keeps the displayed file and URL aligned", async ({ page }) => {
	const snapshot = publishedPreviewFixture("Entry", [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await page.route(sourceFragmentUrl(preview.url), async (route) => {
			arrived.resolve();
			await release.promise;
			await route.abort();
		});
		await page.goBack();
		await arrived.promise;
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await expect(page.locator("code")).toHaveText("Notes");
		await expect(page.getByRole("region", { name: "Published source" })).not.toHaveAttribute("aria-busy");
	} finally {
		release.resolve();
		await preview.close();
	}
});

test("modified links open the canonical page without switching the original viewer", async ({ page, context }) => {
	const snapshot = publishedPreviewFixture("Entry", [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const opened = context.waitForEvent("page");
		await page.getByRole("link", { name: "notes.txt", exact: true }).click({ modifiers: ["ControlOrMeta"] });
		const other = await opened;
		await expect(other).toHaveURL(`${preview.url}?file=1`);
		await expect(other.locator("code")).toHaveText("Notes");
		await expect(page).toHaveURL(preview.url);
		await expect(page.locator("code")).toHaveText("Entry");
		await other.close();
	} finally {
		await preview.close();
	}
});

test("a failed fragment request falls back to the same canonical ordinary page", async ({ page }) => {
	const snapshot = publishedPreviewFixture("Entry", [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const originalDocument = await page.evaluateHandle(() => document);
		await page.route(`${sourceFragmentUrl(preview.url)}?file=1`, (route) => route.abort());
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await expect(page.locator("code")).toHaveText("Notes");
		await expect(originalDocument.evaluate((original) => original === document)).rejects.toThrow();
		await originalDocument.dispose();
	} finally {
		await preview.close();
	}
});

test("failed ordinary Back reloads the full history URL with its fragment", async ({ page }) => {
	const snapshot = publishedPreviewFixture("Entry", [{ path: "notes.txt", mediaType: "text/plain", data: "Notes" }]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	const entryUrl = `${preview.url}#source`;
	const release = Promise.withResolvers<void>();
	try {
		await page.goto(entryUrl);
		const source = page.getByRole("region", { name: "Published source" });
		const code = source.locator("code");
		const entry = page.getByRole("link", { name: "index.html", exact: true });
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await expect(code).toHaveText("Notes");
		const historyLength = await page.evaluate(() => history.length);
		await page.route(sourceFragmentUrl(preview.url), async (route) => {
			await release.promise;
			await route.fulfill({ status: 503 });
		});

		await page.goBack();
		await expect(page).toHaveURL(entryUrl);
		await expect(source).toHaveAttribute("aria-busy", "true");
		await expect(code).toHaveText("Notes");
		release.resolve();
		await expect(code).toHaveText("Entry");
		await expect(entry).toHaveAttribute("aria-current", "page");
		await expect(page).toHaveURL(entryUrl);
		expect(await page.evaluate(() => history.length)).toBe(historyLength);
		const navigationTypes = await page.evaluate(() =>
			performance
				.getEntriesByType("navigation")
				.filter((timing) => timing instanceof PerformanceNavigationTiming)
				.map((timing) => timing.type),
		);
		expect(navigationTypes).toStrictEqual(["reload"]);
	} finally {
		release.resolve();
		try {
			await page.unrouteAll({ behavior: "wait" });
		} finally {
			await preview.close();
		}
	}
});

test("file-relative row anchors survive viewport changes with clamped edges and preview-local memory", async ({
	page,
	context,
}) => {
	const snapshot = publishedPreviewFixture(longSource, [
		{ path: "notes.txt", mediaType: "text/plain", data: longSource },
	]);
	const preview = await startNodeInertPreview(snapshot.version.ref, { readPublished: () => Promise.resolve(snapshot) });
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const region = page.getByRole("region", { name: "Published source" });
		await region.evaluate((element) => {
			element.scrollTo(430, 1207);
		});
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await page.setViewportSize({ width: 390, height: 844 });
		await page.getByRole("link", { name: "index.html", exact: true }).click();
		await expect(page).toHaveURL(preview.url);
		expect(await region.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft }))).toStrictEqual({
			top: 1207,
			left: 430,
		});
		await region.evaluate((element) => {
			element.scrollTo(100_000, 100_000);
		});
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await page.setViewportSize({ width: 1280, height: 1000 });
		await page.getByRole("link", { name: "index.html", exact: true }).click();
		await expect(page).toHaveURL(preview.url);
		expect(
			await region.evaluate((element) => ({
				atBottom: element.scrollTop === element.scrollHeight - element.clientHeight,
				atRight: element.scrollLeft === element.scrollWidth - element.clientWidth,
			})),
		).toStrictEqual({ atBottom: true, atRight: true });
		const other = await context.newPage();
		await other.goto(preview.url);
		await other.getByRole("button", { name: "Exact source", exact: true }).click();
		expect(
			await other
				.getByRole("region", { name: "Published source" })
				.evaluate((element) => ({ top: element.scrollTop, left: element.scrollLeft })),
		).toStrictEqual({ top: 0, left: 0 });
		await other.close();
	} finally {
		await preview.close();
	}
});
