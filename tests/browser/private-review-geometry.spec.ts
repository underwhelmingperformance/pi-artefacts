import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { closeReview, isCommentAction, openPreview, pairPreview, routeNextComment } from "./private-review-fixture.ts";
import { addElementPin, holdFrameGeometry, launchPi, smoke, submitComment } from "./private-review-form-fixture.ts";

test("locates an annotated data point inside a collapsed chart", smoke, async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-chart-"));
	await using terminal = launchPi("regular", scratch.path, "chart");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const bars = preview.getByRole("meter", { name: /^(?:Canal|Station) journeys$/u });
	await expect(bars).toHaveCount(2);
	expect(
		await bars.evaluateAll((meters) =>
			meters.map((bar) => {
				if (!(bar instanceof HTMLMeterElement)) {
					throw new TypeError("Expected a native meter");
				}
				return bar.value / bar.max;
			}),
		),
	).toStrictEqual([0.6, 0.9]);
	const summary = preview.getByText("Station 90", { exact: true });
	const target = preview.getByText("Station inbound 55", { exact: true });
	await expect(target).toBeHidden();
	await summary.press("Enter");
	await expect(target).toBeVisible();
	await page.getByRole("button", { name: "Point on page", exact: true }).click();
	await pairPreview(page, terminal);
	const note = "Check the morning count.";
	await addElementPin(page, preview, "Station inbound 55", note);
	await target.scrollIntoViewIfNeeded();
	await expect(target).toBeInViewport();
	const marker = page.getByRole("button", { name: /^Show comment on Station inbound 55/u });
	await expect(marker).toBeVisible();
	await marker.click();
	const locate = page
		.getByRole("listitem")
		.filter({ hasText: note })
		.getByRole("button", { name: "Locate Station inbound 55" });
	await expect(locate).toBeFocused();
	await summary.press("Enter");
	await expect(target).toBeHidden();
	await expect(marker).toBeHidden();
	await locate.click();
	await expect(target).toBeInViewport();
	await expect(marker).toBeFocused();
	await expect(marker).toBeInViewport();
	const other = preview.getByText("Canal eastbound 38");
	await expect(other).toBeAttached();
	await expect(other).toBeHidden();
	await closeReview(page);
	await terminal.quit();
});

async function holdPickSelectionStream(page: Readonly<Pick<Page, "addInitScript">>): Promise<void> {
	await page.addInitScript(() => {
		if (parent !== document.defaultView) {
			return;
		}
		const held: MessageEvent<unknown>[] = [];
		addEventListener(
			"message",
			(event) => {
				const { dataset } = document.documentElement;
				const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
				if (!event.isTrusted || dataset["holdSelect"] !== "yes" || event.source !== frame?.contentWindow) {
					return;
				}
				const data: unknown = event.data;
				if (typeof data !== "object" || data === null || !("kind" in data)) {
					return;
				}
				if (held.length === 0 && data.kind !== "select") {
					return;
				}
				// Preserve message order, including acknowledgements behind the first held selection.
				event.stopImmediatePropagation();
				held.push(new MessageEvent("message", { data, origin: event.origin, source: event.source }));
				if ("revision" in data && typeof data.revision === "number") {
					if (data.kind === "select") {
						dataset[dataset["staleRevision"] === undefined ? "staleRevision" : "freshRevision"] = String(data.revision);
					} else if (data.kind === "pick-viewport-ack") {
						dataset["heldRevisionAck"] = String(data.revision);
					}
				}
			},
			true,
		);
		addEventListener("release-select-stream", () => {
			delete document.documentElement.dataset["holdSelect"];
			for (const message of held.splice(0)) {
				dispatchEvent(message);
			}
		});
	});
}

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`clips pin groups to the outer viewport and locates the saved point in ${tuiMode} Pi`, async ({
		page,
		context,
	}) => {
		await holdFrameGeometry(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-outer-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const heading = frame.contentFrame().getByRole("heading", { name: "First target", exact: true });
		await frame.evaluate((node) => {
			node.style.height = "420px";
		});
		const composer = page.getByRole("region", { name: "Selected detail" });
		const addPin = async (offsetY: number, comment: string) => {
			await pick.click();
			await expect(heading).toBeFocused();
			await heading.click({ position: { x: 70, y: offsetY } });
			await composer.getByRole("textbox").fill(comment);
			await composer.getByRole("button", { name: "Keep private" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		};
		await addPin(24, "Lower point");
		await addPin(6, "Upper point");
		const group = page.getByRole("button", { name: /^Show 2 overlapping pin comments/u });
		await frame.scrollIntoViewIfNeeded();
		await expect(group).toHaveText("2");
		await page.setViewportSize({ width: 800, height: 240 });
		const before = await heading.boundingBox();
		assert.ok(before);
		await page.evaluate((top) => {
			window.scrollBy(0, top + 15 - innerHeight);
		}, before.y);
		const [target, partial] = await Promise.all([heading.boundingBox(), frame.boundingBox()]);
		assert.ok(target && partial);
		expect(partial.y).toBeGreaterThan(0);
		expect(partial.y + partial.height).toBeGreaterThan(240);
		expect(target.y + 6).toBeLessThan(240);
		expect(target.y + 24).toBeGreaterThan(240);
		const single = page.getByRole("button", { name: /^Show comment on First target/u });
		await expect(single).toHaveText("1");
		await expect(single).toBeInViewport();
		await expect(group).toBeHidden();
		await page.setViewportSize({ width: 800, height: 270 });
		await expect(group).toHaveText("2");
		await page.setViewportSize({ width: 800, height: 240 });
		await expect(single).toHaveText("1");
		await page.evaluate(() => {
			window.scrollBy(0, 32);
		});
		await expect(group).toHaveText("2");
		await group.click();
		const upper = page
			.getByRole("listitem")
			.filter({ hasText: "Upper point" })
			.getByRole("button", { name: /^Locate /u });
		const lower = page
			.getByRole("listitem")
			.filter({ hasText: "Lower point" })
			.getByRole("button", { name: /^Locate /u });
		await expect(upper).toBeFocused();
		const showFrameBottom = async () => {
			await lower.focus();
			await frame.evaluate((node) => {
				window.scrollBy(0, node.getBoundingClientRect().bottom - innerHeight + 12);
			});
			await expect(group).toBeHidden();
			const hidden = await heading.boundingBox();
			assert.ok(hidden);
			expect(hidden.y + 24).toBeLessThan(0);
			await expect(lower).toBeFocused();
		};
		await showFrameBottom();
		await page.keyboard.press("Enter");
		await expect(group).toBeFocused();
		await expect(group).toBeInViewport();
		const located = await heading.boundingBox();
		assert.ok(located);
		expect(located.y + 24).toBeGreaterThan(0);
		expect(located.y + 24).toBeLessThan(240);

		await showFrameBottom();
		const scrollBeforeLocate = await page.evaluate(() => {
			const control = document.querySelector<HTMLButtonElement>("#pick-element");
			const rendition = document.querySelector("#rendition-viewport iframe");
			if (control === null || !(rendition instanceof HTMLIFrameElement)) {
				throw new Error("Missing review controls");
			}
			// The Locate button's handler runs before this click bubbles; the frame replies in a later task.
			document.addEventListener(
				"click",
				() => {
					control.focus({ preventScroll: true });
					const listener = new AbortController();
					addEventListener(
						"message",
						(event) => {
							const data: unknown = event.data;
							if (
								event.source !== rendition.contentWindow ||
								typeof data !== "object" ||
								data === null ||
								!("kind" in data) ||
								data.kind !== "geometry"
							) {
								return;
							}
							listener.abort();
							document.documentElement.dataset["locateGeometry"] = "received";
						},
						{ signal: listener.signal },
					);
				},
				{ once: true },
			);
			return window.scrollY;
		});
		await page.keyboard.press("Enter");
		await expect(page.locator("html")).toHaveAttribute("data-locate-geometry", "received");
		await expect(pick).toBeFocused();
		expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeLocate);
		await expect(group).toBeHidden();

		const cdp = await context.newCDPSession(page);
		await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
		await page.bringToFront();
		await showFrameBottom();
		const root = page.locator("html");
		await root.evaluate((node) => {
			node.dataset["frameMessage"] = "hold";
		});
		await page.keyboard.press("Enter");
		await expect(root).toHaveAttribute("data-message-pending", "");
		const backgroundScroll = await page.evaluate(() => scrollY);
		// Exercise live tab focus even when Locate has not received its element blur notification.
		await lower.evaluate((node) => {
			node.addEventListener(
				"blur",
				(event) => {
					event.stopImmediatePropagation();
				},
				{ capture: true, once: true },
			);
		});
		const foreground = await context.newPage();
		try {
			await foreground.bringToFront();
			await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
			expect(await lower.evaluate((node) => document.activeElement === node)).toBe(true);
			await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
			expect.soft(await page.evaluate(() => scrollY)).toBe(backgroundScroll);
			expect.soft(await lower.evaluate((node) => document.activeElement === node)).toBe(true);
			await expect.soft(group).toBeHidden();
		} finally {
			await foreground.close();
			await page.bringToFront();
		}
		await page.setViewportSize({ width: 800, height: 600 });
		await page.getByRole("button", { name: "Disconnect comments" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		await terminal.quit();
	});

	test(`retargets stationary hover when the full frame translates in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-hover-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await frame.evaluate((node) => {
			node.style.height = "230px";
			document.body.style.paddingBottom = "100vh";
		});
		await pick.click();
		await frame.evaluate((node) => {
			window.scrollBy(0, node.getBoundingClientRect().top - 150);
		});
		const preview = frame.contentFrame();
		const heading = preview.getByRole("heading", { name: "Demo report" });
		await expect(heading).toBeFocused();
		const disclosure = preview.getByText("Quarterly breakdown", { exact: true });
		const box = await disclosure.boundingBox();
		assert.ok(box);
		const hover = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
		const status = page.getByRole("status", { name: "Element picker" });
		await page.mouse.move(hover.x, hover.y);
		await expect(status).toHaveText("Keyboard: Demo report · Pointer: Quarterly breakdown");
		await expect(frame).toBeInViewport({ ratio: 1 });
		const innerScroll = await heading.evaluate(() => scrollY);
		await disclosure.evaluate(() => {
			const barrier = new AbortController();
			addEventListener(
				"message",
				(event) => {
					const data: unknown = event.data;
					if (
						event.source !== parent ||
						typeof data !== "object" ||
						data === null ||
						!("kind" in data) ||
						data.kind !== "pick-viewport"
					) {
						return;
					}
					barrier.abort();
					requestAnimationFrame(() => {
						document.documentElement.dataset["hoverUpdated"] = "true";
					});
				},
				{ signal: barrier.signal },
			);
		});
		await page.evaluate(() => {
			window.scrollBy(0, 2);
		});
		await expect(preview.locator("html")).toHaveAttribute("data-hover-updated", "true");
		await expect.soft(status).toHaveText("Keyboard: Demo report · Pointer: Quarterly breakdown");
		await expect.soft(disclosure).toHaveCSS("outline-style", "dashed");
		const delta = Math.ceil(box.height);
		const expectedY = await page.evaluate((amount) => {
			const expected = scrollY + amount;
			window.scrollBy(0, amount);
			return expected;
		}, delta);
		await expect(frame).toBeInViewport({ ratio: 1 });
		const [afterFrame, afterTarget] = await Promise.all([frame.boundingBox(), disclosure.boundingBox()]);
		assert.ok(afterFrame && afterTarget);
		expect(hover.y).toBeGreaterThan(afterTarget.y + afterTarget.height);
		expect(hover.y).toBeLessThan(afterFrame.y + afterFrame.height);
		await expect.soft(status).not.toContainText("Pointer: Quarterly breakdown");
		await expect.soft(heading).toHaveCSS("outline-style", "solid");
		expect(await page.evaluate(() => scrollY)).toBe(expectedY);
		expect(await heading.evaluate(() => scrollY)).toBe(innerScroll);
		await closeReview(page);
		await terminal.quit();
	});

	test(`uses the visible portion of a tall frame for keyboard picking in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-tall-frame-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 700, height: 280 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const preview = frame.contentFrame();
		const first = preview.getByRole("heading", { name: "First target" });
		const q1 = preview.getByRole("heading", { name: "Q1" });
		const nextLabel = "Next target with a wide heading for the regional sales chart";
		const next = preview.getByRole("heading", { name: nextLabel });
		await expect(pick).toBeEnabled();
		await frame.evaluate((node) => {
			node.style.height = "1500px";
		});
		await expect.poll(() => q1.evaluate(() => window.innerHeight)).toBe(1500);
		const innerTop = await q1.evaluate((node) => {
			window.scrollTo({ top: 0, behavior: "instant" });
			return node.getBoundingClientRect().top;
		});
		await frame.evaluate((node, top) => {
			window.scrollBy({ top: node.getBoundingClientRect().top + node.clientTop + top + 10, behavior: "instant" });
		}, innerTop);
		await expect(first).not.toBeInViewport();
		await expect(q1).toBeInViewport();
		await pick.evaluate((node) => {
			node.focus({ preventScroll: true });
		});
		await page.keyboard.press("Enter");
		await expect(q1).toHaveJSProperty("tabIndex", 0);
		await expect.soft(q1).toBeFocused();
		const initial = await page.evaluate(() => window.scrollY);
		const nextBounds = await next.boundingBox();
		assert.ok(nextBounds);
		const hoverAt = nextBounds.y + nextBounds.height / 2;
		expect(hoverAt).toBeGreaterThan(0);
		expect(hoverAt).toBeLessThan(280);
		await page.mouse.move(nextBounds.x + 20, hoverAt);
		const status = page.getByRole("status", { name: "Element picker" });
		await expect.soft(status).toHaveText(`Keyboard: Q1 · Pointer: ${nextLabel}`);
		await expect.soft(q1).toHaveCSS("outline-style", "solid");
		await expect.soft(next).toHaveCSS("outline-style", "dashed");
		expect(await page.evaluate(() => window.scrollY)).toBe(initial);
		const selected = await q1.evaluate((node) => {
			const { top, height } = node.getBoundingClientRect();
			return { top, height };
		});
		const frameTop = await frame.evaluate((node) => node.getBoundingClientRect().top + node.clientTop);
		const selectedTop = frameTop + selected.top;
		expect(selectedTop).toBeLessThan(0);
		await page.keyboard.press("Enter");
		await expect(page.getByRole("region", { name: "Selected detail" })).toContainText("Q1");
		await page.getByRole("textbox", { name: "Comment on this detail" }).fill("Visible part of Q1");
		const add = page.waitForRequest((request) => isCommentAction(request, "add"));
		await page.getByRole("button", { name: "Keep private" }).click();
		const request = await add;
		const pin: unknown = JSON.parse(new URLSearchParams(request.postData() ?? "").get("pin") ?? "null");
		assert.ok(typeof pin === "object" && pin && "position" in pin);
		const { position } = pin;
		assert.ok(typeof position === "object" && position && "y" in position && typeof position.y === "number");
		const bottom = selectedTop + selected.height;
		expect(selectedTop + selected.height * position.y).toBeCloseTo(bottom / 2, 0);
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		await closeReview(page);
		await terminal.quit();
	});

	for (const [movement, admits] of [
		["clips the target with an update in flight", false],
		["coalesces back to the same geometry", true],
	] as const) {
		test(`uses the geometry at receipt when movement ${movement} in ${tuiMode} Pi`, async ({ page }) => {
			await page.addInitScript(() => {
				if (parent === document.defaultView) {
					addEventListener("message", (event) => {
						const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
						if (event.source === frame?.contentWindow && event.data === "test-pick-dispatched") {
							document.documentElement.dataset["pickDispatched"] = "";
						}
					});
					return;
				}
				const held: { clip?: MessageEvent<unknown> } = {};
				addEventListener(
					"message",
					(event) => {
						const data: unknown = event.data;
						const { dataset } = document.documentElement;
						if (
							event.isTrusted &&
							event.source === parent &&
							dataset["holdClip"] === "yes" &&
							typeof data === "object" &&
							data !== null &&
							"kind" in data &&
							data.kind === "pick-viewport"
						) {
							event.stopImmediatePropagation();
							held.clip = new MessageEvent("message", { data, source: event.source, origin: event.origin });
							dataset["clipHeld"] = "";
						}
					},
					true,
				);
				addEventListener("release-clip", () => {
					delete document.documentElement.dataset["holdClip"];
					if (held.clip) {
						dispatchEvent(held.clip);
					}
				});
				addEventListener(
					"keydown",
					(event) => {
						if (event.isTrusted && event.key === "Enter") {
							requestAnimationFrame(() => {
								parent.postMessage("test-pick-dispatched", "*");
							});
						}
					},
					true,
				);
			});
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-stale-clip-"));
			await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await page.setViewportSize({ width: 650, height: 320 });
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Point on page", exact: true });
			await pick.click();
			await pairPreview(page, terminal);
			const frame = page.getByTitle("Limited source-derived preview", { exact: true });
			await frame.evaluate((node) => {
				node.style.height = "900px";
			});
			const preview = frame.contentFrame();
			const first = preview.getByRole("heading", { name: "First target" });
			await pick.click();
			await expect(first).toBeFocused();
			const status = page.getByRole("status", { name: "Element picker" });
			await expect(status).toHaveText("Keyboard: First target");
			const inside = preview.locator("html");
			await inside.evaluate((node) => {
				node.dataset["holdClip"] = "yes";
			});
			if (admits) {
				const bounds = await first.boundingBox();
				assert.ok(bounds);
				const moved = await frame.evaluate((node) => {
					const events = new AbortController();
					const { promise, resolve } = Promise.withResolvers<{
						before: number;
						away: number;
						back: number;
						scrolls: number;
					}>();
					const before = node.getBoundingClientRect().top;
					let scrolls = 0;
					addEventListener(
						"scroll",
						(event) => {
							if (event.isTrusted) {
								scrolls++;
							}
						},
						{ signal: events.signal },
					);
					const start = scrollY;
					window.scrollBy(0, 180);
					const away = node.getBoundingClientRect().top;
					window.scrollTo(0, start);
					const back = node.getBoundingClientRect().top;
					requestAnimationFrame(() => {
						events.abort();
						resolve({ before, away, back, scrolls });
					});
					return promise;
				});
				expect(moved).toStrictEqual({ before: moved.before, away: moved.before - 180, back: moved.before, scrolls: 1 });
				expect(await first.boundingBox()).toStrictEqual(bounds);
			} else {
				await page.evaluate(() => {
					window.scrollBy(0, 180);
				});
				await expect(inside).toHaveAttribute("data-clip-held", "");
				await expect(first).not.toBeInViewport();
			}
			await expect(first).toBeFocused();
			await expect(status).toHaveText("Keyboard: First target");
			await page.keyboard.press("Enter");
			await expect(page.locator("html")).toHaveAttribute("data-pick-dispatched", "");
			const composer = page.getByRole("region", { name: "Selected detail" });
			if (admits) {
				await expect(composer, "the returned geometry must accept the existing proposal").toContainText("First target");
				await expect(composer.getByRole("textbox")).toBeFocused();
			} else {
				await expect(status).toContainText("Select the element again when it’s visible in the preview.");
				await expect(pick).toHaveAttribute("aria-pressed", "true");
				await expect(composer).toBeHidden();
			}
			await inside.evaluate(() => dispatchEvent(new Event("release-clip")));
			await page.getByRole("button", { name: "Disconnect comments" }).press("Enter");
			await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
			await terminal.quit();
		});
	}

	test.describe("Pick with a held outer geometry update", () => {
		test.use({ hasTouch: true });
		for (const [change, input, viewportHeight = 320] of [
			["resized frame", "Enter"],
			["resized frame", "click"],
			["resized frame", "tap"],
			["same-size outer scroll", "click"],
			["same-size outer scroll", "tap"],
			["restored frame", "Enter"],
			["restored frame", "Escape"],
			["restored frame in a short viewport", "Escape", 128],
			["restored frame in a short viewport", "Escape", 96],
			["pinch-zoomed visual viewport", "Enter", 384],
			["pinch-zoomed narrow visual viewport", "Enter", 192],
			["inner reveal", "Enter"],
			["inner reveal after focus leaves the target", "Enter"],
			["changed acknowledged geometry", "Enter"],
			["acknowledged empty clip", "Enter"],
			["native pointer motion during same-size translation", "click"],
		] as const) {
			const scenario = viewportHeight === 320 ? change : `${change} (${viewportHeight}px tall)`;
			test(`handles Pick geometry after ${scenario} with ${input} in ${tuiMode} Pi`, async ({ page, context }) => {
				await page.addInitScript(() => {
					if (parent === document.defaultView) {
						const messages: object[] = [];
						const held: { advisory?: MessageEvent<unknown> } = {};
						addEventListener(
							"message",
							(event) => {
								const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
								if (!event.isTrusted || event.source !== frame?.contentWindow) {
									return;
								}
								const data: unknown = event.data;
								const { dataset } = document.documentElement;
								if (typeof data === "string" && data.startsWith("test-pick-")) {
									dataset["pickMessages"] = JSON.stringify(messages.splice(0));
									dataset["pickProcessed"] = data;
								} else if (typeof data === "object" && data !== null && "kind" in data) {
									if (data.kind === "pick-viewport-ack" && "revision" in data) {
										dataset["appliedRevision"] = String(data.revision);
									} else if (data.kind === "pick-geometry-unavailable" || data.kind === "select") {
										messages.push(data);
										if (data.kind === "pick-geometry-unavailable" && dataset["holdAdvisory"] === "yes") {
											event.stopImmediatePropagation();
											held.advisory = new MessageEvent("message", { data, source: event.source, origin: event.origin });
										}
									}
								}
							},
							true,
						);
						addEventListener("release-pick-advisory", () => {
							delete document.documentElement.dataset["holdAdvisory"];
							if (held.advisory) {
								dispatchEvent(held.advisory);
								delete held.advisory;
							}
						});
						return;
					}
					const held: { clip?: MessageEvent<unknown> } = {};
					addEventListener(
						"message",
						(event) => {
							const data: unknown = event.data;
							const { dataset } = document.documentElement;
							if (
								event.source === parent &&
								dataset["holdClip"] === "yes" &&
								typeof data === "object" &&
								data !== null &&
								"kind" in data &&
								data.kind === "pick-viewport" &&
								"revision" in data
							) {
								event.stopImmediatePropagation();
								held.clip = new MessageEvent("message", { data, source: event.source, origin: event.origin });
								dataset["clipHeld"] = String(data.revision);
								dataset["clipEmpty"] = String("clip" in data && data.clip === "outside");
							}
						},
						true,
					);
					addEventListener("release-clip", () => {
						delete document.documentElement.dataset["holdClip"];
						if (held.clip) {
							dispatchEvent(held.clip);
							delete held.clip;
						}
					});
					for (const type of ["keydown", "click", "pointermove"]) {
						addEventListener(
							type,
							(event) => {
								const { dataset } = document.documentElement;
								if (
									!event.isTrusted ||
									dataset["trackPickInput"] !== type ||
									(event instanceof KeyboardEvent && event.key !== "Enter")
								) {
									return;
								}
								delete dataset["trackPickInput"];
								const mark = () => {
									parent.postMessage(`test-pick-${type}`, "*");
								};
								if (event instanceof PointerEvent && type === "pointermove") {
									const { clientX, clientY, target } = event;
									const hit = target instanceof Element ? target.closest<HTMLElement>("[data-review-node]") : undefined;
									dataset["pickPointer"] = JSON.stringify([clientX, clientY, hit?.dataset["reviewNode"]]);
									// This listener runs first, so wait past the bridge's outline callback.
									requestAnimationFrame(() => {
										requestAnimationFrame(mark);
									});
								} else {
									// Post from a separate task, even when an offscreen frame cannot paint.
									const { port1, port2 } = new MessageChannel();
									port1.addEventListener(
										"message",
										() => {
											port1.close();
											port2.close();
											mark();
										},
										{ once: true },
									);
									port1.start();
									port2.postMessage(type);
								}
							},
							true,
						);
					}
				});
				const shortViewport = change === "restored frame in a short viewport";
				const narrowPinch = change === "pinch-zoomed narrow visual viewport";
				const pinchZoom = change === "pinch-zoomed visual viewport" || narrowPinch;
				const longLabels = shortViewport || pinchZoom;
				const restoresFrame = change === "restored frame" || shortViewport;
				await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-held-clip-"));
				await using terminal = launchPi(tuiMode, scratch.path, longLabels ? "long-pick-labels" : "pin-layout");
				assert.ok(typeof (await terminal.reply("ready")) === "string");
				const defaultWidth = pinchZoom ? 800 : 650;
				const viewportWidth = narrowPinch || restoresFrame ? 320 : defaultWidth;
				await page.setViewportSize({ width: viewportWidth, height: viewportHeight });
				await openPreview(page, terminal);
				const pick = page.getByRole("button", { name: "Point on page", exact: true });
				await pick.click();
				await pairPreview(page, terminal);
				const frame = page.getByTitle("Limited source-derived preview", { exact: true });
				const preview = frame.contentFrame();
				const first = preview.getByRole("heading", {
					name: longLabels ? /^Market movement matrix:/u : "First target",
				});
				const inside = preview.locator("html");
				const status = page.getByRole("status", { name: "Element picker" });
				const root = page.locator("html");
				const resizes = change === "resized frame" || restoresFrame;
				const empty = change === "acknowledged empty clip";
				const setHeight = (height: number) =>
					frame.evaluate((node, value) => {
						node.style.height = `${value}px`;
					}, height);
				if (empty || change === "native pointer motion during same-size translation") {
					await frame.evaluate(() => {
						document.body.style.paddingBottom = "100vh";
					});
				}
				const initialHeight = resizes ? 900 : 1400;
				await setHeight(empty ? 230 : initialHeight);
				if (longLabels) {
					await preview.getByRole("heading").evaluateAll((headings) => {
						for (const heading of headings) {
							if (heading instanceof HTMLElement) {
								Object.assign(heading.style, { margin: 0, whiteSpace: "nowrap", overflow: "hidden" });
							}
						}
					});
				}
				const keyboardText = `Keyboard: ${await first.textContent()}`;
				await pick.click();
				await expect(first).toBeFocused();
				await expect(status).toHaveText(keyboardText);
				await expect(root).toHaveAttribute("data-applied-revision", /^\d+$/u);
				const appliedRevision = Number(await root.getAttribute("data-applied-revision"));
				const authorityRequests: string[] = [];
				page.on("request", (request) => {
					if (isCommentAction(request, "check")) {
						authorityRequests.push("check");
					}
				});
				const retry = "Select the element again when it’s visible in the preview.";
				const composer = page.getByRole("region", { name: "Selected detail" });
				const expectAdvisoryOnly = async () => {
					await expect(pick).toHaveAttribute("aria-pressed", "true");
					await expect(composer).toBeHidden();
					expect(authorityRequests).toStrictEqual([]);
				};
				const pickMessages = async (type: "keydown" | "click" | "pointermove", dispatch: () => Promise<void>) => {
					await root.evaluate((node) => {
						delete node.dataset["pickProcessed"];
					});
					await inside.evaluate((node, eventType) => {
						node.dataset["trackPickInput"] = eventType;
					}, type);
					await dispatch();
					await expect(root).toHaveAttribute("data-pick-processed", `test-pick-${type}`);
					const observed: unknown = JSON.parse((await root.getAttribute("data-pick-messages")) ?? "null");
					assert.ok(Array.isArray(observed));
					return observed as readonly { readonly kind: string }[];
				};
				const usesFirst = empty || resizes || pinchZoom;
				const target = usesFirst ? first : preview.getByRole("heading", { name: "Q1", exact: true });
				const nodeId = await target.getAttribute("data-review-node");
				const expectFreshSelection = async (
					type: "keydown" | "click",
					dispatch: () => Promise<void>,
					revision: number,
				) => {
					const selected = await pickMessages(type, dispatch);
					expect(selected).toStrictEqual([expect.objectContaining({ kind: "select", nodeId, revision })]);
					await expect(composer).toContainText(usesFirst ? "First target" : "Q1");
					await expect(composer.getByRole("textbox")).toBeFocused();
					await expect(page.locator("#element-picker-status")).toBeEmpty();
					expect(authorityRequests).toStrictEqual(["check"]);
					await closeReview(page);
					await terminal.quit();
				};
				const advisory = (revision: number) => ({
					kind: "pick-geometry-unavailable",
					navigation: expect.any(String),
					version: expect.any(String),
					channel: expect.any(String),
					pick: expect.any(Number),
					nodeId,
					inputAt: expect.any(Number),
					revision,
				});
				const outer = () =>
					frame.evaluate((node) => {
						const { x, y } = node.getBoundingClientRect();
						return {
							x,
							y,
							width: node.clientWidth,
							height: node.clientHeight,
							top: y + node.clientTop,
							viewportBottom: document.documentElement.clientHeight,
						};
					});
				const before = await outer();
				const enter = () => page.keyboard.press("Enter");
				const holdClip = () =>
					inside.evaluate((node) => {
						node.dataset["holdClip"] = "yes";
						delete node.dataset["clipHeld"];
					});
				const presentation = async () => ({
					frame: await outer(),
					shell: await frame.evaluate((node) => ({
						scroll: [scrollX, scrollY],
						documentSize: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
						frameFocused: document.activeElement === node,
					})),
					rendition: await target.evaluate((node) => ({
						scroll: [scrollX, scrollY],
						targetFocused: document.activeElement === node,
					})),
				});
				const statusFit = (statusText?: string) =>
					status.evaluate((node, text) => {
						const box = node.getBoundingClientRect();
						const { clientWidth, clientHeight } = document.documentElement;
						const left = window.visualViewport?.offsetLeft ?? 0;
						const top = window.visualViewport?.offsetTop ?? 0;
						const right = Math.min(clientWidth, left + (window.visualViewport?.width ?? clientWidth));
						const bottom = Math.min(clientHeight, top + (window.visualViewport?.height ?? clientHeight));
						const range = document.createRange();
						let textBox = box;
						if (text === undefined) {
							range.selectNodeContents(node);
						} else {
							const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
							for (let entry = walker.nextNode(); entry !== null; entry = walker.nextNode()) {
								const offset = entry.textContent?.indexOf(text) ?? -1;
								if (offset < 0) {
									continue;
								}
								range.setStart(entry, offset);
								range.setEnd(entry, offset + text.length);
								textBox = entry.parentElement?.getBoundingClientRect() ?? box;
								break;
							}
						}
						const lines = [...range.getClientRects()];
						return {
							statusFits: box.top >= top && box.left >= left && box.bottom <= bottom && box.right <= right,
							textFits:
								lines.length > 0 &&
								lines.every(
									(line) =>
										line.top >= Math.max(top, box.top, textBox.top) &&
										line.left >= Math.max(left, box.left, textBox.left) &&
										line.bottom <= Math.min(bottom, box.bottom, textBox.bottom) &&
										line.right <= Math.min(right, box.right, textBox.right),
								),
							wraps: new Set(lines.map(({ top: lineTop }) => lineTop)).size > 1,
							frameHit:
								document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) ===
								document.querySelector("#rendition-viewport iframe"),
						};
					}, statusText);
				const expectedFit = { statusFits: true, textFits: true, wraps: true, frameHit: true };
				if (pinchZoom) {
					const expectCompactStatus = async (hasKeyboardLabel: boolean) => {
						const snapshot = await status.ariaSnapshot();
						expect(snapshot.split(retry)).toHaveLength(2);
						if (hasKeyboardLabel) {
							expect(snapshot).toContain(keyboardText);
						}
						expect(snapshot).not.toContain("Select again");
						const compactStatus = await status.evaluate((node, fullText) => {
							const width = document.documentElement.clientWidth;
							const height = document.documentElement.clientHeight;
							const viewport = window.visualViewport;
							const left = viewport?.offsetLeft ?? 0;
							const top = viewport?.offsetTop ?? 0;
							const right = Math.min(width, left + (viewport?.width ?? width));
							const bottom = Math.min(height, top + (viewport?.height ?? height));
							const bounded = (box: DOMRectReadOnly) =>
								box.left >= left && box.top >= top && box.right <= right && box.bottom <= bottom;
							const compact = node.querySelector('[aria-hidden="true"]');
							const box = compact?.getBoundingClientRect();
							const textRuns = [...node.querySelectorAll("span")].map((span) => {
								const { width: spanWidth, height: spanHeight } = span.getBoundingClientRect();
								return {
									text: span.textContent,
									clipped: spanWidth === 0 && spanHeight === 0 && getComputedStyle(span).overflow === "clip",
								};
							});
							return {
								clippedToViewport: bounded(node.getBoundingClientRect()) && getComputedStyle(node).overflow === "clip",
								compactText: compact ? getComputedStyle(compact, "::before").content : undefined,
								compactFits: box !== undefined && box.width > 0 && box.height > 0 && bounded(box),
								fullTextHiddenVisually: textRuns.some(({ text, clipped }) => text === fullText && clipped),
								labelsHiddenVisually: textRuns
									.filter(({ text }) => text?.startsWith(" · "))
									.every(({ clipped }) => clipped),
							};
						}, retry);
						const fit = await statusFit(retry);
						expect
							.soft(compactStatus, `the narrow status needs bounded compact guidance; full text fit: ${fit.textFits}`)
							.toStrictEqual({
								clippedToViewport: true,
								compactText: '"Select again"',
								compactFits: true,
								fullTextHiddenVisually: true,
								labelsHiddenVisually: true,
							});
						expect(fit.frameHit).toBe(true);
					};
					const cdp = await context.newCDPSession(page);
					const visualBounds = () =>
						root.evaluate((node) => {
							const viewport = window.visualViewport;
							if (viewport === null) {
								throw new Error("Expected Chromium's visual viewport.");
							}
							const { offsetLeft: left, offsetTop: top, width, height, scale } = viewport;
							return { left, top, width, height, scale, layout: [node.clientWidth, node.clientHeight] };
						});
					await root.evaluate((node) => {
						for (const [type, key] of [
							["resize", "visualResize"],
							["scroll", "visualScroll"],
						] as const) {
							window.visualViewport?.addEventListener(type, () => {
								node.dataset[key] = "yes";
							});
						}
					});
					const unzoomed = {
						left: 0,
						top: 0,
						width: viewportWidth,
						height: viewportHeight,
						scale: 1,
						layout: [viewportWidth, viewportHeight],
					};
					expect(await visualBounds()).toStrictEqual(unzoomed);
					await holdClip();
					await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 3 });
					await cdp.send("Input.synthesizeScrollGesture", {
						x: 20,
						y: 20,
						xDistance: -146,
						yDistance: -73,
						gestureSourceType: "mouse",
						preventFling: true,
					});
					await expect(root).toHaveAttribute("data-visual-resize", "yes");
					await expect(root).toHaveAttribute("data-visual-scroll", "yes");
					await expect(inside).toHaveAttribute("data-clip-held", /^\d+$/u);
					await expect(root).toHaveAttribute("data-applied-revision", String(appliedRevision));
					const zoomed = await visualBounds();
					expect(zoomed).toStrictEqual({
						left: expect.any(Number),
						top: expect.any(Number),
						width: expect.closeTo(viewportWidth / 3),
						height: expect.closeTo(viewportHeight / 3, 4),
						scale: expect.closeTo(3, 6),
						layout: unzoomed.layout,
					});
					expect(zoomed.left).toBeGreaterThan(0);
					expect(zoomed.top).toBeGreaterThan(0);
					expect(zoomed.left + zoomed.width).toBeLessThan(viewportWidth);
					expect(zoomed.top + zoomed.height).toBeLessThanOrEqual(viewportHeight);
					const beforeAdvisory = await presentation();
					expect(beforeAdvisory.shell.frameFocused).toBe(true);
					expect(beforeAdvisory.rendition.targetFocused).toBe(true);
					expect(await pickMessages("keydown", enter)).toStrictEqual([
						expect.objectContaining({ kind: "select", nodeId, revision: appliedRevision }),
					]);
					await expect(status).toHaveText(`${retry} · ${keyboardText}`);
					await expect(status).toBeVisible();
					expect(await status.ariaSnapshot()).toContain(keyboardText);
					if (narrowPinch) {
						await expectCompactStatus(true);
					} else {
						expect
							.soft(
								await statusFit(retry),
								`the advisory should fit inside the pinch-zoomed bounds ${JSON.stringify(zoomed)}`,
							)
							.toStrictEqual(expectedFit);
					}
					expect(await presentation()).toStrictEqual(beforeAdvisory);
					expect(await visualBounds()).toStrictEqual(zoomed);
					await expectAdvisoryOnly();
					await inside.evaluate(() => dispatchEvent(new Event("release-clip")));
					await expect(root).not.toHaveAttribute("data-applied-revision", String(appliedRevision));
					const zoomRevision = Number(await root.getAttribute("data-applied-revision"));
					await root.evaluate((node) => {
						delete node.dataset["visualScroll"];
					});
					await cdp.send("Input.synthesizeScrollGesture", {
						x: narrowPinch ? Math.floor(zoomed.width / 2) : 150,
						y: narrowPinch ? Math.floor(zoomed.height / 2) : 90,
						xDistance: -25,
						yDistance: 0,
						speed: 1000,
						gestureSourceType: "mouse",
						preventFling: true,
					});
					await expect(root).toHaveAttribute("data-visual-scroll", "yes");
					await expect(root).not.toHaveAttribute("data-applied-revision", String(zoomRevision));
					const panned = await visualBounds();
					expect(panned).toStrictEqual({ ...zoomed, left: expect.any(Number) });
					expect(panned.left - zoomed.left).toBeGreaterThan(16);
					await expect(status).toContainText(retry);
					if (narrowPinch) {
						await expectCompactStatus(false);
					} else {
						expect
							.soft(
								await statusFit(retry),
								`the active advisory should follow the panned bounds ${JSON.stringify(panned)}`,
							)
							.toStrictEqual(expectedFit);
					}
					await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
					await expect.poll(visualBounds).toStrictEqual(unzoomed);
					const restoredText = narrowPinch ? retry : keyboardText;
					const restoredFitMessage = narrowPinch
						? "the full advisory should fit after zoom resets"
						: "the long label should wrap and fit below the advisory";
					await expect.poll(() => statusFit(restoredText), { message: restoredFitMessage }).toStrictEqual(expectedFit);
					await expectAdvisoryOnly();
					await page.keyboard.press("Escape");
					await expect(pick).toHaveAttribute("aria-pressed", "false");
					await expect(page.locator("#element-picker-status")).toBeEmpty();
					await cdp.detach();
					await closeReview(page);
					await terminal.quit();
					return;
				}
				if (empty) {
					await holdClip();
					const start = await frame.evaluate((node) => {
						const beforeScroll = scrollY;
						window.scrollBy({ top: node.getBoundingClientRect().bottom + 10, behavior: "instant" });
						return beforeScroll;
					});
					await expect(inside).toHaveAttribute("data-clip-held", /^\d+$/u);
					await expect(inside).toHaveAttribute("data-clip-empty", "true");
					const emptyRevision = Number(await inside.getAttribute("data-clip-held"));
					expect(emptyRevision).toBeGreaterThan(appliedRevision);
					await expect(root).toHaveAttribute("data-applied-revision", String(appliedRevision));
					await inside.evaluate(() => dispatchEvent(new Event("release-clip")));
					await expect(root).toHaveAttribute("data-applied-revision", String(emptyRevision));
					const offscreen = await outer();
					expect(offscreen.top + offscreen.height).toBeLessThan(0);
					await expect(first).toBeFocused();
					expect(
						await first.evaluate((node) => {
							const { top, left, width, height } = node.getBoundingClientRect();
							return document.elementFromPoint(left + width / 2, top + height / 2) === node;
						}),
					).toBe(true);
					const rejected = await pickMessages("keydown", enter);
					await expectAdvisoryOnly();
					await expect(page.locator("#pin-markers button")).toHaveCount(0);
					expect.soft(await status.textContent()).toContain(retry);
					expect.soft(rejected).toStrictEqual([advisory(emptyRevision)]);
					await page.evaluate((top) => {
						window.scrollTo({ top, behavior: "instant" });
					}, start);
					await expect(root).not.toHaveAttribute("data-applied-revision", String(emptyRevision));
					const restoredRevision = Number(await root.getAttribute("data-applied-revision"));
					expect(restoredRevision).toBeGreaterThan(emptyRevision);
					await expect(first).toBeInViewport();
					await expect(status).toContainText("Keyboard: First target");
					expect.soft(await status.textContent()).toBe(`${retry} · Keyboard: First target`);
					await expectFreshSelection("keydown", enter, restoredRevision);
					return;
				}
				if (change === "native pointer motion during same-size translation") {
					const decoyLabel = "Next target with a wide heading for the regional sales chart";
					const decoy = preview.getByRole("heading", { name: decoyLabel });
					const [targetBox, decoyBox] = await Promise.all([target.boundingBox(), decoy.boundingBox()]);
					assert.ok(targetBox && decoyBox);
					const targetCentre = targetBox.y + targetBox.height / 2;
					await page.evaluate((top) => {
						window.scrollBy({ top, behavior: "instant" });
					}, targetCentre - 180);
					await expect(root).not.toHaveAttribute("data-applied-revision", String(appliedRevision));
					const positionedRevision = Number(await root.getAttribute("data-applied-revision"));
					const positioned = await outer();
					const delta = Math.round(decoyBox.y + decoyBox.height / 2 - targetCentre);
					expect(delta).toBeGreaterThan(0);
					await page.mouse.move(0, 0);
					await holdClip();
					await page.evaluate((top) => {
						window.scrollBy({ top, behavior: "instant" });
					}, delta);
					await expect(inside).toHaveAttribute("data-clip-held", /^\d+$/u);
					const newRevision = Number(await inside.getAttribute("data-clip-held"));
					expect(newRevision).toBeGreaterThan(positionedRevision);
					await expect(root).toHaveAttribute("data-applied-revision", String(positionedRevision));
					const translated = await outer();
					expect(translated).toStrictEqual({ ...positioned, y: positioned.y - delta, top: positioned.top - delta });
					await expect(target).toBeInViewport();
					await expect(decoy).toBeInViewport();
					const nativeHit = await target.boundingBox();
					assert.ok(nativeHit);
					const hitX = Math.round(nativeHit.x + nativeHit.width / 2);
					const hitY = Math.round(nativeHit.y + nativeHit.height / 2);
					expect(await pickMessages("pointermove", () => page.mouse.move(hitX, hitY))).toStrictEqual([]);
					const localX = await frame.evaluate(
						(node, shellX) => shellX - node.getBoundingClientRect().left - node.clientLeft,
						hitX,
					);
					const localY = hitY - translated.top;
					const nativePointer: unknown = JSON.parse((await inside.getAttribute("data-pick-pointer")) ?? "null");
					expect(nativePointer).toStrictEqual([localX, localY, nodeId]);
					const decoyId = await decoy.getAttribute("data-review-node");
					expect(
						await inside.evaluate(
							(_, [localHitX, staleHitY]) =>
								document.elementFromPoint(localHitX, staleHitY)?.closest<HTMLElement>("[data-review-node]")?.dataset[
									"reviewNode"
								],
							[localX, localY + delta] as const,
						),
					).toBe(decoyId);
					await inside.evaluate(() => {
						dispatchEvent(new Event("release-clip"));
						requestAnimationFrame(() => {
							parent.postMessage("test-pick-clip-released", "*");
						});
					});
					await expect(root).toHaveAttribute("data-applied-revision", String(newRevision));
					await expect(root).toHaveAttribute("data-pick-processed", "test-pick-clip-released");
					expect(await status.textContent()).not.toContain("Pointer:");
					expect(await target.evaluate((node) => getComputedStyle(node).outlineStyle)).not.toBe("dashed");
					expect(await decoy.evaluate((node) => getComputedStyle(node).outlineStyle)).not.toBe("dashed");
					await expectAdvisoryOnly();
					await expectFreshSelection(
						"click",
						async () => {
							await page.mouse.down();
							await page.mouse.up();
						},
						newRevision,
					);
					return;
				}
				if (resizes) {
					await holdClip();
					expect(await target.evaluate(() => innerHeight)).toBe(900);
					await expect(target).toBeInViewport();
					await setHeight(650);
					expect(await target.evaluate(() => innerHeight)).toBe(650);
				} else {
					const inner = () =>
						target.evaluate((node) => {
							const box = node.getBoundingClientRect();
							return { top: box.top, y: box.top + box.height / 2, x: box.left + box.width / 2 };
						});
					const point = await inner();
					expect(before.top + point.top).toBeGreaterThan(before.viewportBottom);
					expect(point.y).toBeLessThan(before.height);
					expect(
						await target.evaluate(
							(node, { x, y }) => document.elementFromPoint(x, y)?.closest("[data-review-node]") === node,
							point,
						),
					).toBe(true);
					if (input !== "tap") {
						await target.evaluate((node) => {
							node.focus({ preventScroll: true });
						});
						await expect(target).toBeFocused();
						const outside = await pickMessages("keydown", enter);
						expect(outside.map(({ kind }) => kind)).toStrictEqual(["pick-geometry-unavailable"]);
						expect(await outer()).toStrictEqual(before);
						expect.soft(await status.textContent()).toBe(retry);
						await expectAdvisoryOnly();
						if (change !== "same-size outer scroll") {
							let revision = appliedRevision;
							const leavesTarget = change === "inner reveal after focus leaves the target";
							if (leavesTarget || change === "changed acknowledged geometry") {
								await first.evaluate((node) => {
									node.focus({ preventScroll: true });
								});
								await expect(status).toContainText("Keyboard: First target");
								expect.soft(await status.textContent()).toBe(`${retry} · Keyboard: First target`);
							}
							if (change === "changed acknowledged geometry") {
								await page.evaluate(() => {
									window.scrollBy({ top: 15, behavior: "instant" });
								});
								await expect(root).not.toHaveAttribute("data-applied-revision", String(appliedRevision));
								revision = Number(await root.getAttribute("data-applied-revision"));
								expect(revision).toBeGreaterThan(appliedRevision);
								await expect(target).not.toBeInViewport();
								expect.soft(await status.textContent()).toBe(`${retry} · Keyboard: First target`);
								await target.evaluate((node) => {
									node.focus({ preventScroll: true });
								});
							}
							const beforeReveal = await outer();
							await target.evaluate((node) => {
								window.scrollBy({ top: node.getBoundingClientRect().top - 60, behavior: "instant" });
							});
							await expect(target).toBeInViewport();
							if (leavesTarget) {
								await expect(first).toBeFocused();
								await expect(status).not.toContainText("Keyboard: First target");
								expect.soft(await status.textContent()).toBe(retry);
								await target.evaluate((node) => {
									node.focus({ preventScroll: true });
								});
							}
							await expect(status).toContainText("Keyboard: Q1");
							expect.soft(await status.textContent()).toBe(`${retry} · Keyboard: Q1`);
							expect(await outer()).toStrictEqual(beforeReveal);
							await expect(root).toHaveAttribute("data-applied-revision", String(revision));
							await expectAdvisoryOnly();
							expect.soft(outside).toStrictEqual([advisory(appliedRevision)]);
							await expectFreshSelection("keydown", enter, revision);
							return;
						}
					}
					await holdClip();
					await page.evaluate(
						(top) => {
							window.scrollBy({ top, behavior: "instant" });
						},
						before.top + point.y - before.viewportBottom / 2,
					);
					const after = await outer();
					expect({ width: after.width, height: after.height }).toStrictEqual({
						width: before.width,
						height: before.height,
					});
					expect(await inner()).toStrictEqual(point);
					expect(after.top + point.y).toBeGreaterThan(0);
					expect(after.top + point.y).toBeLessThan(after.viewportBottom);
				}
				await expect(inside).toHaveAttribute("data-clip-held", /^\d+$/u);
				const heldRevision = Number(await inside.getAttribute("data-clip-held"));
				expect(heldRevision).toBeGreaterThan(appliedRevision);
				await expect(root).toHaveAttribute("data-applied-revision", String(appliedRevision));
				if (restoresFrame) {
					await expect(target).toBeInViewport();
					await expect(target).toBeFocused();
					await root.evaluate((node) => {
						node.dataset["holdAdvisory"] = "yes";
					});
					const held = await pickMessages("keydown", enter);
					expect(held.map(({ kind }) => kind)).toStrictEqual(["pick-geometry-unavailable"]);
					await setHeight(900);
					expect(await target.evaluate(() => innerHeight)).toBe(900);
					expect(await outer()).toStrictEqual(before);
					await expect(target).toBeInViewport();
					await expect(root).toHaveAttribute("data-applied-revision", String(appliedRevision));
					expect(before.top + before.height).toBeGreaterThan(before.viewportBottom);
					let pointerText = "";
					if (shortViewport) {
						const pointerTarget = preview.getByRole("heading", { name: /^Wholesale week overview:/u });
						await expect(pointerTarget).toBeInViewport();
						const box = await pointerTarget.boundingBox();
						assert.ok(box);
						const viewport = page.viewportSize();
						assert.ok(viewport);
						const hitX = (Math.max(0, box.x) + Math.min(viewport.width, box.x + box.width)) / 2;
						const hitY = (Math.max(0, box.y) + Math.min(viewport.height, box.y + box.height)) / 2;
						expect(await pickMessages("pointermove", () => page.mouse.move(hitX, hitY))).toStrictEqual([]);
						pointerText = `Pointer: ${await pointerTarget.textContent()}`;
						await expect(status).toHaveText(`${keyboardText} · ${pointerText}`);
					}
					const beforeAdvisory = await presentation();
					await root.evaluate(() => dispatchEvent(new Event("release-pick-advisory")));
					await expect(status).toContainText(retry);
					await expect(status).toBeVisible();
					if (pointerText !== "") {
						await expect(status).toHaveText(`${retry} · ${keyboardText} · ${pointerText}`);
						const accessible = await status.ariaSnapshot();
						expect(accessible).toContain(keyboardText);
						expect(accessible).toContain(pointerText);
					}
					expect
						.soft(
							await statusFit(shortViewport ? retry : undefined),
							"the picker status and measured text should fit without intercepting the frame",
						)
						.toStrictEqual(expectedFit);
					expect
						.soft(await presentation(), "rendering the advisory should not change scroll, geometry or focus")
						.toStrictEqual(beforeAdvisory);
					await expectAdvisoryOnly();
					expect.soft(held).toStrictEqual([advisory(appliedRevision)]);
					if (input === "Escape") {
						await page.keyboard.press("Escape");
						await expect(pick).toHaveAttribute("aria-pressed", "false");
						await expect(page.locator("#element-picker-status")).toBeEmpty();
						expect(authorityRequests).toStrictEqual([]);
						await closeReview(page);
						await terminal.quit();
						return;
					}
					await expectFreshSelection("keydown", enter, appliedRevision);
					return;
				}
				if (input === "Enter") {
					const top = await first.evaluate(() => {
						const innerTop = scrollY;
						window.scrollBy({ top: 180, behavior: "instant" });
						return innerTop;
					});
					await expect(first).not.toBeInViewport();
					await expect(first).toBeFocused();
					expect(await pickMessages("keydown", () => page.keyboard.press("Enter"))).toStrictEqual([]);
					expect(await status.textContent()).not.toContain(retry);
					await first.evaluate((_, scrollTop) => {
						window.scrollTo({ top: scrollTop, behavior: "instant" });
					}, top);
				}
				await expect(target).toBeInViewport();
				if (change === "resized frame") {
					await expect(target).toBeFocused();
				}
				const box = await target.boundingBox();
				assert.ok(box);
				const [centreX, centreY] = [box.x + box.width / 2, box.y + box.height / 2];
				if (input === "click") {
					const beforeMove = await status.textContent();
					expect(await pickMessages("pointermove", () => page.mouse.move(centreX, centreY))).toStrictEqual([]);
					const afterMove = await status.textContent();
					expect.soft(afterMove?.includes(retry)).toBe(beforeMove?.includes(retry));
				}
				const select = () => {
					if (input === "Enter") {
						return page.keyboard.press("Enter");
					}
					return input === "click" ? page.mouse.click(centreX, centreY) : page.touchscreen.tap(centreX, centreY);
				};
				const type = input === "Enter" ? "keydown" : "click";
				expect.soft(await pickMessages(type, select)).toStrictEqual([advisory(appliedRevision)]);
				await expectAdvisoryOnly();
				await expect(page.locator("#pin-markers button")).toHaveCount(0);
				expect.soft(await status.textContent()).toContain(retry);
				await inside.evaluate(() => dispatchEvent(new Event("release-clip")));
				await expect(root).toHaveAttribute("data-applied-revision", String(heldRevision));
				await expectFreshSelection(type, select, heldRevision);
			});
		}
	});

	test(`confirms the first of two same-visit Pick inputs in ${tuiMode} Pi`, async ({ page }) => {
		await page.addInitScript(() => {
			const held: MessageEvent<unknown>[] = [];
			const targets = new Set<string>();
			addEventListener(
				"message",
				(event) => {
					const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
					const data: unknown = event.data;
					if (
						!event.isTrusted ||
						event.source !== frame?.contentWindow ||
						typeof data !== "object" ||
						data === null ||
						!("kind" in data) ||
						data.kind !== "select" ||
						!("nodeId" in data) ||
						typeof data.nodeId !== "string"
					) {
						return;
					}
					event.stopImmediatePropagation();
					held.push(new MessageEvent("message", { data, origin: event.origin, source: event.source }));
					targets.add(data.nodeId);
					const { dataset } = document.documentElement;
					dataset["heldSelects"] = String(held.length);
					dataset["heldTargets"] = String(targets.size);
				},
				true,
			);
			addEventListener("release-select-pair", () => {
				// Deliver both real selections in their original order in one task.
				for (const message of held.splice(0)) {
					dispatchEvent(message);
				}
			});
		});
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-first-input-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const first = preview.getByRole("heading", { name: "First target" });
		const second = preview.getByText("Disclosure", { exact: true });
		const root = page.locator("html");
		await expect(first).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(root).toHaveAttribute("data-held-selects", "1");
		await second.evaluate((node) => {
			node.focus({ preventScroll: true });
		});
		await expect(second).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(root).toHaveAttribute("data-held-selects", "2");
		await expect(root).toHaveAttribute("data-held-targets", "2");
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		await root.evaluate(() => dispatchEvent(new Event("release-select-pair")));
		const composer = page.getByRole("region", { name: "Selected detail" });
		await expect(composer).toContainText("First target");
		await expect(composer.getByRole("textbox")).toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`admits a fresh clip proposal immediately after a stale proposal in ${tuiMode} Pi`, async ({ page }) => {
		await holdPickSelectionStream(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-first-eligible-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 650, height: 320 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const preview = frame.contentFrame();
		const first = preview.getByRole("heading", { name: "First target" });
		await frame.evaluate((node) => {
			node.style.height = "1500px";
		});
		await pick.click();
		await expect(first).toBeFocused();
		await expect(page.getByRole("status", { name: "Element picker" })).toHaveText("Keyboard: First target");
		const root = page.locator("html");
		await root.evaluate((node) => {
			node.dataset["holdSelect"] = "yes";
		});
		await page.keyboard.press("Enter");
		await expect(root).toHaveAttribute("data-stale-revision", /^\d+$/u);
		const before = await first.boundingBox();
		assert.ok(before);
		const fresh = preview.getByRole("heading", { name: "Q1", exact: true });
		const freshBox = await fresh.boundingBox();
		assert.ok(freshBox);
		const delta = Math.round(freshBox.y - 70);
		expect(delta).toBeGreaterThan(before.y + before.height);
		await frame.evaluate((node, top) => {
			node.style.height = "1510px";
			window.scrollBy({ top, behavior: "instant" });
		}, delta);
		await expect(root).toHaveAttribute("data-held-revision-ack", /^\d+$/u);
		await expect(first).not.toBeInViewport();
		await expect(fresh).toBeInViewport();
		const after = await first.boundingBox();
		assert.ok(after);
		expect(after.y).toBeCloseTo(before.y - delta, 0);
		await fresh.evaluate((node) => {
			node.focus({ preventScroll: true });
		});
		await expect(fresh).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(root).toHaveAttribute("data-fresh-revision", /^\d+$/u);
		const revisions = await root.evaluate(({ dataset }) => ({
			stale: Number(dataset["staleRevision"]),
			fresh: Number(dataset["freshRevision"]),
			ack: Number(dataset["heldRevisionAck"]),
		}));
		expect(revisions.fresh).toBeGreaterThan(revisions.stale);
		expect(revisions.fresh).toBe(revisions.ack);
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		await root.evaluate(() => dispatchEvent(new Event("release-select-stream")));
		const composer = page.getByRole("region", { name: "Selected detail" });
		await expect(composer, "the old-clip proposal must not swallow the new one").toContainText("Q1");
		await expect(composer.getByRole("textbox")).toBeFocused();
		await page.getByRole("button", { name: "Disconnect comments" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		await terminal.quit();
	});

	test(`rejects a held clip proposal when only the outer viewport bottom moves in ${tuiMode} Pi`, async ({ page }) => {
		await holdPickSelectionStream(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-outer-bottom-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 650, height: 320 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await frame.evaluate((node) => {
			node.style.height = "900px";
		});
		const first = frame.contentFrame().getByRole("heading", { name: "First target" });
		await pick.click();
		await expect(first).toBeFocused();
		const status = page.getByRole("status", { name: "Element picker" });
		await expect(status).toHaveText("Keyboard: First target");
		const root = page.locator("html");
		await root.evaluate((node) => {
			node.dataset["holdSelect"] = "yes";
		});
		await page.keyboard.press("Enter");
		await expect(root).toHaveAttribute("data-stale-revision", /^\d+$/u);
		const sample = () =>
			frame.evaluate((node) => {
				const { left, top } = node.getBoundingClientRect();
				const { clientWidth, clientHeight } = node;
				const originY = top + node.clientTop;
				const viewport = window.visualViewport;
				const layoutBottom = document.documentElement.clientHeight;
				const viewportBottom = Math.min(layoutBottom, viewport ? viewport.offsetTop + viewport.height : layoutBottom);
				return {
					origin: [left + node.clientLeft, originY],
					size: { width: clientWidth, height: clientHeight },
					clipBottom: Math.min(clientHeight, viewportBottom - originY),
				};
			});
		const before = await sample();
		expect(before.clipBottom).toBeGreaterThan(80);
		expect(before.clipBottom).toBeLessThan(before.size.height);
		const resize = await page.evaluateHandle(() => {
			const { promise, resolve } = Promise.withResolvers<void>();
			addEventListener(
				"resize",
				() => {
					resolve();
				},
				{ once: true },
			);
			return { promise };
		});
		await page.setViewportSize({ width: 650, height: 240 });
		await resize.evaluate(({ promise }) => promise);
		await resize.dispose();
		expect(await sample()).toStrictEqual({ ...before, clipBottom: before.clipBottom - 80 });
		await expect(first).toBeInViewport({ ratio: 1 });
		await expect(first).toBeFocused();
		await expect(root).toHaveAttribute("data-held-revision-ack", /^\d+$/u);
		const decision = await root.evaluate((node) => {
			const { staleRevision, heldRevisionAck } = node.dataset;
			dispatchEvent(new Event("release-select-stream"));
			return {
				updatedRevisionHeld: Number(heldRevisionAck) > Number(staleRevision),
				picking: document.querySelector("#pick-element")?.getAttribute("aria-pressed"),
				retry: document.querySelector("#element-picker-status")?.textContent,
			};
		});
		expect(decision).toStrictEqual({
			updatedRevisionHeld: true,
			picking: "true",
			retry: expect.stringContaining("Select the element again when it’s visible in the preview."),
		});
		await expect(page.getByRole("region", { name: "Selected detail" })).toBeHidden();
		await page.getByRole("button", { name: "Disconnect comments" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		await terminal.quit();
	});

	test(`sends one latest viewport after a held acknowledgement in ${tuiMode} Pi`, async ({ page }) => {
		await page.addInitScript(() => {
			if (parent !== document.defaultView) {
				const origins: unknown[] = [];
				addEventListener("message", (event) => {
					if (event.source !== parent) {
						return;
					}
					const { dataset } = document.documentElement;
					const data: unknown = event.data;
					if (typeof data === "string" && data.startsWith("test-viewport-drain-")) {
						dataset["viewportDrain"] = data;
					}
					if (
						dataset["recordViewports"] === "yes" &&
						typeof data === "object" &&
						data !== null &&
						"kind" in data &&
						data.kind === "pick-viewport" &&
						"origin" in data
					) {
						origins.push(data.origin);
						dataset["viewportOrigins"] = JSON.stringify(origins);
					}
				});
				return;
			}
			const held: MessageEvent<unknown>[] = [];
			addEventListener(
				"message",
				(event) => {
					const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
					const data: unknown = event.data;
					if (
						!event.isTrusted ||
						event.source !== frame?.contentWindow ||
						typeof data !== "object" ||
						data === null ||
						!("kind" in data) ||
						data.kind !== "pick-viewport-ack"
					) {
						return;
					}
					const { dataset } = document.documentElement;
					if (dataset["holdViewportAck"] === "yes") {
						event.stopImmediatePropagation();
						held.push(new MessageEvent("message", { data, source: event.source, origin: event.origin }));
						dataset["heldViewportAcks"] = String(held.length);
					} else if (dataset["holdViewportAck"] === "released") {
						dataset["coalescedViewportAck"] = "yes";
					}
				},
				true,
			);
			addEventListener("release-viewport-ack", () => {
				document.documentElement.dataset["holdViewportAck"] = "released";
				for (const message of held.splice(0)) {
					dispatchEvent(message);
				}
			});
		});
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-coalesced-clip-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 650, height: 320 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await frame.evaluate((node) => {
			node.style.height = "900px";
		});
		await pick.click();
		await expect(page.getByRole("status", { name: "Element picker" })).toHaveText("Keyboard: First target");
		const inside = frame.contentFrame().locator("html");
		await inside.evaluate((node) => {
			node.dataset["recordViewports"] = "yes";
		});
		const root = page.locator("html");
		await root.evaluate((node) => {
			node.dataset["holdViewportAck"] = "yes";
		});
		const scrollAndSample = (by: number) =>
			frame.evaluate((node, delta) => {
				const { promise, resolve } = Promise.withResolvers<number[]>();
				addEventListener(
					"scroll",
					() => {
						requestAnimationFrame(() => {
							const { x, y } = node.getBoundingClientRect();
							resolve([x + node.clientLeft, y + node.clientTop]);
						});
					},
					{ once: true },
				);
				window.scrollBy(0, delta);
				return promise;
			}, by);
		const drainViewportMessages = async (marker: string) => {
			await frame.evaluate((node, value) => {
				if (!(node instanceof HTMLIFrameElement)) {
					throw new Error("Missing rendition frame");
				}
				node.contentWindow?.postMessage(value, "*");
			}, marker);
			await expect(inside).toHaveAttribute("data-viewport-drain", marker);
		};
		const first = await scrollAndSample(50);
		await expect(root).toHaveAttribute("data-held-viewport-acks", "1");
		const intermediate = await scrollAndSample(40);
		const latest = await scrollAndSample(60);
		expect(intermediate).not.toStrictEqual(first);
		expect(latest).not.toStrictEqual(intermediate);
		await drainViewportMessages("test-viewport-drain-held");
		await expect(inside).toHaveAttribute("data-viewport-origins", JSON.stringify([first]));
		await expect(root).toHaveAttribute("data-held-viewport-acks", "1");
		await root.evaluate(() => dispatchEvent(new Event("release-viewport-ack")));
		await expect(root).toHaveAttribute("data-coalesced-viewport-ack", "yes");
		await root.evaluate(() => {
			const { promise, resolve } = Promise.withResolvers<void>();
			requestAnimationFrame(() => {
				resolve();
			});
			return promise;
		});
		await drainViewportMessages("test-viewport-drain-released");
		await expect(inside).toHaveAttribute("data-viewport-origins", JSON.stringify([first, latest]));
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		await page.getByRole("button", { name: "Disconnect comments" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		await terminal.quit();
	});

	test(`applies inner clipping at the trusted pick in ${tuiMode} Pi`, smoke, async ({ page }) => {
		await page.addInitScript(() => {
			if (parent !== document.defaultView) {
				addEventListener(
					"keydown",
					(event) => {
						if (event.isTrusted && event.key === "Enter") {
							requestAnimationFrame(() => {
								parent.postMessage("test-pick-dispatched", "*");
							});
						}
					},
					true,
				);
				return;
			}
			const held: { message?: MessageEvent<unknown> } = {};
			addEventListener(
				"message",
				(event) => {
					const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
					if (!event.isTrusted || event.source !== frame?.contentWindow) {
						return;
					}
					const data: unknown = event.data;
					const { dataset } = document.documentElement;
					if (data === "test-pick-dispatched") {
						dataset["pickDispatched"] = "";
					}
					if (typeof data !== "object" || data === null || !("kind" in data) || data.kind !== "select") {
						return;
					}
					event.stopImmediatePropagation();
					held.message = new MessageEvent("message", { data, origin: event.origin, source: event.source });
					dataset["selectionHeld"] = "";
				},
				true,
			);
			addEventListener("release-inner-pick", () => {
				if (held.message) {
					dispatchEvent(held.message);
				}
			});
		});
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-at-input-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 650, height: 320 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await frame.evaluate((node) => {
			node.style.height = "900px";
		});
		const first = frame.contentFrame().getByRole("heading", { name: "First target" });
		await pick.click();
		await expect(first).toBeFocused();
		const status = page.getByRole("status", { name: "Element picker" });
		await expect(status).toHaveText("Keyboard: First target");
		const originalTop = await first.evaluate(() => scrollY);
		const clipTarget = () =>
			first.evaluate(() => {
				window.scrollBy({ top: 180, behavior: "instant" });
			});
		await clipTarget();
		await expect(first).not.toBeInViewport();
		await expect(status).not.toContainText("Keyboard: First target");
		await expect(first).toBeFocused();
		await page.keyboard.press("Enter");
		const root = page.locator("html");
		await expect(root).toHaveAttribute("data-pick-dispatched", "");
		await expect(root).not.toHaveAttribute("data-selection-held");
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		const composer = page.getByRole("region", { name: "Selected detail" });
		await expect(composer).toBeHidden();
		await first.evaluate((_, top) => {
			window.scrollTo({ top, behavior: "instant" });
		}, originalTop);
		await expect(status).toHaveText("Keyboard: First target");
		await expect(first).toBeInViewport();
		await page.keyboard.press("Enter");
		await expect(root).toHaveAttribute("data-selection-held", "");
		await clipTarget();
		await expect(first).not.toBeInViewport();
		await page.evaluate(() => dispatchEvent(new Event("release-inner-pick")));
		await expect(composer).toContainText("First target");
		await expect(composer.getByRole("textbox")).toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`rejects a stale clip at receipt before the outer scroll notification in ${tuiMode} Pi`, async ({ page }) => {
		await page.addInitScript(() => {
			if (parent !== document.defaultView) {
				return;
			}
			addEventListener(
				"message",
				(event) => {
					const { dataset } = document.documentElement;
					const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
					const data: unknown = event.data;
					if (
						dataset["moveAtReceipt"] !== "yes" ||
						!event.isTrusted ||
						!frame ||
						event.source !== frame.contentWindow ||
						typeof data !== "object" ||
						data === null ||
						!("kind" in data) ||
						data.kind !== "select"
					) {
						return;
					}
					delete dataset["moveAtReceipt"];
					addEventListener(
						"scroll",
						() => {
							dataset["receiptScrollNotified"] = "yes";
						},
						{ capture: true, once: true },
					);
					const before = frame.getBoundingClientRect().top;
					window.scrollBy({ top: 180, behavior: "instant" });
					dataset["receiptMovement"] = String(frame.getBoundingClientRect().top - before);
				},
				true,
			);
		});
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-live-receipt-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 650, height: 320 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await frame.evaluate((node) => {
			node.style.height = "900px";
		});
		const first = frame.contentFrame().getByRole("heading", { name: "First target" });
		await pick.click();
		await expect(first).toBeFocused();
		const status = page.getByRole("status", { name: "Element picker" });
		await expect(status).toHaveText("Keyboard: First target");
		const target = await first.boundingBox();
		assert.ok(target);
		expect(target.y).toBeGreaterThan(0);
		expect(target.y + target.height).toBeLessThan(180);
		const receipt = await frame.evaluateHandle((node) => {
			if (!(node instanceof HTMLIFrameElement)) {
				throw new Error("Missing rendition frame");
			}
			const { promise, resolve } = Promise.withResolvers<{ moved: number; notified: boolean; retry: string }>();
			const listener = new AbortController();
			const { dataset } = document.documentElement;
			dataset["moveAtReceipt"] = "yes";
			// Registered after the shell, so the observation includes its decision in the same dispatch.
			addEventListener(
				"message",
				(event) => {
					const data: unknown = event.data;
					if (
						!event.isTrusted ||
						event.source !== node.contentWindow ||
						typeof data !== "object" ||
						data === null ||
						!("kind" in data) ||
						data.kind !== "select"
					) {
						return;
					}
					listener.abort();
					resolve({
						moved: Number(dataset["receiptMovement"]),
						notified: dataset["receiptScrollNotified"] === "yes",
						retry: document.querySelector("#element-picker-status")?.textContent ?? "",
					});
				},
				{ signal: listener.signal },
			);
			return { promise };
		});
		await page.keyboard.press("Enter");
		const observed = await receipt.evaluate(({ promise }) => promise);
		await receipt.dispose();
		expect(observed).toStrictEqual({
			moved: -180,
			notified: false,
			retry: expect.stringContaining("Select the element again when it’s visible in the preview."),
		});
		await expect(page.locator("html")).toHaveAttribute("data-receipt-scroll-notified", "yes");
		await expect(first).not.toBeInViewport();
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		await expect(status).toContainText("Select the element again when it’s visible in the preview.");
		await expect(page.getByRole("region", { name: "Selected detail" })).toBeHidden();
		await page.getByRole("button", { name: "Disconnect comments" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		await terminal.quit();
	});

	test(`preserves an admitted Pick while the outer viewport scrolls in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-admitted-scroll-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 650, height: 320 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await frame.evaluate((node) => {
			node.style.height = "900px";
		});
		const first = frame.contentFrame().getByRole("heading", { name: "First target" });
		await pick.click();
		await expect(first).toBeFocused();
		await expect(page.getByRole("status", { name: "Element picker" })).toHaveText("Keyboard: First target");
		await expect(first).toBeInViewport();
		await frame.evaluate((node) => {
			if (!(node instanceof HTMLIFrameElement)) {
				throw new Error("Missing rendition frame");
			}
			const listener = new AbortController();
			addEventListener(
				"message",
				(event) => {
					const data: unknown = event.data;
					if (
						!event.isTrusted ||
						event.source !== node.contentWindow ||
						typeof data !== "object" ||
						data === null ||
						!("kind" in data) ||
						data.kind !== "select"
					) {
						return;
					}
					listener.abort();
					document.documentElement.dataset["pickingAtReceipt"] =
						document.querySelector("#pick-element")?.getAttribute("aria-pressed") ?? "missing";
				},
				{ signal: listener.signal },
			);
		});
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await routeNextComment(page, "check", async (route) => {
			requested.resolve();
			await release.promise;
			await route.continue();
		});
		const composer = page.getByRole("region", { name: "Selected detail" });
		try {
			await page.keyboard.press("Enter");
			await requested.promise;
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await expect(composer).toBeHidden();
			const moved = await frame.evaluate((node) => {
				const before = node.getBoundingClientRect().top;
				window.scrollBy({ top: 180, behavior: "instant" });
				return node.getBoundingClientRect().top - before;
			});
			expect(moved).toBe(-180);
			await expect(first).not.toBeInViewport();
			await expect(frame).toBeFocused();
			expect(await first.evaluate(() => document.hasFocus())).toBe(true);
		} finally {
			release.resolve();
		}
		await expect(composer).toContainText("First target");
		await expect(composer.getByRole("textbox")).toBeFocused();
		expect(await page.locator("html").getAttribute("data-picking-at-receipt")).toBe("false");
		await closeReview(page);
		await terminal.quit();
	});

	test(`selects an oversized cell with all edges clipped by keyboard in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-interior-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 520, height: 600 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const cell = preview.getByRole("cell", { name: /^Oversized target/u });
		const table = preview.getByRole("table").filter({ has: cell });
		await table.evaluate((node) => {
			window.scrollBy(0, node.getBoundingClientRect().top + 120);
			node.scrollLeft = 120;
		});
		await pick.click();
		await expect(cell).toHaveJSProperty("tabIndex", 0);
		await table.evaluate((node) => {
			node.focus({ preventScroll: true });
		});
		await page.keyboard.press("Tab");
		await expect(cell).toBeFocused();
		const geometry = await cell.evaluate((node) => {
			const scroller = node.closest("table");
			if (!scroller) {
				throw new Error("Missing target table");
			}
			const outer = scroller.getBoundingClientRect();
			const left = outer.left + scroller.clientLeft;
			const right = Math.min(left + scroller.clientWidth, document.documentElement.clientWidth);
			const bottom = document.documentElement.clientHeight;
			const { x, y, width, height } = node.getBoundingClientRect();
			return { x, y, width, height, left, right, bottom };
		});
		expect(geometry.x).toBeLessThan(geometry.left - 4);
		expect(geometry.x + geometry.width).toBeGreaterThan(geometry.right + 4);
		expect(geometry.y).toBeLessThan(-4);
		expect(geometry.y + geometry.height).toBeGreaterThan(geometry.bottom + 4);
		const indication = preview.locator("[data-review-interior]");
		await expect.soft(indication).toBeVisible();
		await expect.soft(indication).toBeInViewport();
		await expect.soft(indication).toHaveCSS("border-top-style", "solid");
		await page.keyboard.press("Enter");
		const editor = page.getByRole("textbox", { name: "Comment on this detail" });
		await expect(editor).toBeFocused();
		await editor.fill("Inside the visible cell");
		const add = page.waitForRequest((request) => isCommentAction(request, "add"));
		await page.getByRole("button", { name: "Keep private" }).click();
		const request = await add;
		const pin: unknown = JSON.parse(new URLSearchParams(request.postData() ?? "").get("pin") ?? "null");
		assert.ok(typeof pin === "object" && pin && "position" in pin);
		const { position } = pin;
		assert.ok(typeof position === "object" && position && "x" in position && "y" in position);
		assert.ok(typeof position.x === "number" && typeof position.y === "number");
		expect(geometry.x + geometry.width * position.x).toBeCloseTo((geometry.left + geometry.right) / 2, 0);
		expect(geometry.y + geometry.height * position.y).toBeCloseTo(geometry.bottom / 2, 0);
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		await closeReview(page);
		await terminal.quit();
	});

	test(`picks the pointer ring target after a common-ancestor click in ${tuiMode} Pi`, async ({ page }) => {
		await page.addInitScript(() => {
			if (parent === document.defaultView) {
				return;
			}
			addEventListener(
				"click",
				(event) => {
					if (event.isTrusted && event.target instanceof Element) {
						document.documentElement.dataset["clickTarget"] = event.target.tagName;
					}
				},
				true,
			);
		});
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-retarget-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const press = preview.getByText("Press target", { exact: true });
		const release = preview.getByText("Release target", { exact: true });
		await pick.click();
		await expect(press).toHaveJSProperty("tabIndex", 0);
		await release.evaluate((node) => {
			const section = node.parentElement;
			if (!section) {
				throw new Error("Missing common ancestor");
			}
			section.style.cssText = "position:fixed;top:60px;left:30px;width:250px;z-index:2;background:Canvas";
		});
		await expect(press).toBeInViewport();
		await expect(release).toBeInViewport();
		const [start, end] = await Promise.all([press.boundingBox(), release.boundingBox()]);
		assert.ok(start && end);
		await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
		await expect(press).toHaveCSS("outline-style", "dashed");
		await page.mouse.down();
		await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2);
		await expect(release).toHaveCSS("outline-style", "dashed");
		await page.mouse.up();
		await expect(preview.locator("html")).toHaveAttribute("data-click-target", "SECTION");
		await expect
			.soft(page.getByRole("textbox", { name: "Comment on this detail" }))
			.toHaveAccessibleDescription("Release target");
		await closeReview(page);
		await terminal.quit();
	});

	test(`applies the review rendition response policy in ${tuiMode} Pi`, async ({ page, context }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-response-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const rendition = page.waitForResponse((response) => response.url().endsWith("/rendition"));
		await openPreview(page, terminal);
		const embedded = await rendition;
		expect(embedded.status()).toBe(200);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
		const preview = frame.contentFrame();
		const target = preview.getByRole("heading", { name: "Demo report" });
		expect(await target.evaluate(() => globalThis.origin)).toBe("null");
		const scripts = preview.locator("script");
		await expect(scripts).toHaveCount(1);
		const script = await scripts.textContent();
		assert.ok(script !== null && script.length > 0);
		const hash = createHash("sha256").update(script).digest("base64");
		const policy = `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors ${new URL(page.url()).origin}; script-src 'sha256-${hash}'; sandbox allow-scripts;`;
		const headers = [
			"content-security-policy",
			"cache-control",
			"referrer-policy",
			"x-content-type-options",
			"content-type",
		];
		const expected = [policy, "no-store", "no-referrer", "nosniff", "text/html; charset=utf-8"];
		expect(await Promise.all(headers.map((name) => embedded.headerValue(name)))).toStrictEqual(expected);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await expect(pick).toBeEnabled();
		await pick.press("Enter");
		await expect(target).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("textbox", { name: "Comment on this detail" })).toHaveAccessibleDescription(
			"Demo report",
		);

		const direct = await context.newPage();
		try {
			const response = await direct.goto(embedded.url());
			assert.ok(response);
			expect(response.status()).toBe(200);
			expect(await Promise.all(headers.map((name) => response.headerValue(name)))).toStrictEqual(expected);
			expect(await direct.evaluate(() => globalThis.origin)).toBe("null");
			const heading = direct.getByRole("heading", { name: "Demo report" });
			await expect(heading).toBeVisible();
			await expect(heading).toHaveJSProperty("tabIndex", -1);
			await expect(direct.locator("form, iframe, textarea, button")).toHaveCount(0);
			const disclosure = direct.getByText("Quarterly breakdown", { exact: true });
			await direct.keyboard.press("Tab");
			await expect(disclosure).toBeFocused();
			await direct.keyboard.press("Enter");
			await expect(direct.getByText("Revenue by quarter", { exact: true })).toBeVisible();
		} finally {
			await direct.close();
		}
		await closeReview(page);
		await terminal.quit();
	});

	test(`starts keyboard picking on screen without scrolling the rendition in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-layout-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 450, height: 360 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const preview = frame.contentFrame();
		const q1 = preview.getByRole("heading", { name: "Q1", exact: true });
		const nextLabel = "Next target with a wide heading for the regional sales chart";
		const next = preview.getByRole("heading", { name: nextLabel, exact: true });
		const first = preview.getByRole("heading", { name: "First target", exact: true });
		const scroll = await q1.evaluate((node) => {
			node.scrollIntoView({ block: "start" });
			return window.scrollY;
		});
		expect(await first.evaluate((node) => node.getBoundingClientRect().bottom)).toBeLessThan(0);
		await pick.scrollIntoViewIfNeeded();
		await page.mouse.move(2, 2);
		await expect(pick).toBeEnabled();
		await expect(frame).not.toBeInViewport();
		await pick.press("Enter");
		await expect(q1).toBeFocused();
		await expect(q1).toBeInViewport();
		await expect(q1).toHaveCSS("outline-style", "solid");
		expect(await q1.evaluate(() => window.scrollY)).toBe(scroll);
		await expect(next).toBeInViewport();
		const outerScroll = await page.evaluate(() => window.scrollY);
		const frameBounds = await frame.boundingBox();
		await next.hover();
		await expect(page.getByRole("status", { name: "Element picker" })).toHaveText(
			`Keyboard: Q1 · Pointer: ${nextLabel}`,
		);
		expect(await frame.boundingBox()).toStrictEqual(frameBounds);
		expect(await page.evaluate(() => window.scrollY)).toBe(outerScroll);
		expect(await next.evaluate(() => window.scrollY)).toBe(scroll);
		await page.keyboard.press("Tab");
		await expect(next).toBeFocused();

		await first.evaluate(() => {
			window.scrollTo(0, 0);
		});
		expect(
			await next.evaluate((node) => node.getBoundingClientRect().top - document.documentElement.clientHeight),
		).toBeGreaterThan(0);
		await expect(next).not.toHaveCSS("outline-style", "solid");
		await page.keyboard.press("Enter");
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		await page.keyboard.press("Shift+Tab");
		await expect(q1).toBeFocused();
		await expect(q1).toHaveCSS("outline-style", "solid");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("region", { name: "Selected detail" })).toContainText("Q1");
		await closeReview(page);
		await terminal.quit();
	});

	test(`clips a saved point in a nested table through scroll and resize in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-layout-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const preview = frame.contentFrame();
		const cell = preview.getByRole("cell", { name: "Wide target", exact: true });
		await cell.evaluate((node) => {
			node.scrollIntoView({ block: "center", inline: "nearest" });
		});
		await pick.click();
		await expect(cell).toHaveJSProperty("tabIndex", 0);
		const point = { x: 12, y: 8 };
		const initial = await cell.boundingBox();
		assert.ok(initial !== null);
		const fractions = { x: point.x / initial.width, y: point.y / initial.height };
		await cell.click({ position: point });
		const composer = page.getByRole("region", { name: "Selected detail" });
		await composer.getByRole("textbox", { name: "Comment on this detail" }).fill("At the start of this cell");
		await composer.getByRole("button", { name: "Keep private" }).click();
		await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();
		await closeReview(page);
		await openPreview(page, terminal);
		await page.getByText("Comments", { exact: true }).click();
		await pairPreview(page, terminal);
		const locate = page.getByRole("button", { name: "Locate Wide target", exact: true });
		const marker = page.getByRole("button", { name: /^Show comment on Wide target/u });
		const checkLocate = async () => {
			await locate.click();
			await expect(marker).toBeFocused();
			const [target, pin] = await Promise.all([cell.boundingBox(), marker.boundingBox()]);
			assert.ok(target !== null && pin !== null);
			expect(Math.abs(pin.x + pin.width / 2 - target.x - target.width * fractions.x)).toBeLessThan(2);
			expect(Math.abs(pin.y + pin.height / 2 - target.y - target.height * fractions.y)).toBeLessThan(2);
		};
		await checkLocate();
		const clipPoint = async () => {
			const bounds = await cell.evaluate((node, relativeX) => {
				const inner = node.closest("table");
				const outer = inner?.parentElement?.closest("table");
				if (!inner || !outer) {
					throw new Error("Missing nested tables");
				}
				const scroller = inner.scrollWidth > inner.clientWidth ? inner : outer;
				const clip = scroller.getBoundingClientRect().left + scroller.clientLeft;
				const before = node.getBoundingClientRect();
				scroller.scrollLeft += before.left + before.width * relativeX - clip + 6;
				const rect = node.getBoundingClientRect();
				return { point: rect.left + rect.width * relativeX, clip, right: rect.right };
			}, fractions.x);
			expect(bounds.point).toBeGreaterThan(0);
			expect(bounds.point).toBeLessThan(bounds.clip);
			expect(bounds.right).toBeGreaterThan(bounds.clip);
			await expect(marker).toBeHidden();
		};
		await clipPoint();
		await expect(locate).toBeFocused();
		await page.setViewportSize({ width: 540, height: 520 });
		await checkLocate();
		await expect(pick).toBeEnabled();
		await pick.focus();
		await expect(pick).toBeFocused();
		await clipPoint();
		await expect(pick).toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`saves a keyboard point inside the visible part of a clipped cell in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-layout-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 420, height: 600 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const cell = frame.contentFrame().getByRole("cell", { name: "Wide target", exact: true });
		await cell.evaluate((node) => {
			window.scrollBy(0, node.getBoundingClientRect().top - 64);
		});
		await pick.click();
		await expect(cell).toHaveJSProperty("tabIndex", 0);
		await cell.evaluate((node) => {
			node.focus({ preventScroll: true });
		});
		await expect(cell).toHaveCSS("outline-style", "solid");
		const { left, right, centre } = await cell.evaluate((node) => {
			const table = node.closest("table");
			const outer = table?.parentElement?.closest("table");
			if (!table || !outer) {
				throw new Error("Missing nested tables");
			}
			const bounds = node.getBoundingClientRect();
			const clip = Math.min(
				document.documentElement.clientWidth,
				...[table, outer].map(
					(element) => element.getBoundingClientRect().left + element.clientLeft + element.clientWidth,
				),
			);
			return { left: bounds.left, right: clip, centre: bounds.left + bounds.width / 2 };
		});
		expect(centre).toBeGreaterThan(right);
		await page.keyboard.press("Enter");
		const composer = page.getByRole("region", { name: "Selected detail" });
		await composer.getByRole("textbox", { name: "Comment on this detail" }).fill("Visible point on a wide cell");
		await composer.getByRole("button", { name: "Keep private" }).click();
		await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();
		await frame.scrollIntoViewIfNeeded();
		const marker = page.getByRole("button", { name: /^Show comment on Wide target/u });
		await expect(marker).toBeVisible();
		const [box, origin] = await Promise.all([marker.boundingBox(), frame.boundingBox()]);
		assert.ok(box !== null && origin !== null);
		expect(box.x + box.width / 2 - origin.x - 1).toBeCloseTo((left + right) / 2, 0);
		await closeReview(page);
		await terminal.quit();
	});

	test(`groups overlapping pins and preserves access to individual comments in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-layout-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const preview = frame.contentFrame();
		const target = preview.getByRole("heading", { name: "First target", exact: true });
		const composer = page.getByRole("region", { name: "Selected detail" });
		const addPin = async (text: string, relativeX?: number) => {
			await pick.click();
			await expect(target).toBeFocused();
			if (relativeX === undefined) {
				await page.keyboard.press("Enter");
			} else {
				const position = await target.evaluate((node, fraction) => {
					const { width, height } = node.getBoundingClientRect();
					return { x: width * fraction, y: height / 2 };
				}, relativeX);
				await target.click({ position });
			}
			await composer.getByRole("textbox", { name: "Comment on this detail" }).fill(text);
			await composer.getByRole("button", { name: "Keep private" }).click();
			await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();
		};
		await addPin("Coincident pin 1");
		await addPin("Coincident pin 2");
		await addPin("Coincident pin 3");
		await addPin("Coincident pin 4");
		await addPin("Coincident pin 5");
		await addPin("Coincident pin 6");
		const details = page.getByText("Comments", { exact: true });
		const annotations = page.getByRole("list", { name: "Saved comments" });
		const entry = (text: string) => annotations.getByRole("listitem").filter({ hasText: text });
		const locate = (text: string) => entry(text).getByRole("button", { name: /^Locate /u });
		const six = page.getByRole("button", { name: /^Show 6 overlapping pin comments/u });
		await frame.scrollIntoViewIfNeeded();
		await expect(six).toHaveText("6");
		await frame.evaluate((node) => {
			node.style.width = "72px";
			node.style.height = "192px";
		});
		await expect(frame).toHaveJSProperty("clientWidth", 72);
		await expect(frame).toHaveJSProperty("clientHeight", 192);
		await six.click();
		await expect(locate("Coincident pin 6")).toBeFocused();
		await expect(annotations.getByRole("button", { name: "Locate First target" })).toHaveCount(6);
		await locate("Coincident pin 1").click();
		await expect(six).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(locate("Coincident pin 6")).toBeFocused();
		await details.click();
		await frame.evaluate((node) => {
			node.style.width = "";
		});
		await addPin("Separate point", 0.45);
		await frame.scrollIntoViewIfNeeded();
		const single = page.getByRole("button", { name: /^Show comment on First target/u });
		await six.click();
		await expect(locate("Coincident pin 6")).toBeFocused();
		await expect(entry("Coincident pin 1")).toHaveCSS("border-inline-start-width", "3px");
		await expect(entry("Separate point")).toHaveCSS("border-inline-start-width", "0px");
		await frame.scrollIntoViewIfNeeded();
		await single.click();
		await expect(locate("Separate point")).toBeFocused();
		await locate("Separate point").click();
		await expect(single).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(six).toBeFocused();
		await page.keyboard.press("Shift+Tab");
		await expect(single).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(locate("Separate point")).toBeFocused();
		await locate("Coincident pin 4").click();
		await expect(six).toBeFocused();
		await page.setViewportSize({ width: 540, height: 520 });
		const seven = page.getByRole("button", { name: /^Show 7 overlapping pin comments/u });
		await expect.soft(locate("Coincident pin 4")).toBeFocused();
		await frame.scrollIntoViewIfNeeded();
		await expect(seven).toHaveText("7");
		await locate("Coincident pin 1").click();
		await expect(seven).toBeFocused();
		await page.setViewportSize({ width: 800, height: 600 });
		await expect.soft(locate("Coincident pin 1")).toBeFocused();
		await frame.scrollIntoViewIfNeeded();
		await expect(six).toBeVisible();
		await expect(single).toBeVisible();
		await closeReview(page);
		await terminal.quit();
	});

	test(`exits picking when marked elements have no layout boxes in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-empty-boxes-"));
		await using terminal = launchPi(tuiMode, scratch.path, "empty-boxes");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		await whole.click();
		await pairPreview(page, terminal);
		await pick.click();
		const status = page.getByRole("status", { name: "Element picker" });
		await expect(status).toHaveText(
			"There are no elements with selectable layout boxes in this preview. You can still comment on the whole artefact.",
		);
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		await expect(pick).toBeFocused();
		const statusBelowFrame = await status.evaluate((node) => {
			const frame = document.querySelector("#rendition-viewport iframe");
			return frame !== null && node.getBoundingClientRect().top >= frame.getBoundingClientRect().bottom;
		});
		expect.soft(statusBelowFrame, "inactive Pick guidance should follow the frame in document flow").toBe(true);
		await status.scrollIntoViewIfNeeded();
		await expect(status).toBeInViewport({ ratio: 1 });
		const composer = page.getByRole("region", { name: "Whole artefact" });
		const editor = composer.getByRole("textbox", { name: "Comment on the page" });
		await editor.scrollIntoViewIfNeeded();
		await expect(editor).toBeInViewport({ ratio: 1 });
		await page.locator("#comments > summary").click();
		await editor.fill("A note without a box");
		const release = Promise.withResolvers<void>();
		await routeNextComment(page, "draft", async (route) => {
			await release.promise;
			await route.continue();
		});
		try {
			await composer.getByRole("button", { name: "Keep private" }).click();
			await expect(page.getByText("Saved privately. Not sent to Pi.", { exact: true })).toBeVisible();
			const close = page.getByRole("button", { name: "Disconnect comments" });
			await close.hover();
			const select = page.getByRole("checkbox", { name: "Select comment 1", exact: true });
			await expect(select).toBeDisabled();
			const position = await close.boundingBox();
			assert.ok(position);
			release.resolve();
			await expect(page.locator("#comment-composer")).toBeHidden();
			await expect(select).toBeEnabled();
			await page.mouse.click(position.x + position.width / 2, position.y + position.height / 2);
			await expect(page.locator("#comment-status")).toHaveText("Private comments disconnected.");
		} finally {
			release.resolve();
		}
		await terminal.quit();
	});

	test(`skips empty boxes and reaches newly disclosed targets with Tab in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-tab-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const first = preview.getByRole("heading", { name: "First target" });
		const disclosure = preview.getByText("Disclosure", { exact: true });
		const disclosed = preview.getByText("Closed target", { exact: true });
		await pick.click();
		await expect(first).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(disclosure).toBeFocused();
		await expect(disclosed).toBeHidden();
		await preview.locator("details").evaluate((node) => {
			node.setAttribute("open", "");
		});
		await page.keyboard.press("Tab");
		await expect(disclosed).toBeFocused();
		await expect(disclosed).toHaveCSS("outline-style", "solid");
		await page.keyboard.press("Escape");
		await expect(pick).toBeFocused();
		await disclosure.press("Space");
		await expect(disclosed).toBeHidden();
		await disclosure.press("Enter");
		await expect(disclosed).toBeVisible();
		await page.keyboard.press("Tab");
		await expect(disclosed).not.toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`distinguishes collapsed and offscreen pick targets in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-collapsed-boxes-"));
		await using terminal = launchPi(tuiMode, scratch.path, "collapsed-target");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Point on page", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		const status = page.getByRole("status", { name: "Element picker" });
		await expect(status).toHaveText("Open a disclosure in Preview, then choose Point on page again.");
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const target = preview.getByText("Collapsed and below the fold", { exact: true });
		await expect(target).toBeHidden();
		await preview.locator("details").click({ position: { x: 8, y: 8 } });
		await expect(target).toBeVisible();
		await expect(target).not.toBeInViewport();
		await pick.click();
		await expect(status).toContainText("Scroll to see more.");
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		await target.click();
		await expect(page.getByRole("region", { name: "Selected detail" })).toContainText("Collapsed and below the fold");
		await closeReview(page);
		await terminal.quit();
	});
}

test("a centred caption leaves the visible bars available to pick", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-bars-"));
	await using terminal = launchPi("regular", scratch.path, "labelled-bars");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const pick = page.getByRole("button", { name: "Point on page", exact: true });
	await pick.click();
	await pairPreview(page, terminal);
	await pick.click();
	await expect(pick).toHaveAttribute("aria-pressed", "true");
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	await preview.locator("svg").click({ position: { x: 40, y: 40 } });
	await expect(page.getByRole("region", { name: "Selected detail" })).toBeVisible();
	await closeReview(page);
	await terminal.quit();
});

test("the keyboard picker skips a covered price", async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-prices-"));
	await using terminal = launchPi("regular", scratch.path, "covered-price");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await openPreview(page, terminal);
	const pick = page.getByRole("button", { name: "Point on page", exact: true });
	await pick.click();
	await pairPreview(page, terminal);
	await pick.click();
	await expect(page.getByRole("status", { name: "Element picker" })).toContainText("Keyboard: Current price £29");
	await page.keyboard.press("Enter");
	await expect(page.getByRole("region", { name: "Selected detail" })).toContainText("Current price £29");
	await closeReview(page);
	await terminal.quit();
});

test("the review opens with the artefact in view on mobile and desktop", smoke, async ({ page }) => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-layout-"));
	await using terminal = launchPi("regular", scratch.path, "chart");
	assert.ok(typeof (await terminal.reply("ready")) === "string");
	await page.setViewportSize({ width: 390, height: 844 });
	await openPreview(page, terminal);
	const frame = page.getByTitle("Limited source-derived preview", { exact: true });
	await expect(frame).toBeVisible();
	const checkLayout = async () => {
		expect(
			await frame.evaluate((preview) => {
				const bounds = preview.getBoundingClientRect();
				return {
					fits: document.documentElement.scrollWidth <= innerWidth,
					visible: Math.min(bounds.bottom, innerHeight) - Math.max(bounds.top, 0) >= innerHeight * 0.75,
				};
			}),
		).toStrictEqual({ fits: true, visible: true });
	};
	await checkLayout();
	await expect(page.getByRole("heading", { name: "Private review", exact: true })).toBeVisible();
	const limits = page.getByText("Scripts off", { exact: true });
	await limits.press("Enter");
	await expect(page.getByText(/The preview uses index.html/u)).toBeVisible();
	await limits.press("Enter");
	await page.setViewportSize({ width: 1280, height: 800 });
	await checkLayout();
	await page.getByRole("button", { name: "Exact source" }).press("Enter");
	await expect(page.getByRole("region", { name: "Published source" })).toBeVisible();
	await expect(frame).toBeHidden();
	await terminal.quit();
});

for (const viewport of [
	{ width: 390, height: 844 },
	{ width: 1280, height: 800 },
]) {
	test(`keeps the preview steady through a long comment at ${viewport.width}px`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-column-"));
		await using terminal = launchPi("regular", scratch.path, "chart");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize(viewport);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact" }).click();
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const bounds = await frame.boundingBox();
		assert.ok(bounds);
		await pairPreview(page, terminal);
		const note = "Check this count.\n".repeat(150).trimEnd();
		await page.getByRole("textbox", { name: "Comment on the page" }).fill(note);
		expect(await frame.boundingBox()).toStrictEqual(bounds);
		await submitComment(page, page.getByRole("button", { name: "Keep private" }), note);
		await expect(page.locator("#comment-status")).toHaveText("Saved privately. Not sent to Pi.");
		expect(await frame.boundingBox()).toStrictEqual(bounds);
		const comments = page.locator("#comments");
		await comments.locator("summary").first().click();
		await expect(comments.getByRole("listitem")).toHaveText(`${note}Ask Pi…`);
		expect(await frame.boundingBox()).toStrictEqual(bounds);
		await expect(frame).toBeInViewport({ ratio: 0.9 });
		await page.getByRole("button", { name: "Exact source" }).click();
		await expect(page.getByRole("region", { name: "Published source" })).toBeInViewport({ ratio: 0.9 });
		await closeReview(page);
		await terminal.quit();
	});
}
