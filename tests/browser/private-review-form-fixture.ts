import { expect } from "@playwright/test";
import type { FrameLocator, Locator, Page } from "@playwright/test";

import { launchReviewTerminal } from "./private-review-fixture.ts";

export const smoke = { tag: "@smoke" };

export const launchPi = launchReviewTerminal.bind(
	undefined,
	new URL("private-review-form-terminal.ts", import.meta.url),
);

export async function holdFrameGeometry(page: Readonly<Pick<Page, "addInitScript">>): Promise<void> {
	await page.addInitScript(() => {
		const held: { event?: MessageEvent<unknown> } = {};
		let lastWatch = 0;
		addEventListener("message", (event) => {
			const { dataset } = document.documentElement;
			const frame = document.querySelector("#rendition-viewport iframe");
			const { origin, source } = event;
			const data: unknown = event.data;
			if (
				!(frame instanceof HTMLIFrameElement) ||
				source !== frame.contentWindow ||
				typeof data !== "object" ||
				data === null ||
				!("kind" in data) ||
				data.kind !== "geometry"
			) {
				return;
			}
			const watch = "watch" in data && typeof data.watch === "number" ? data.watch : undefined;
			if (dataset["frameMessage"] !== "hold" && dataset["frameMessage"] !== "hold-current") {
				lastWatch = watch ?? lastWatch;
				return;
			}
			if (dataset["frameMessage"] === "hold" && watch !== undefined && watch <= lastWatch) {
				return;
			}
			event.stopImmediatePropagation();
			held.event = new MessageEvent("message", { data, source, origin });
			dataset["messagePending"] = "";
			if (watch !== undefined) {
				dataset["messageWatch"] = String(watch);
			}
		});
		addEventListener("release-frame-message", () => {
			const { dataset } = document.documentElement;
			dataset["frameMessage"] = "released";
			delete dataset["messagePending"];
			const { event } = held;
			delete held.event;
			if (event) {
				dispatchEvent(event);
			}
		});
	});
}

export async function holdRenditionLoad(page: Readonly<Pick<Page, "addInitScript">>): Promise<void> {
	await page.addInitScript(() => {
		document.addEventListener(
			"load",
			(event) => {
				const { dataset } = document.documentElement;
				if (dataset["holdRenditionLoad"] !== "hold" || !(event.target instanceof HTMLIFrameElement)) {
					return;
				}
				const frame = event.target;
				event.stopImmediatePropagation();
				dataset["holdRenditionLoad"] = "held";
				addEventListener(
					"release-rendition-load",
					() => {
						frame.dispatchEvent(new Event("load"));
					},
					{ once: true },
				);
			},
			true,
		);
	});
}

export async function submitComment(
	page: Readonly<Pick<Page, "waitForResponse">>,
	button: Readonly<Pick<Locator, "click">>,
	comment: string,
): Promise<void> {
	const [saved] = await Promise.all([
		page.waitForResponse((response) => {
			const fields = new URLSearchParams(response.request().postData() ?? "");
			return fields.get("action") === "add" && fields.get("comment") === comment;
		}),
		button.click(),
	]);
	expect(saved.status()).toBe(200);
}

export async function addElementPin(
	page: Readonly<Pick<Page, "getByRole" | "locator" | "waitForResponse">>,
	preview: Readonly<Pick<FrameLocator, "getByText">>,
	label: string,
	comment: string,
): Promise<void> {
	await page.getByRole("button", { name: "Point on page", exact: true }).click();
	await expect(page.getByRole("status", { name: "Element picker" })).toContainText("Keyboard:");
	await preview.getByText(label, { exact: true }).click();
	const composer = page.getByRole("region", { name: "Selected detail", exact: true });
	const editor = composer.getByRole("textbox", { name: "Comment on this detail", exact: true });
	await editor.fill(comment);
	await submitComment(page, composer.getByRole("button", { name: "Keep private", exact: true }), comment);
	await expect(page.locator("#comment-composer")).toBeHidden();
	await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
}
