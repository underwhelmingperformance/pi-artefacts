import { expect, test } from "@playwright/test";
import type { Response } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import { appDataInspectionSelection } from "../../src/domain/app-data-selection.ts";
import { createNodeRemovalApprovalPresenter } from "../../src/server/node-removal-approval.ts";

const uuid = "12345678-1234-4234-8234-123456789abc";
const selection = appDataInspectionSelection({
	bindingId: `binding_${uuid}`,
	expectedBindingGeneration: `generation_${uuid}`,
	ref: { artefactId: `artefact_${uuid}`, version: 7 },
});

for (const [button, outcome] of [
	["Cancel", "cancelled"],
	["Remove application data", "approved"],
] as const) {
	test(`the trusted removal form submits ${button} by keyboard under its response policy`, async ({ page }) => {
		const owner = new AbortController();
		const navigated = Promise.withResolvers<Response | null>();
		const present = createNodeRemovalApprovalPresenter({
			open: async (url, _signal, requireCurrent) => {
				requireCurrent();
				navigated.resolve(await page.goto(url));
			},
			monotonicNow: () => 0,
			scheduleExpiry: () => () => {},
		});
		const result = present({
			display: {
				selection,
				title: "Local tracker",
				documentCount: 3,
				publishedAt: "2026-01-12 11:15:22.345 UTC",
				operationId: newOperationId(),
			},
			signal: owner.signal,
			requireCurrent: () => {},
			diagnose: () => {},
			admitForm: (admit) => {
				admit();
				return Promise.resolve();
			},
		});
		try {
			const review = await Promise.race([
				navigated.promise,
				result.then((decision) => {
					throw new Error(`Removal approval ended before navigation: ${decision}`);
				}),
			]);
			const headers = review?.headers();
			expect({
				status: review?.status(),
				frameAncestors: headers?.["content-security-policy"]
					?.split(";")
					.map((directive) => directive.trim())
					.find((directive) => directive.startsWith("frame-ancestors ")),
				frameOptions: headers?.["x-frame-options"],
				referrerPolicy: headers?.["referrer-policy"],
			}).toStrictEqual({
				status: 200,
				frameAncestors: "frame-ancestors 'none'",
				frameOptions: "DENY",
				referrerPolicy: "same-origin",
			});

			const { origin } = new URL(page.url());
			const control = page.getByRole("button", { name: button, exact: true });
			await control.focus();
			const [reply] = await Promise.all([
				page.waitForResponse((response) => {
					const url = new URL(response.url());
					return (
						response.request().method() === "POST" && url.origin === origin && url.pathname.startsWith("/decision/")
					);
				}),
				page.keyboard.press("Enter"),
			]);
			await expect(page.getByRole("heading", { name: "Response received", level: 1 })).toBeVisible();
			expect({ status: reply.status(), decision: await result }).toStrictEqual({ status: 200, decision: outcome });
		} finally {
			owner.abort();
			await Promise.allSettled([result]);
		}
	});
}
