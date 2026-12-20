import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { JSHandle, Locator } from "@playwright/test";

import {
	closeReview,
	openPreview,
	pairPreview,
	publishLaterPreview,
	routeNextComment,
} from "./private-review-fixture.ts";
import { holdFrameGeometry, holdRenditionLoad, launchPi, smoke } from "./private-review-form-fixture.ts";

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`keeps a located annotation through a replaced watch and marker representative in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await holdFrameGeometry(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-located-marker-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const preview = frame.contentFrame();
		const heading = preview.getByRole("heading", { name: "Demo report", exact: true });
		const far = preview.getByText("End of long paragraph", { exact: true });
		const addPin = async (comment: string, clickTarget?: Readonly<Locator>) => {
			await pick.click();
			await expect(heading).toBeFocused();
			await (clickTarget ? clickTarget.click() : page.keyboard.press("Enter"));
			await page.getByRole("textbox", { name: "Element comment" }).fill(comment);
			await page.getByRole("button", { name: "Add comment" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		};
		await addPin("Located pin");
		await addPin("Middle pin");
		await addPin("Newest pin");
		await addPin("Offscreen pin", far);
		const requested = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		await routeNextComment(page, "read", async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			const result: unknown = await response.json();
			assert.ok(typeof result === "object" && result !== null && "comments" in result && "pins" in result);
			expect(result.comments).toStrictEqual(["Offscreen pin", "Newest pin", "Middle pin", "Located pin"]);
			const { pins } = result;
			assert.ok(Array.isArray(pins));
			const reordered = [2, 1, 3].map((former, index) => {
				const pin: unknown = pins[former];
				assert.ok(typeof pin === "object" && pin !== null && "index" in pin && pin.index === former);
				pin.index = index;
				return pin;
			});
			requested.resolve();
			await releaseRead.promise;
			await route.fulfill({
				response,
				json: { ...result, comments: ["Middle pin", "Newest pin", "Located pin"], pins: reordered },
			});
		});
		const summary = page.getByText("Comments", { exact: true });
		const locate = page.getByRole("listitem").filter({ hasText: "Located pin" }).getByRole("button");
		const marker = page.getByRole("button", { name: /^Show 3 overlapping pin comments/u });
		const root = page.locator("html");
		try {
			await summary.press("Enter");
			await requested.promise;
			await locate.press("Enter");
			await expect(marker).toBeFocused();
			await root.evaluate((node) => {
				node.dataset["frameMessage"] = "hold";
			});
		} finally {
			releaseRead.resolve();
		}
		await expect(root).toHaveAttribute("data-message-pending", "");
		await expect(summary).toBeFocused();
		await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
		await expect.soft(marker).toBeFocused();
		await far.evaluate((node) => {
			node.scrollIntoView({ block: "center" });
		});
		await expect(marker).toBeHidden();
		await expect(locate).toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps pending resize markers out of the Tab order in ${tuiMode} Pi`, async ({ page }) => {
		await holdFrameGeometry(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-resize-focus-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await pick.click();
		await expect(frame.contentFrame().getByRole("heading", { name: "Demo report" })).toBeFocused();
		await page.keyboard.press("Enter");
		await page.getByRole("textbox", { name: "Element comment" }).fill("Pin to remeasure");
		await page.getByRole("button", { name: "Add comment" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		await frame.scrollIntoViewIfNeeded();
		const marker = page.getByRole("button", { name: /^Show comment on Demo report/u });
		await expect(marker).toBeVisible();
		await frame.evaluate((node) => {
			const markers = node.nextElementSibling;
			if (!markers) {
				throw new Error("Missing markers");
			}
			for (const position of ["before", "after"] as const) {
				const button = document.createElement("button");
				button.textContent = `${position} markers`;
				button.style.position = "absolute";
				markers[position](button);
			}
		});
		await marker.focus();
		const root = page.locator("html");
		await root.evaluate((node) => {
			node.dataset["frameMessage"] = "hold-current";
		});
		await frame.evaluate((node) => {
			node.style.width = `${node.clientWidth - 20}px`;
		});
		await expect(root).toHaveAttribute("data-message-pending", "");
		await expect(page.locator("#pin-markers")).toHaveCSS("opacity", "0");
		await expect(marker).toBeFocused();
		const before = page.getByRole("button", { name: "before markers" });
		const after = page.getByRole("button", { name: "after markers" });
		await before.press("Tab");
		await expect.soft(after).toBeFocused();
		await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
		await expect(page.locator("#pin-markers")).toHaveCSS("opacity", "1");
		await expect.soft(after).toBeFocused();
		await before.press("Tab");
		await expect(marker).toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps marker focus through a pending Comments read in ${tuiMode} Pi`, smoke, async ({ page }) => {
		await holdFrameGeometry(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-read-focus-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await expect(frame.contentFrame().getByRole("heading", { name: "Demo report" })).toBeFocused();
		await page.keyboard.press("Enter");
		const editor = page.getByRole("textbox", { name: "Element comment" });
		await editor.fill("Retain this comment's marker focus");
		await page.getByRole("button", { name: "Add comment" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		const summary = page.getByText("Comments", { exact: true });
		const marker = page.getByRole("button", { name: /^Show comment on Demo report/u });
		const root = page.locator("html");
		const checkRead = async (
			focus: Readonly<Locator>,
			change?: "add" | "remove" | "remove-focused",
			moveFocus = false,
		) => {
			const requested = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const entry = await page.locator("#submitted-annotations li").first().elementHandle();
			await routeNextComment(page, "read", async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				requested.resolve();
				await release.promise;
				if (change === "remove" || change === "remove-focused") {
					const result: unknown = await response.json();
					assert.ok(typeof result === "object" && result !== null && "comments" in result && "pins" in result);
					assert.ok(Array.isArray(result.comments));
					expect(result.comments).toStrictEqual(["An unrelated pin", "Retain this comment's marker focus"]);
					assert.ok(Array.isArray(result.pins) && result.pins.length === 2);
					const index = change === "remove" ? 1 : 0;
					const retained: unknown = result.pins[index];
					assert.ok(
						typeof retained === "object" && retained !== null && "index" in retained && retained.index === index,
					);
					await route.fulfill({
						response,
						json: { ...result, comments: [result.comments[index]], pins: [{ ...retained, index: 0 }] },
					});
				} else {
					await route.fulfill({ response });
				}
			});
			await summary.press("Enter");
			try {
				await requested.promise;
				await frame.scrollIntoViewIfNeeded();
				await expect(marker).toBeInViewport();
				await marker.focus();
				await expect(marker).toBeFocused();
				await focus.focus();
				await expect(focus).toBeFocused();
				if (change) {
					await root.evaluate((node) => {
						node.dataset["frameMessage"] = "hold";
					});
				}
			} finally {
				release.resolve();
			}
			await expect.poll(() => entry.evaluate((node) => node.isConnected)).toBe(false);
			if (change) {
				await expect(root).toHaveAttribute("data-message-pending", "");
				await expect.soft(summary).toBeFocused();
				if (moveFocus) {
					await editor.focus();
				}
				await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
			}
			const expected = change === "remove-focused" ? summary : focus;
			await expect.soft(moveFocus ? editor : expected).toBeFocused();
			await entry.dispose();
			await summary.press("Enter");
			await expect(page.getByRole("list", { name: "Submitted annotations" })).toBeHidden();
		};
		await checkRead(marker);
		await checkRead(editor);
		await pick.click();
		await expect(frame.contentFrame().getByRole("heading", { name: "Demo report" })).toBeFocused();
		await frame.contentFrame().getByRole("heading", { name: "Monthly statements" }).click();
		await editor.fill("An unrelated pin");
		await page.getByRole("button", { name: "Add comment" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		await checkRead(marker, "remove");
		await checkRead(marker, "add", true);
		await checkRead(marker, "remove-focused");
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps Locate on its annotation across a pending Comments read in ${tuiMode} Pi`, async ({ page }) => {
		await holdFrameGeometry(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-locate-read-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const target = frame.contentFrame().getByRole("heading", { name: "Demo report" });
		await pick.click();
		await expect(target).toBeFocused();
		await page.keyboard.press("Enter");
		await page.getByRole("textbox", { name: "Element comment" }).fill("Locate this annotation");
		await page.getByRole("button", { name: "Add comment" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		const summary = page.getByText("Comments", { exact: true });
		const locate = page.getByRole("button", { name: "Locate Demo report" });
		const marker = page.getByRole("button", { name: /^Show comment on Demo report/u });
		const root = page.locator("html");
		const checkRead = async (keepFocus: boolean, changeWatch = false) => {
			const requested = Promise.withResolvers<void>();
			const releaseRead = Promise.withResolvers<void>();
			await routeNextComment(page, "read", async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				requested.resolve();
				await releaseRead.promise;
				if (changeWatch) {
					const result: unknown = await response.json();
					assert.ok(typeof result === "object" && result !== null && "comments" in result && "pins" in result);
					expect(result.comments).toStrictEqual(["Another annotation", "Locate this annotation"]);
					assert.ok(Array.isArray(result.pins) && result.pins.length === 2);
					const retained: unknown = result.pins[1];
					assert.ok(typeof retained === "object" && retained !== null && "index" in retained && retained.index === 1);
					await route.fulfill({
						response,
						json: { ...result, comments: ["Locate this annotation"], pins: [{ ...retained, index: 0 }] },
					});
				} else {
					await route.fulfill({ response });
				}
			});
			await summary.press("Enter");
			const original = await locate.elementHandle();
			let locateWatch = "";
			try {
				await requested.promise;
				await locate.evaluate((node) => {
					node.addEventListener(
						"click",
						() => {
							document.documentElement.dataset["frameMessage"] = "hold";
						},
						{ once: true },
					);
				});
				await locate.press("Enter");
				await expect(root).toHaveAttribute("data-message-pending", "");
				locateWatch = (await root.getAttribute("data-message-watch")) ?? "";
				await expect(locate).toBeFocused();
				if (!keepFocus) {
					await summary.focus();
				}
			} finally {
				releaseRead.resolve();
			}
			await expect.poll(() => original.evaluate((node) => node.isConnected)).toBe(false);
			await expect.soft(keepFocus ? locate : summary).toBeFocused();
			if (changeWatch) {
				assert.notEqual(locateWatch, "");
				await expect(root).not.toHaveAttribute("data-message-watch", locateWatch);
			}
			await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
			await expect.soft(keepFocus ? marker : summary).toBeFocused();
			await original.dispose();
			await summary.press("Enter");
			await expect(locate).toBeHidden();
		};
		await checkRead(true);
		await checkRead(false);
		await pick.click();
		await expect(target).toBeFocused();
		await frame.contentFrame().getByText("Quarterly breakdown", { exact: true }).click();
		await page.getByRole("textbox", { name: "Element comment" }).fill("Another annotation");
		await page.getByRole("button", { name: "Add comment" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		await checkRead(true, true);
		await frame.scrollIntoViewIfNeeded();
		await marker.focus();
		await expect(marker).toBeFocused();
		await frame.evaluate(async (node) => {
			const loaded = Promise.withResolvers<void>();
			node.addEventListener(
				"load",
				() => {
					loaded.resolve();
				},
				{ once: true },
			);
			node.setAttribute("src", node.getAttribute("src") ?? "");
			await loaded.promise;
		});
		await expect.soft(summary).toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`does not reclaim focus on delayed Pick begin in ${tuiMode} Pi`, async ({ page }) => {
		await page.addInitScript(() => {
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
						data.kind !== "pick"
					) {
						return;
					}
					event.stopImmediatePropagation();
					barrier.abort();
					const { source, origin } = event;
					document.documentElement.dataset["pickHeld"] = "true";
					addEventListener(
						"release-pick",
						() => {
							dispatchEvent(new MessageEvent("message", { data, source, origin }));
						},
						{ once: true },
					);
				},
				{ capture: true, signal: barrier.signal },
			);
		});
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-begin-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const inside = frame.contentFrame().locator("html");
		await expect(inside).toHaveAttribute("data-pick-held", "true");
		const comments = page.getByText("Comments", { exact: true });
		await comments.focus();
		await inside.evaluate(() => dispatchEvent(new Event("release-pick")));
		const first = frame.contentFrame().getByRole("heading", { name: "First target", exact: true });
		await expect(first).toHaveJSProperty("tabIndex", 0);
		await expect.soft(comments).toBeFocused();
		await first.click();
		await expect(page.getByRole("region", { name: "Element pin" })).toContainText("First target");
		await closeReview(page);
		await terminal.quit();
	});

	for (const move of ["away", "away and back"] as const) {
		test(`rejects a delayed selection after focus moves ${move} and accepts fresh input in ${tuiMode} Pi`, async ({
			page,
		}) => {
			await page.addInitScript((returnToFrame) => {
				const barrier = new AbortController();
				addEventListener(
					"message",
					(event) => {
						const data: unknown = event.data;
						const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
						if (
							!frame ||
							event.source !== frame.contentWindow ||
							typeof data !== "object" ||
							data === null ||
							!("kind" in data) ||
							data.kind !== "select"
						) {
							return;
						}
						event.stopImmediatePropagation();
						barrier.abort();
						const held = new MessageEvent("message", { data, source: event.source, origin: event.origin });
						document.documentElement.dataset["pickHeld"] = "true";
						addEventListener(
							"release-pick",
							() => {
								document.querySelector<HTMLElement>("#comments summary")?.focus({ preventScroll: true });
								if (returnToFrame) {
									frame.focus({ preventScroll: true });
								}
								dispatchEvent(held);
							},
							{ once: true },
						);
					},
					{ capture: true, signal: barrier.signal },
				);
			}, move === "away and back");
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-focus-"));
			await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
			await pick.click();
			await pairPreview(page, terminal);
			await pick.click();
			const frame = page.getByTitle("Limited source-derived preview", { exact: true });
			const preview = frame.contentFrame();
			await expect(preview.getByRole("heading", { name: "First target" })).toBeFocused();
			await page.keyboard.press("Enter");
			const root = page.locator("html");
			await expect(root).toHaveAttribute("data-pick-held", "true");
			await root.evaluate(() => dispatchEvent(new Event("release-pick")));
			const composer = page.getByRole("region", { name: "Element pin" });
			await expect(composer).toBeHidden();
			await expect(move === "away" ? page.getByText("Comments", { exact: true }) : frame).toBeFocused();
			const next = preview.getByText("Disclosure", { exact: true });
			await (move === "away" ? next.click() : next.press("Enter"));
			await expect(composer).toContainText("Disclosure");
			await expect(composer.getByRole("textbox")).toBeFocused();
			await closeReview(page);
			await terminal.quit();
		});
	}

	test(`does not reclaim focus after a pending Pick authority check in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-authority-focus-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		const source = page.getByRole("button", { name: "Exact source", exact: true });
		const heading = page
			.getByTitle("Limited source-derived preview", { exact: true })
			.contentFrame()
			.getByRole("heading", { name: "Demo report", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await expect(pick).toBeEnabled();
		const leaveDuringCheck = async (interact: () => Promise<void>) => {
			const requested = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			await routeNextComment(page, "check", async (route) => {
				requested.resolve();
				await release.promise;
				await route.continue();
			});
			try {
				await interact();
				await requested.promise;
				await source.focus();
			} finally {
				release.resolve();
			}
			await expect(pick).toBeEnabled();
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await expect(source).toBeFocused();
			await expect(page.getByRole("region", { name: "Element pin" })).toBeHidden();
		};
		await leaveDuringCheck(() => pick.press("Enter"));
		await pick.press("Enter");
		await expect(heading).toBeFocused();
		await leaveDuringCheck(() => page.keyboard.press("Enter"));
		await closeReview(page);
		await terminal.quit();
	});

	for (const next of ["start picking", "confirm a target"] as const) {
		test(`retires a pending check to ${next} on a tab round trip in ${tuiMode} Pi`, async ({ context, page }) => {
			if (next === "confirm a target") {
				await page.addInitScript(() => {
					if (parent !== document.defaultView) {
						addEventListener("blur", (event) => {
							if (event.isTrusted && !document.hasFocus()) {
								document.documentElement.dataset["windowBlurred"] = "yes";
							}
						});
						return;
					}
					const held: { blur?: MessageEvent<unknown> } = {};
					addEventListener(
						"message",
						(event) => {
							const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe");
							const data: unknown = event.data;
							if (
								event.source === frame?.contentWindow &&
								typeof data === "object" &&
								data !== null &&
								"kind" in data &&
								data.kind === "focus-lost"
							) {
								event.stopImmediatePropagation();
								held.blur = new MessageEvent("message", { data, origin: event.origin, source: event.source });
								document.documentElement.dataset["frameBlurHeld"] = "yes";
							}
						},
						true,
					);
					addEventListener("release-frame-blur", () => {
						if (held.blur) {
							dispatchEvent(held.blur);
						}
					});
				});
			}
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-authority-tab-"));
			await using terminal = launchPi(tuiMode, scratch.path, "initial");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
			const frame = page.getByTitle("Limited source-derived preview", { exact: true });
			const heading = frame.contentFrame().getByRole("heading", { name: "Demo report", exact: true });
			await pick.click();
			await pairPreview(page, terminal);
			await expect(pick).toBeEnabled();
			const cdp = await context.newCDPSession(page);
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
			await page.bringToFront();
			if (next === "confirm a target") {
				await pick.press("Enter");
				await expect(heading).toBeFocused();
			}
			const held = Promise.withResolvers<unknown>();
			const release = Promise.withResolvers<void>();
			await routeNextComment(page, "check", async (route) => {
				try {
					const response = await route.fetch();
					held.resolve(await response.json());
					await release.promise;
					await route.fulfill({ response });
				} catch (error) {
					held.reject(error);
					throw error;
				}
			});
			const origin: { element?: JSHandle<Element | null> } = {};
			try {
				await (next === "start picking" ? pick.press("Enter") : page.keyboard.press("Enter"));
				expect(await held.promise).toStrictEqual({ kind: "checked" });
				// Let the rendering update caused by disabling Pick finish before recording the held check's focus.
				const active = await page.evaluateHandle(() => {
					const { promise, resolve } = Promise.withResolvers<Element | null>();
					requestAnimationFrame(() => {
						requestAnimationFrame(() => {
							resolve(document.activeElement);
						});
					});
					return promise;
				});
				origin.element = active;
				const isOriginActive = () => page.evaluate((node) => document.activeElement === node, active);
				if (next === "confirm a target") {
					expect(await frame.evaluate((node) => document.activeElement === node)).toBe(true);
				}
				const foreground = await context.newPage();
				try {
					await foreground.bringToFront();
					await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
					expect(await isOriginActive()).toBe(true);
					if (next === "confirm a target") {
						await expect(frame.contentFrame().locator("html")).toHaveAttribute("data-window-blurred", "yes");
					}
					await page.bringToFront();
					await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
					expect(await isOriginActive()).toBe(true);
					if (next === "confirm a target") {
						await expect(page.locator("html")).toHaveAttribute("data-frame-blur-held", "yes");
					}
				} finally {
					await foreground.close();
				}
			} finally {
				release.resolve();
			}
			await expect(pick).toBeEnabled();
			const outcome = await page.evaluate(
				(node) => ({
					keptFocus: document.activeElement === node,
					picking: document.querySelector("#pick-element")?.getAttribute("aria-pressed"),
					composerHidden: document.querySelector<HTMLElement>("#comment-composer")?.hidden,
				}),
				origin.element,
			);
			await origin.element.dispose();
			expect.soft(outcome).toStrictEqual({ keptFocus: true, picking: "false", composerHidden: true });
			await page.evaluate(() => dispatchEvent(new Event("release-frame-blur")));
			await closeReview(page);
			await terminal.quit();
		});
	}

	for (const owner of ["Locate", "an unrelated control"] as const) {
		test(`handles frame reload while ${owner} has focus in ${tuiMode} Pi`, async ({ page }) => {
			await holdFrameGeometry(page);
			await holdRenditionLoad(page);
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-locate-reload-"));
			await using terminal = launchPi(tuiMode, scratch.path, "initial");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
			const frame = page.getByTitle("Limited source-derived preview", { exact: true });
			const heading = frame.contentFrame().getByRole("heading", { name: "Demo report", exact: true });
			const summary = page.getByText("Comments", { exact: true });
			const source = page.getByRole("button", { name: "Exact source", exact: true });
			const marker = page.getByRole("button", { name: /^Show comment on Demo report/u });
			const locate = page.getByRole("button", { name: "Locate Demo report", exact: true });
			const root = page.locator("html");
			await pick.click();
			await pairPreview(page, terminal);
			await expect(pick).toBeEnabled();
			await pick.press("Enter");
			await expect(heading).toBeFocused();
			await page.keyboard.press("Enter");
			await page.getByRole("textbox", { name: "Element comment" }).fill("Pin before reloading");
			await page.getByRole("button", { name: "Add comment" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
			await frame.scrollIntoViewIfNeeded();
			await marker.click();
			await expect(locate).toBeFocused();
			await root.evaluate((node) => {
				node.dataset["frameMessage"] = "hold";
			});
			await locate.press("Enter");
			await expect(root).toHaveAttribute("data-message-pending", "");
			if (owner !== "Locate") {
				await source.focus();
			}
			await root.evaluate((node) => {
				node.dataset["holdRenditionLoad"] = "hold";
			});
			const fallback = owner === "Locate" ? summary : source;
			await heading.evaluate(() => {
				location.reload();
			});
			await expect(root).toHaveAttribute("data-hold-rendition-load", "held");
			await expect(locate).toBeDisabled();
			await expect.soft(fallback).toBeFocused();
			await root.evaluate(() => dispatchEvent(new Event("release-frame-message")));
			await expect(marker).toBeHidden();
			await root.evaluate(() => dispatchEvent(new Event("release-rendition-load")));
			await expect(locate).toBeEnabled();
			await expect.soft(fallback).toBeFocused();
			await locate.press("Enter");
			await expect(marker).toBeFocused();
			await closeReview(page);
			await terminal.quit();
		});
	}

	test(`cancels picking without taking Escape from unrelated shell controls in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-escape-focus-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		const source = page.getByRole("button", { name: "Exact source", exact: true });
		const heading = page
			.getByTitle("Limited source-derived preview", { exact: true })
			.contentFrame()
			.getByRole("heading", { name: "Demo report", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await expect(pick).toBeEnabled();
		const checkEscape = async (control: Readonly<Locator>, ownsEscape: boolean) => {
			await pick.press("Enter");
			await expect(heading).toBeFocused();
			await control.evaluate(() => {
				addEventListener(
					"keydown",
					(event) => {
						document.documentElement.dataset["escapePrevented"] = String(event.defaultPrevented);
					},
					{ once: true },
				);
			});
			await control.press("Escape");
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await expect.soft(page.locator("html")).toHaveAttribute("data-escape-prevented", String(ownsEscape));
			await expect.soft(control).toBeFocused();
		};
		await checkEscape(source, false);
		await checkEscape(pick, true);
		await closeReview(page);
		await terminal.quit();
	});

	for (const [reason, focused] of [
		["unavailable", "marker"],
		["unavailable", "Locate"],
		["unavailable", "shell control"],
		["binding-changed", "marker"],
		["binding-changed", "Locate"],
		["binding-changed", "shell control"],
	] as const) {
		const teardown = reason === "unavailable" ? "review expiry" : "binding change";
		test(`recovers ${focused} focus on ${teardown} in ${tuiMode} Pi`, async ({ page }) => {
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-expiry-"));
			await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
			await pick.click();
			await pairPreview(page, terminal);
			await pick.click();
			const frame = page.getByTitle("Limited source-derived preview", { exact: true });
			await expect(frame.contentFrame().getByRole("heading", { name: "Harbour walking routes" })).toBeFocused();
			await page.keyboard.press("Enter");
			const editor = page.getByRole("textbox", { name: "Element comment" });
			await editor.fill("Pin before expiry");
			await page.getByRole("button", { name: "Add comment" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
			await expect(editor).toBeEditable();
			const requested = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			await routeNextComment(page, "read", async (route) => {
				const read = new URLSearchParams(route.request().postData() ?? "");
				expect(read.get("action")).toBe("read");
				requested.resolve();
				await release.promise;
				if (reason === "binding-changed") {
					await publishLaterPreview(terminal, 2);
				} else {
					const close = new URLSearchParams(read);
					close.set("action", "close");
					const closed = await route.fetch({ postData: close.toString() });
					expect(await closed.json()).toStrictEqual({ kind: "closed" });
				}
				const response = await route.fetch();
				expect(await response.json()).toStrictEqual({ kind: "error", reason });
				await route.fulfill({ response });
			});
			const summary = page.getByText("Comments", { exact: true });
			const marker = page.getByRole("button", { name: /^Show comment on Harbour walking routes/u });
			const source = page.getByRole("button", { name: "Exact source", exact: true });
			const locate = page.getByRole("button", { name: "Locate Harbour walking routes", exact: true });
			const control = { marker, Locate: locate, "shell control": source }[focused];
			try {
				await summary.press("Enter");
				await requested.promise;
				await frame.scrollIntoViewIfNeeded();
				await control.focus();
				await expect(control).toBeFocused();
			} finally {
				release.resolve();
			}
			await expect(page.locator("#comment-status")).toContainText(
				reason === "unavailable" ? "Review ended." : "The binding changed.",
			);
			await expect(marker).toBeHidden();
			await expect(locate).toBeHidden();
			await expect.soft(focused === "shell control" ? source : summary).toBeFocused();
			await terminal.quit();
		});
	}

	test(`distinguishes equal target labels in the composer in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-labels-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const headings = preview.getByRole("heading", { name: /^Total/u });
		await expect(headings).toHaveCount(3);
		const confirmation = async (index: number, label: string) => {
			await pick.click();
			await expect(headings.nth(index)).toHaveJSProperty("tabIndex", 0);
			await headings.nth(index).click();
			const description = page.getByRole("textbox", { name: "Element comment" });
			const ordinal = page.locator("#comment-target strong");
			await expect(description).toBeFocused();
			await expect(ordinal).toHaveText(/^Target [1-9][0-9]*$/u);
			const target = await ordinal.textContent();
			await expect(description).toHaveAccessibleDescription(`${target} ${label}`);
			return target;
		};
		const ordinals = [
			await confirmation(0, "Total"),
			await confirmation(1, "Total"),
			await confirmation(2, "Total (target 1 of 2)"),
		];
		expect(new Set(ordinals).size).toBe(3);
		await closeReview(page);
		await terminal.quit();
	});
}
