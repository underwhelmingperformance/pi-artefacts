import assert from "node:assert/strict";

import { expect, test } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import { authoringRuntimeFixture } from "../pi/authoring-runtime-fixture.ts";

test.use({ javaScriptEnabled: false });

for (const layout of [
	{ width: 1280, height: 800, colorScheme: "light", background: "rgb(255, 255, 255)" },
	{ width: 1280, height: 800, colorScheme: "dark", background: "rgb(23, 25, 28)" },
	{ width: 390, height: 844, colorScheme: "light", background: "rgb(255, 255, 255)" },
	{ width: 390, height: 844, colorScheme: "dark", background: "rgb(23, 25, 28)" },
] as const) {
	test(`released Pi opens a script-free gallery at ${layout.width}px in ${layout.colorScheme}`, async ({ page }) => {
		await page.setViewportSize({ width: layout.width, height: layout.height });
		await page.emulateMedia({ colorScheme: layout.colorScheme });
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
		try {
			const { session } = host.runtime;
			await session.bindExtensions({ mode: "tui", uiContext: session.extensionRunner.getUIContext() });
			await session.prompt("/artefacts gallery workspace");
			const [url] = launched;
			assert.ok(url !== undefined);
			await page.goto(url);
			await expect(page.getByRole("heading", { name: "Artefact gallery", level: 1 })).toBeVisible();
			const results = page.getByRole("region", { name: "Results" });
			await expect(results.getByText("No matching artefacts.", { exact: true })).toBeVisible();

			const client = host.active().connect("gallery-browser-fixture");
			const title = "Release notes";
			const created = await client.create(
				{ format: "html", title, description: "A published field report", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			const published = await client.publish(
				{
					bindingId: created.binding.id,
					expectedBindingGeneration: created.binding.generation,
					versionDescription: "First browser gallery release",
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Quokka field report</h1>" } }],
					},
				},
				{ operationId: newOperationId() },
			);
			await client.create(
				{ format: "html", title: " \t ", description: "A separate draft", feedback: "pi" },
				{ operationId: newOperationId() },
			);

			const scope = page.getByRole("combobox", { name: "Provenance scope" });
			const search = page.getByRole("searchbox", { name: "Search" });
			const submit = page.getByRole("button", { name: "Search" });
			await expect(scope).toHaveValue("workspace");
			await expect(search).toHaveAccessibleDescription(
				"Search titles, descriptions and checked text from current published heads.",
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
			const result = results.getByRole("link", { name: title, exact: true });
			await expect(results.getByRole("link")).toHaveText([title]);
			await result.focus();
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(`${resultsUrl}&artefactId=${published.version.ref.artefactId}`);
			await expect(page.getByRole("region", { name: title, exact: true })).toBeVisible();
			const versions = page.getByRole("region", { name: "Published versions" });
			await expect(versions.getByRole("heading", { name: `Version 1: ${title}`, level: 3 })).toBeVisible();
			await expect(versions.getByText("First browser gallery release", { exact: true })).toBeVisible();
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
			const untitled = results.getByRole("link", { name: "Untitled artefact", exact: true });
			await expect(untitled).toBeVisible();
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
