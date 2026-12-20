import { mkdtempDisposable, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { nodeRenderExport } from "../../src/server/node-render-export.ts";
import { ExportSizeError } from "../../src/server/render-export.ts";

const render = nodeRenderExport(tmpdir(), process.env["ARTEFACTS_TEST_BROWSER_EXECUTABLE"]);
const red = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const html = `<!doctype html><title>Published edition</title>
<body style="margin:0"><div style="height:1799px;background:red"></div><img style="display:block" src="data:image/png;base64,${red}" alt="">
<script>document.body.replaceChildren()</script>`;

test("PNG includes the last row of a tall document and leaves scripts inert", async ({ page }) => {
	const png = await render("png", html, new AbortController().signal);
	const result = await page.evaluate(async (base64) => {
		const image = new Image();
		image.src = `data:image/png;base64,${base64}`;
		await image.decode();
		const canvas = document.createElement("canvas");
		const context = canvas.getContext("2d")!;
		context.drawImage(image, 0, 1 - image.height);
		return { width: image.width, height: image.height, pixel: [...context.getImageData(0, 0, 1, 1).data] };
	}, Buffer.from(png).toString("base64"));
	expect(result).toStrictEqual({ width: 1280, height: 1800, pixel: [255, 0, 0, 255] });
});

test("PDF prints the document title and both pages", async () => {
	const pdf = Buffer.from(await render("pdf", html, new AbortController().signal)).toString("latin1");
	expect(pdf).toMatch(/^%PDF-/u);
	expect(pdf).toContain("/Title (Published edition)");
	expect(pdf.match(/\/Type \/Page\b/gu)).toStrictEqual(["/Type /Page", "/Type /Page"]);
	expect(pdf.trimEnd()).toMatch(/%%EOF$/u);
});

for (const [format, size] of [
	["png", "height:30000px"],
	["pdf", "width:3000px"],
] as const) {
	test(`${format} refuses oversized content and removes the temporary profile`, async () => {
		await using root = await mkdtempDisposable(join(tmpdir(), "artefacts-render-"));
		const isolated = nodeRenderExport(root.path, process.env["ARTEFACTS_TEST_BROWSER_EXECUTABLE"]);
		await expect(
			isolated(format, `<!doctype html><div style="${size}">Published</div>`, new AbortController().signal),
		).rejects.toBeInstanceOf(ExportSizeError);
		await expect(readdir(root.path)).resolves.toStrictEqual([]);
	});
}
