import assert from "node:assert/strict";

import { expect, test } from "@playwright/test";
import pMap from "p-map";

import { newOperationId } from "../../src/api/identifiers.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import { authoringRuntimeFixture } from "../pi/authoring-runtime-fixture.ts";

test.use({ javaScriptEnabled: false });

async function galleryFixture() {
	const launched: string[] = [];
	const host = await authoringRuntimeFixture({
		mode: "json",
		register: (pi, _lifecycle, paths) =>
			registerNativePiAuthoring(pi, {
				getAgentDir: () => paths.agentDir,
				composition: {
					staticPreview: {
						prepareLaunch: () => (url) => {
							launched.push(url);
							return { completion: Promise.resolve() };
						},
					},
				},
			}),
	});
	return { launched, host };
}

test("retries a limited page search in the same session and keeps the results accessible", async ({ page }) => {
	const { launched, host } = await galleryFixture();
	try {
		const { session } = host.runtime;
		await session.bindExtensions({ mode: "tui", uiContext: session.extensionRunner.getUIContext() });
		await session.prompt("/artefacts gallery workspace");
		const [url] = launched;
		assert.ok(url !== undefined);
		const client = host.active().connect("gallery-browser-fixture");
		const publish = async (title: string, text: string) => {
			const created = await client.create(
				{ format: "html", title, description: "Chart", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			await client.publish(
				{
					bindingId: created.binding.id,
					expectedBindingGeneration: created.binding.generation,
					versionDescription: "First version",
					source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text } }] },
				},
				{ operationId: newOperationId() },
			);
		};
		await publish("Solar eclipse", "<p>The corona</p>");
		await publish("Different chart", `<style>/*${"x".repeat(270_000)}*/</style>`);
		await page.goto(url);
		const scope = page.getByRole("combobox", { name: "Created in" });
		const search = page.getByRole("searchbox", { name: "Search" });
		await scope.selectOption("session");
		await search.fill("Solar eclipse");
		await page.getByRole("button", { name: "Search" }).click();
		await expect(page.getByRole("status")).toHaveText("Page text search exceeded its limit.");
		const results = page.getByRole("region", { name: "Results" });
		await expect(results).toHaveCount(0);
		await page.getByRole("link", { name: "Search titles and descriptions" }).click();
		await expect(scope).toHaveValue("session");
		await expect(search).toHaveValue("Solar eclipse");
		await expect(search).toHaveAccessibleDescription("Search titles and descriptions only.");
		await expect(results.getByRole("link")).toHaveText(["History"]);
		await results.getByRole("link", { name: "History for Solar eclipse" }).click();
		await expect(page.getByRole("region", { name: "Published versions" })).toBeVisible();
		await page.getByRole("link", { name: "Back to results" }).click();
		const [viewer] = await Promise.all([
			page.context().waitForEvent("page"),
			results.getByRole("button", { name: "Open version 1 of Solar eclipse", exact: true }).click(),
		]);
		await expect(viewer.getByRole("heading", { name: "Solar eclipse", level: 1 })).toBeVisible();
		await viewer.close();
		await page.getByRole("link", { name: "Include page text" }).click();
		await expect(page.getByRole("status")).toHaveText("Page text search exceeded its limit.");
	} finally {
		await host.close();
	}
});

test("returns to the same results after paging through metadata matches", async ({ page }) => {
	const { launched, host } = await galleryFixture();
	try {
		const { session } = host.runtime;
		await session.bindExtensions({ mode: "tui", uiContext: session.extensionRunner.getUIContext() });
		await session.prompt("/artefacts gallery workspace");
		const [url] = launched;
		assert.ok(url !== undefined);
		const client = host.active().connect("gallery-browser-fixture");
		const charts = Array.from({ length: 21 }, (_, index) => `Chart ${index + 1}`);
		await pMap(
			charts,
			(title) =>
				client.create(
					{ format: "html", title, description: "Draft", feedback: "pi" },
					{ operationId: newOperationId() },
				),
			{ concurrency: 1 },
		);
		await page.goto(`${url}?scope=session&query=Chart&search=metadata`);
		const titles = page.getByRole("region", { name: "Results" }).getByRole("heading", { level: 3 });
		const first = await titles.allTextContents();
		await page.getByRole("link", { name: "Next results" }).click();
		const last = await titles.allTextContents();
		expect([...first, ...last].toSorted()).toStrictEqual(charts.toSorted());
		await page.getByRole("link", { name: "Previous results" }).click();
		await expect(titles).toHaveText(first);
		await expect(page.getByRole("link", { name: "Previous results" })).toHaveCount(0);
		await expect(page.getByRole("combobox", { name: "Created in" })).toHaveValue("session");
		const search = page.getByRole("searchbox", { name: "Search" });
		await expect(search).toHaveValue("Chart");
		await expect(search).toHaveAccessibleDescription("Search titles and descriptions only.");
	} finally {
		await host.close();
	}
});

for (const layout of [
	{ width: 1280, height: 720, colorScheme: "light", background: "rgb(255, 255, 255)" },
	{ width: 1280, height: 720, colorScheme: "dark", background: "rgb(23, 25, 28)" },
	{ width: 390, height: 844, colorScheme: "light", background: "rgb(255, 255, 255)" },
	{ width: 390, height: 844, colorScheme: "dark", background: "rgb(23, 25, 28)" },
] as const) {
	test(`released Pi opens a script-free gallery at ${layout.width}px in ${layout.colorScheme}`, async ({ page }) => {
		await page.setViewportSize({ width: layout.width, height: layout.height });
		await page.emulateMedia({ colorScheme: layout.colorScheme });
		const { launched, host } = await galleryFixture();
		try {
			const { session } = host.runtime;
			await session.bindExtensions({ mode: "tui", uiContext: session.extensionRunner.getUIContext() });
			await session.prompt("/artefacts gallery workspace");
			const [url] = launched;
			assert.ok(url !== undefined);
			await page.goto(url);
			await expect(page.getByRole("heading", { name: "Artefact library", level: 1 })).toBeVisible();
			const results = page.getByRole("region", { name: "Results" });
			await expect(results.getByText("No matching artefacts.", { exact: true })).toBeVisible();

			const client = host.active().connect("gallery-browser-fixture");
			const firstTitle = "Field notes";
			const title = "Release notes";
			const created = await client.create(
				{ format: "html", title: firstTitle, description: "A published field report", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			const source = {
				kind: "files",
				files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Quokka field report</h1>" } }],
			} as const;
			const published = await client.publish(
				{
					bindingId: created.binding.id,
					expectedBindingGeneration: created.binding.generation,
					versionDescription: "First browser gallery release",
					source,
				},
				{ operationId: newOperationId() },
			);
			const revision = await client.publish(
				{
					bindingId: published.binding.id,
					expectedBindingGeneration: published.binding.generation,
					base_version: published.version.ref.version,
					title,
					versionDescription: "Revised field report",
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Quokka field report updated</h1>" } }],
					},
				},
				{ operationId: newOperationId() },
			);
			await client.create(
				{ format: "html", title: " \t ", description: "A separate draft", feedback: "pi" },
				{ operationId: newOperationId() },
			);

			const scope = page.getByRole("combobox", { name: "Created in" });
			const search = page.getByRole("searchbox", { name: "Search" });
			const submit = page.getByRole("button", { name: "Search" });
			await expect(scope).toHaveValue("workspace");
			await expect(search).toHaveAccessibleDescription(
				"Search titles, descriptions and text in the latest published version.",
			);
			await page.keyboard.press("Tab");
			await expect(scope).toBeFocused();
			await scope.selectOption("session");
			await page.keyboard.press("Tab");
			await expect(search).toBeFocused();
			await search.fill("quokka field report");
			await page.keyboard.press("Tab");
			await expect(submit).toBeFocused();
			await page.keyboard.press("Enter");

			const resultsUrl = `${url}?scope=session&query=quokka+field+report`;
			await expect(page).toHaveURL(resultsUrl);
			const result = results.getByRole("link", { name: `History for ${title}`, exact: true });
			await expect(results.getByRole("heading", { level: 3 })).toHaveText([title]);
			await expect(result).toHaveText("History");
			const sessionId = session.sessionManager.getSessionId();
			await expect(results.getByText(sessionId, { exact: true })).toBeHidden();
			await expect(results.getByText("Latest version 2", { exact: true })).toBeVisible();
			const publishedAt = revision.version.createdAt;
			const time = results.getByText(publishedAt.slice(0, 10), { exact: true });
			await expect(time).toBeVisible();
			await expect(time).toHaveAttribute("datetime", publishedAt);
			const details = results.getByText("Artefact details", { exact: true });
			const lines = await details.evaluate((element) => {
				const text = document.createRange();
				text.selectNodeContents(element);
				return text.getClientRects().length;
			});
			expect(lines).toBe(1);
			const precise = `${publishedAt.slice(0, -1).replace("T", " ")} UTC`;
			await expect(results.getByText(precise, { exact: true })).toBeHidden();
			await details.click();
			await expect(results.getByText(precise, { exact: true })).toBeVisible();
			await expect(results.getByText("Quokka field report updated", { exact: true })).toBeVisible();
			const before = await client.bindings();
			const openVersion = async (version: number, heading: string, markup: string) => {
				const open = page.getByRole("button", { name: `Open version ${version} of ${heading}`, exact: true });
				await expect(open).toBeVisible();
				const [viewer] = await Promise.all([page.context().waitForEvent("page"), open.click()]);
				await expect(viewer.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
				await expect(viewer.getByText(`Version ${version}`, { exact: true })).toBeVisible();
				await expect(viewer.getByRole("region", { name: "Published source" })).toHaveText(markup);
				await expect(viewer.getByRole("button", { name: "Whole artefact", includeHidden: true })).toHaveCount(0);
				await viewer.close();
			};
			await openVersion(2, title, "<h1>Quokka field report updated</h1>");
			await result.focus();
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(`${resultsUrl}&artefactId=${published.version.ref.artefactId}`);
			await expect(page.getByRole("region", { name: title, exact: true })).toBeVisible();
			const versions = page.getByRole("region", { name: "Published versions" });
			await expect(versions.getByRole("heading", { level: 3 })).toHaveText([
				`Version 2: ${title}`,
				`Version 1: ${firstTitle}`,
			]);
			await openVersion(1, firstTitle, "<h1>Quokka field report</h1>");
			expect({ bindings: await client.bindings(), launched }).toStrictEqual({ bindings: before, launched: [url] });
			const notes = ["First browser gallery release", "Revised field report"];
			await Promise.all(
				notes.map(async (note) => {
					const description = versions.getByText(note, { exact: true });
					await expect(description).toBeVisible();
					await expect(description).toBeInViewport({ ratio: 1 });
				}),
			);
			const artefactId = page.getByText(revision.version.ref.artefactId, { exact: true });
			const latest = versions.getByRole("listitem").filter({ hasText: "Revised field report" });
			const digest = latest.getByText(revision.version.sha256, { exact: true });
			await expect(artefactId).toBeHidden();
			await expect(digest).toBeHidden();
			await page.getByText("Artefact details", { exact: true }).focus();
			await page.keyboard.press("Enter");
			await expect(
				page.getByRole("region", { name: title, exact: true }).getByText("Published versions", { exact: true }),
			).toBeVisible();
			await expect(artefactId).toHaveCount(0);
			await expect(page.getByText(sessionId, { exact: true })).toHaveCount(0);
			await versions.getByText("Version 2 details", { exact: true }).click();
			await expect(latest.getByText(precise, { exact: true })).toBeVisible();
			await expect(latest.getByText("Total file size", { exact: true })).toBeVisible();
			await expect(
				latest.getByText(`${Buffer.byteLength("<h1>Quokka field report updated</h1>")} bytes`, { exact: true }),
			).toBeVisible();
			await expect(digest).toHaveCount(0);
			await expect(latest.getByText(revision.version.libraryBundleId, { exact: true })).toHaveCount(0);
			await expect(page.getByRole("heading", { name: "Quokka field report" })).toHaveCount(0);
			await expect(page.locator("script, iframe")).toHaveCount(0);
			await expect(page.locator("body")).toHaveCSS("background-color", layout.background);
			expect(await page.locator("html").evaluate((root) => root.scrollWidth)).toBe(layout.width);

			const back = page
				.getByRole("navigation", { name: "Version navigation" })
				.getByRole("link", { name: "Back to results" });
			await back.focus();
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(resultsUrl);
			await expect(scope).toHaveValue("session");
			await expect(search).toHaveValue("quokka field report");
			await expect(result).toBeVisible();

			await search.fill("separate draft");
			await page.keyboard.press("Tab");
			await expect(submit).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(`${url}?scope=session&query=separate+draft`);
			const untitled = results.getByRole("link", { name: "History for Untitled artefact", exact: true });
			await expect(untitled).toBeVisible();
			await expect(results.getByRole("button")).toHaveCount(0);
			await page.keyboard.press("Tab");
			await expect(scope).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(search).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(submit).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(untitled).toBeFocused();
			await page.keyboard.press("Enter");
			const untitledDetail = page.getByRole("region", { name: "Untitled artefact", exact: true });
			await expect(untitledDetail.getByRole("heading", { name: "Untitled artefact", level: 2 })).toBeVisible();
		} finally {
			await host.close();
		}
	});
}
