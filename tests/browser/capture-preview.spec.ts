import { Buffer } from "node:buffer";

import { expect, test } from "@playwright/test";
import type { Browser } from "@playwright/test";

import type { Diagnostic } from "../../src/api/types.ts";
import { capturePreview } from "../../src/server/capture-preview.ts";
import { startCheckPreview } from "../../src/server/check-preview.ts";
import { listenNodeResources } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const viewport = { width: 390, height: 844 };

async function capture(
	browser: Readonly<Pick<Browser, "newContext">>,
	source: string,
	listen?: Parameters<typeof startCheckPreview>[2],
) {
	await using resources = new AsyncDisposableStack();
	const preview = await startCheckPreview(
		publishedPreviewFixture(source),
		() => Promise.reject(new Error("Unexpected library read")),
		listen,
	);
	resources.defer(preview.close);
	const diagnostics: Diagnostic[] = [];
	const evidence = await capturePreview(
		browser,
		preview.url,
		{
			viewport,
			scheme: "dark",
			add(kind, message) {
				diagnostics.push({ kind, message });
			},
		},
		300,
	);
	return { evidence, diagnostics };
}

test("capture measures and screenshots the dark viewport after scroll handlers update the layout", async ({
	browser,
	page,
}) => {
	const contexts = browser.contexts();
	const { evidence, diagnostics } = await capture(
		browser,
		`<!doctype html>
		<style>
			body { margin: 0; width: 420px; }
			main { margin-top: 300px; background: white; }
			@media (prefers-color-scheme: dark) { main.scrolled { background: blue; } }
		</style>
		<main></main>
		<script>
			const main = document.querySelector("main");
			addEventListener("load", () => { main.style.height = "1200px"; });
			addEventListener("scroll", () => {
				requestAnimationFrame(() => {
					main.classList.add("scrolled");
					main.style.height = "1400px";
				});
			}, { once: true });
		</script>`,
	);
	expect(browser.contexts()).toStrictEqual(contexts);
	expect({ measurement: evidence.measurement, diagnostics }).toStrictEqual({
		measurement: { width: 420, height: 1700 },
		diagnostics: [],
	});
	if (!evidence.png) {
		throw new Error("Expected a screenshot");
	}
	const shot = await page.evaluate(
		async (src) => {
			const image = new Image();
			image.src = src;
			await image.decode();
			const canvas = document.createElement("canvas").getContext("2d");
			if (!canvas) {
				throw new Error("Expected a canvas");
			}
			canvas.drawImage(image, 0, 0);
			return { width: image.width, height: image.height, pixel: [...canvas.getImageData(0, 0, 1, 1).data] };
		},
		`data:image/png;base64,${Buffer.from(evidence.png).toString("base64")}`,
	);
	expect(shot).toStrictEqual({ ...viewport, pixel: [0, 0, 255, 255] });
});

test("keeps the screenshot when an authored document cannot be measured", async ({ browser }) => {
	const { evidence, diagnostics } = await capture(
		browser,
		'<!doctype html><script>addEventListener("load",()=>document.documentElement.remove())</script>',
	);
	expect({ measurement: evidence.measurement, image: evidence.png?.byteLength, diagnostics }).toStrictEqual({
		measurement: undefined,
		image: expect.any(Number),
		diagnostics: [{ kind: "measurement-failed", message: "Could not measure the document." }],
	});
});

test("capture reports runtime diagnostics without disclosing URLs or paths", async ({ browser }) => {
	const { diagnostics } = await capture(
		browser,
		`<!doctype html><script>
console.warn(document.baseURI);
console.error("/private/path");
throw new Error(document.baseURI);
</script>`,
	);
	expect(diagnostics).toStrictEqual([
		{ kind: "console-warning", message: "Console warning at line 2, column 9." },
		{ kind: "console-error", message: "Console error at line 3, column 9." },
		{ kind: "console-error", message: "Uncaught exception at line 4, column 7." },
	]);
});

test("capture returns no measurement or screenshot when the bootstrap refuses to run scripts", async ({ browser }) => {
	const contexts = browser.contexts();
	const result = await capture(browser, "<!doctype html><p>Not loaded</p>", (handler) =>
		listenNodeResources((request) => {
			const response = handler(request);
			const headers = { ...response.headers };
			delete headers["Connection-Allowlist"];
			return { ...response, headers };
		}),
	);
	expect(browser.contexts()).toStrictEqual(contexts);
	expect(result).toStrictEqual({
		evidence: {},
		diagnostics: [{ kind: "bridge-missing", message: "The browser could not start the interactive preview." }],
	});
});

test("capture reports missing resources without their paths", async ({ browser }) => {
	const { diagnostics } = await capture(browser, '<!doctype html><img src="missing.png" alt="">');
	expect(diagnostics.filter(({ kind }) => kind === "blocked-load")).toStrictEqual([
		{ kind: "blocked-load", message: "The browser could not load a resource." },
	]);
});

test("capture discards non-numeric dimensions supplied by document scripts", async ({ browser }) => {
	const { evidence } = await capture(
		browser,
		`<!doctype html><script>
		Object.defineProperty(document.scrollingElement, "scrollWidth", {value: document.baseURI});
	</script>`,
	);
	expect({ measured: evidence.measurement, captured: evidence.png !== undefined }).toStrictEqual({
		measured: undefined,
		captured: true,
	});
});
