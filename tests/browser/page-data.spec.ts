import { expect, test } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import { startInteractivePreview } from "../../src/server/interactive-preview.ts";
import { startNodeReviewableInertPreview } from "../../src/server/node-inert-preview.ts";
import { AppDataAuthorityError } from "../../src/service/app-data-service.ts";
import type { PageDataGrant } from "../../src/service/app-data-service.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

const source = `<!doctype html><html><head><title>Notebook</title>
<script src="../libraries/pi-data.js"></script></head>
<body><textarea></textarea><output>Loading</output><button>Save</button><script>
document.querySelector("button").onclick = async () => {
	const changes = [{amount: NaN, detail: undefined}, new Map(), Array(2), {amount: 20}];
	const replies = await Promise.all(changes.map(value =>
		piData.create({key:"total", operationId:piData.newOperationId(), value})));
	document.querySelector("output").textContent = JSON.stringify(replies);
};
piData.get({key:"note"}).then(reply => document.querySelector("output").textContent = JSON.stringify(reply));
</script></body></html>`;

const unexpected = () => Promise.reject(new Error("Unexpected request"));

function start(enabled: boolean, grantPageData: (signal: Readonly<AbortSignal>) => Promise<PageDataGrant>) {
	const snapshot = publishedPreviewFixture(source);
	return startNodeReviewableInertPreview(
		snapshot.version.ref,
		{
			readPublished: () => Promise.resolve({ ...snapshot, version: { ...snapshot.version, appData: enabled } }),
			readLibraries: unexpected,
			startInteractivePreview,
		},
		{
			monotonicNow: () => 0,
			scheduleExpiry: () => () => {},
			newOperationId,
			run: unexpected,
			grantPageData,
		},
	);
}

test("only the approved run can read a local document", async ({ page }) => {
	const approval = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	const document = { key: "note", revision: 1, value: "Private text" };
	const events: unknown[] = [];
	const receipt = {
		action: "create" as const,
		key: "total",
		incarnation: "12345678-1234-4234-8234-123456789abc",
		revision: 1,
	};
	const viewer = await start(true, async (signal) => {
		events.push("prompt");
		await approval.promise;
		return {
			signal,
			get: (input) => {
				events.push(input);
				return Promise.resolve({ document });
			},
			list: unexpected,
			create: (input) => {
				events.push(input);
				return Promise.resolve(receipt);
			},
			update: unexpected,
			delete: unexpected,
			close: () => {
				closed.resolve();
				return Promise.resolve();
			},
		};
	});
	try {
		await page.goto(viewer.url);
		const dialog = page.getByRole("dialog");
		const output = dialog.frameLocator("iframe").frameLocator("iframe").locator("output");
		const close = dialog.getByRole("button", { name: "Close" });
		await page.getByRole("button", { name: "Run", exact: true }).click();
		await expect(output).toHaveText(JSON.stringify({ ok: false, code: "denied" }));
		expect(events).toStrictEqual([]);
		await close.click();
		const withData = page.getByRole("button", { name: "Run with data" });
		await withData.click();
		await expect(dialog.getByRole("status")).toContainText("Pi");
		await expect(dialog.locator("iframe")).toHaveCount(0);
		approval.resolve();
		await expect(output).toHaveText(JSON.stringify({ ok: true, value: { document } }));
		await dialog.frameLocator("iframe").frameLocator("iframe").getByRole("button", { name: "Save" }).click();
		const invalid = { ok: false, code: "invalid" };
		await expect(output).toHaveText(JSON.stringify([invalid, invalid, invalid, { ok: true, value: receipt }]));
		await close.click();
		await closed.promise;
		await expect(withData).toBeFocused();
		expect(events).toStrictEqual([
			"prompt",
			{ key: "note" },
			{ key: "total", operationId: expect.stringMatching(/^operation_/u), value: { amount: 20 } },
		]);
	} finally {
		approval.resolve();
		await viewer.close();
	}
});

for (const [code, message] of [
	[
		"denied",
		"Access to local data ended. Copy any unsaved work before closing. Reopen the current version in Pi and check the saved data before retrying.",
	],
	[
		"unavailable",
		"Pi could not confirm an earlier operation. Copy any unsaved work before closing. Check the saved data before retrying.",
	],
] as const) {
	test(`Keeps edits visible when the next save returns ${code}`, async ({ page }) => {
		const viewer = await start(true, (signal) =>
			Promise.resolve({
				signal,
				get: () => Promise.resolve({}),
				list: unexpected,
				create: () => Promise.reject(code === "denied" ? new AppDataAuthorityError() : new Error("Store unavailable")),
				update: unexpected,
				delete: unexpected,
				close: () => Promise.resolve(),
			}),
		);
		try {
			await page.goto(viewer.url);
			await page.getByRole("button", { name: "Run with data" }).click();
			const dialog = page.getByRole("dialog");
			const app = dialog.frameLocator("iframe").frameLocator("iframe");
			await expect(app.locator("output")).toHaveText(JSON.stringify({ ok: true, value: {} }));
			await app.getByRole("textbox").fill("Unsaved text");
			await app.getByRole("button", { name: "Save" }).click();
			const invalid = { ok: false, code: "invalid" };
			await expect(app.locator("output")).toHaveText(JSON.stringify([invalid, invalid, invalid, { ok: false, code }]));
			await expect(dialog.getByRole("status")).toHaveText(message);
			await expect(app.getByRole("textbox")).toHaveValue("Unsaved text");
		} finally {
			await viewer.close();
		}
	});
}

for (const enabled of [true, false]) {
	test(
		enabled ? "a refused data request leaves the page closed" : "versions without data offer only normal Run",
		async ({ page }) => {
			const viewer = await start(enabled, () => Promise.reject(new AppDataAuthorityError()));
			try {
				await page.goto(viewer.url);
				await expect(page.getByRole("button", { name: "Run", exact: true })).toBeVisible();
				const withData = page.getByRole("button", { name: "Run with data" });
				if (!enabled) {
					await expect(withData).toHaveCount(0);
					return;
				}
				await expect(withData).toBeVisible();
				await withData.click();
				const dialog = page.getByRole("dialog");
				await expect(dialog.getByRole("status")).toContainText("not approved");
				await expect(dialog.locator("iframe")).toHaveCount(0);
				await dialog.getByRole("button", { name: "Close" }).press("Escape");
				await expect(withData).toBeFocused();
			} finally {
				await viewer.close();
			}
		},
	);
}
