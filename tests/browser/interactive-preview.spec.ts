import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { startInteractivePreview } from "../../src/server/interactive-preview.ts";
import { listenNodeResources, startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

async function startViewer(listen?: Parameters<typeof startInteractivePreview>[3]) {
	const d3 = await readFile(new URL("../../dist/offline-libraries/d3/d3.min.js", import.meta.url));
	const libraries = new OwnedFiles([{ path: "d3/d3.min.js", content: { kind: "bytes", data: new Uint8Array(d3) } }]);
	const snapshot = publishedPreviewFixture(
		`\uFEFF<!doctype html><html><head id="metadata"><title>Offline chart</title></head><body>
	<button>Plot</button><output>Empty</output>
	<a href="#details">Details</a>
	<svg xmlns:xlink="http://www.w3.org/1999/xlink" width="60" height="32">
		<a xlink:href="#details"><text y="18">SVG</text></a>
	</svg>
	<a id="dynamic">Dynamic</a>
	<script>document.getElementById("dynamic").href = new URL("#details", location.href).href</script>
	<p style="margin-top:200vh" id="details">Table</p>
	<script data-artefact-library="d3"></script>
	<script src="plot+labels@2.js"></script>
	<script>document.querySelector('output').textContent = document.head.id</script></body></html>`,
		[
			{
				path: "plot+labels@2.js",
				mediaType: "text/javascript",
				data: `document.querySelector("button").onclick=async()=>{
			const observer = new ReportingObserver(()=>{}, {types:["connection-allowlist"]});
			observer.observe();
			new RTCPeerConnection({iceServers:[]}).close();
			const [report] = observer.takeRecords();
			observer.disconnect();
			const allowed = await fetch("../verify",{mode:"no-cors"}).then(()=>true,()=>false);
			document.querySelector("output").textContent=JSON.stringify([window.origin,document.referrer,d3.sum([20,22]),allowed,report?.body.disposition]);
		}`,
			},
		],
	);
	const libraryBundleId = parseCaptureInventory(libraries.inventory).digest;
	return startNodeInertPreview(snapshot.version.ref, {
		readPublished: () => Promise.resolve({ ...snapshot, version: { ...snapshot.version, libraryBundleId } }),
		readLibraries: (id) => Promise.resolve(id === libraryBundleId ? libraries : undefined),
		startInteractivePreview: (origin, publication, read) => startInteractivePreview(origin, publication, read, listen),
	});
}

for (const isolateAllowlist of [false, true]) {
	test(
		isolateAllowlist
			? "The inherited connection allowlist blocks requests even when CSP permits them"
			: "Run loads the published scripts and pinned library in a separate opaque frame",
		async ({ page }) => {
			const viewer = await startViewer(
				isolateAllowlist
					? (handler) =>
							listenNodeResources((request) => {
								const response = handler(request);
								if (!request.target.endsWith("/files/index.html")) {
									return response;
								}
								const headers = { ...response.headers };
								const policy = headers["Content-Security-Policy"];
								if (policy === undefined) {
									throw new Error("Expected a content security policy");
								}
								const url = new URL("../verify", `http://${request.hosts[0]}${request.target}`);
								headers["Content-Security-Policy"] = policy.replace("connect-src ", `connect-src ${url.href} `);
								return { ...response, headers };
							})
					: undefined,
			);
			try {
				await page.goto(viewer.url);
				await expect(page.locator("#interactive-diagnostics")).toHaveCount(0);
				const run = page.getByRole("button", { name: "Run", exact: true });
				await run.click();
				const frame = page.frameLocator("#interactive-preview iframe").frameLocator("iframe");
				await expect(frame.locator("output")).toHaveText("metadata");
				await frame.getByRole("button", { name: "Plot" }).click();
				await expect(frame.locator("output")).toHaveText(JSON.stringify(["null", "", 42, false, "enforce"]));
				await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
				await expect(run).toBeFocused();
			} finally {
				await viewer.close();
			}
		},
	);
}

for (const label of ["Details", "SVG", "Dynamic"]) {
	test(`the ${label} link scrolls within the running document and keeps its state`, async ({ page }) => {
		const viewer = await startViewer();
		try {
			await page.goto(viewer.url);
			await page.getByRole("button", { name: "Run", exact: true }).click();
			const frame = page.frameLocator("#interactive-preview iframe").frameLocator("iframe");
			const output = frame.locator("output");
			await frame.getByRole("button", { name: "Plot" }).click();
			const plotted = JSON.stringify(["null", "", 42, false, "enforce"]);
			await expect(output).toHaveText(plotted);
			await expect(frame.locator("#details")).not.toBeInViewport();
			await frame.getByText(label, { exact: true }).click();
			await expect(frame.locator("#details:target")).toBeInViewport();
			await expect(output).toHaveText(plotted);
		} finally {
			await viewer.close();
		}
	});
}

test("Shift+Tab returns to Close from the first control in the interactive preview", async ({ page }) => {
	const viewer = await startViewer();
	try {
		await page.goto(viewer.url);
		const run = page.getByRole("button", { name: "Run", exact: true });
		await run.click();
		const dialog = page.getByRole("dialog", { name: "Interactive preview" });
		const plot = dialog.frameLocator("iframe").frameLocator("iframe").getByRole("button", { name: "Plot" });
		await plot.click();
		await expect(plot).toBeFocused();
		await page.keyboard.press("Shift+Tab");
		await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
		await expect(dialog).toHaveAccessibleDescription(/Shift\+Tab/u);
		await page.keyboard.press("Enter");
		await expect(run).toBeFocused();
	} finally {
		await viewer.close();
	}
});

for (const problem of ["missing", "different", "report-only"] as const) {
	test(`Run leaves authored HTML inert if the connection policy is ${problem}`, async ({ page }) => {
		const viewer = await startViewer((handler) =>
			listenNodeResources((request) => {
				const response = handler(request);
				const headers = { ...response.headers };
				if (request.target.endsWith("/files/index.html")) {
					const policy = headers["Connection-Allowlist"];
					if (policy === undefined) {
						throw new Error("Expected a connection policy");
					}
					delete headers["Connection-Allowlist"];
					if (problem === "different") {
						headers["Connection-Allowlist"] = policy.replace("libraries/*", "libraries/d3/*");
					}
					if (problem === "report-only") {
						headers["Connection-Allowlist-Report-Only"] = policy;
					}
				}
				return { ...response, headers };
			}),
		);
		try {
			await page.goto(viewer.url);
			await page.getByRole("button", { name: "Run", exact: true }).click();
			const frame = page.frameLocator("#interactive-preview iframe");
			await expect(frame.getByRole("status")).toContainText("Scripts remain off");
			await expect(frame.locator("iframe")).toHaveCount(0);
		} finally {
			await viewer.close();
		}
	});
}
