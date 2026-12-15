import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { on, once } from "node:events";
import { mkdtempDisposable, readFile, readdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { FrameLocator, JSHandle, Locator, Page, Request, Route } from "@playwright/test";
import pMap from "p-map";

import type { ReviewFixturePhase } from "./private-review-terminal.ts";

function launchPi(tuiMode: "regular" | "fullscreen", scratch: string, phase: ReviewFixturePhase) {
	const child = fork(new URL("private-review-terminal.ts", import.meta.url), [tuiMode, scratch, phase], {
		env: { ...process.env, PI_OFFLINE: "1", TMPDIR: scratch, TMP: scratch, TEMP: scratch },
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	assert.ok(child.stderr);
	let diagnostic = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		diagnostic += chunk;
	});
	const lifetime = new AbortController();
	const exited: Promise<readonly unknown[]> = once(child, "close");
	child.once("close", (code, signal) => {
		lifetime.abort(new Error(`code: ${code ?? "none"}; signal: ${signal ?? "none"}`));
	});
	const messages: AsyncIterator<readonly unknown[]> = on(child, "message", { signal: lifetime.signal });
	return {
		send: (input: string | object) => child.send(input),
		command: (input: string) => {
			child.send(`\u001B[200~${input}\u001B[201~`);
			child.send("\r");
		},
		async reply(kind: string): Promise<unknown> {
			const next = await messages.next().catch((error: unknown) => {
				const close: unknown = lifetime.signal.reason;
				if (close instanceof Error && error instanceof Error && error.cause === close) {
					const message = `Pi terminal fixture closed while awaiting ${kind} (${close.message})`;
					throw new Error([message, diagnostic.trim()].filter(Boolean).join("\n"), { cause: error });
				}
				throw error;
			});
			assert.ok(next.done !== true);
			const [message] = next.value;
			assert.ok(typeof message === "object" && message !== null && "kind" in message && "value" in message);
			assert.equal(message.kind, kind);
			return message.value;
		},
		async quit(): Promise<void> {
			this.command("/quit");
			const [code] = await exited;
			expect(code).toBe(0);
		},
		async [Symbol.asyncDispose](): Promise<void> {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

test("reports a Pi terminal fixture exit before ready", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-fixture-exit-"));
	await using terminal = launchPi("fullscreen", join(scratch.path, "missing"), "initial");

	await assert.rejects(terminal.reply("ready"), {
		message: /^Pi terminal fixture closed while awaiting ready \(code: 1; signal: none\)\n[\s\S]*ENOENT.*missing/u,
	});
});

async function openPreview(
	page: Readonly<Pick<Page, "goto">>,
	terminal: Readonly<Pick<ReturnType<typeof launchPi>, "send" | "reply">>,
): Promise<void> {
	const opened = terminal.reply("opened");
	terminal.send({ openPreview: true });
	const url = await opened;
	assert.ok(typeof url === "string");
	expect(await terminal.reply("preview-ready")).toBe(true);
	await page.goto(url);
}

async function pairPreview(
	page: Readonly<Pick<Page, "locator" | "getByRole">>,
	terminal: Readonly<Pick<ReturnType<typeof launchPi>, "send" | "reply">>,
): Promise<void> {
	const pairingCode = page.locator("#pairing-code");
	await expect(pairingCode).toHaveText(/^[a-f0-9]{8}$/u);
	const code = await pairingCode.textContent();
	assert.ok(code !== null);
	const [first, ...remaining] = code;
	assert.ok(first !== undefined);
	const entry = terminal.reply("pairing-entry");
	terminal.send({ watchPairingEntry: true });
	terminal.send(first);
	assert.strictEqual(await entry, true);
	const paired = terminal.reply("paired");
	for (const character of remaining) {
		terminal.send(character);
	}
	terminal.send("\r");
	expect(await paired).toBe(true);
	await page.getByRole("button", { name: "Continue review", exact: true }).click();
}

function isEarlierRead(request: Readonly<Pick<Request, "method" | "url" | "postData">>): boolean {
	return (
		request.method() === "POST" &&
		new URL(request.url()).pathname.endsWith("/comments") &&
		new URLSearchParams(request.postData() ?? "").get("action") === "earlier"
	);
}

function earlierPinPage(comment: string) {
	return {
		kind: "earlier",
		pins: [{ annotationId: "annotation_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", version: 1, comment }],
	};
}

async function closeReview(page: Readonly<Pick<Page, "locator" | "getByRole">>): Promise<void> {
	await page.getByRole("button", { name: "Close review" }).click();
	await expect(page.locator("#comment-status")).toHaveText("Review closed.");
}

async function failNextContinue(page: Readonly<Pick<Page, "route">>, failure: "read" | "disconnect"): Promise<void> {
	await page.route(
		"**/comments",
		async (route) => {
			const request = route.request();
			expect(new URLSearchParams(request.postData() ?? "").get("action")).toBe("pair");
			const continued = await route.fetch();
			expect(continued.ok()).toBe(true);
			if (failure === "disconnect") {
				await route.abort();
				return;
			}
			await route.fulfill({ status: 503, json: { kind: "error", reason: "unverified" } });
		},
		{ times: 1 },
	);
}

async function holdFrameGeometry(page: Readonly<Pick<Page, "addInitScript">>): Promise<void> {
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

async function holdRenditionLoad(page: Readonly<Pick<Page, "addInitScript">>): Promise<void> {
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

async function addEarlierPin(
	page: Readonly<Pick<Page, "getByRole" | "locator">>,
	preview: Readonly<Pick<FrameLocator, "getByText">>,
	label: string,
	comment: string,
): Promise<void> {
	await page.getByRole("button", { name: "Pick element", exact: true }).click();
	await expect(page.getByRole("status", { name: "Element picker" })).toContainText("Keyboard:");
	await preview.getByText(label, { exact: true }).click();
	const composer = page.getByRole("region", { name: "Element pin", exact: true });
	const editor = composer.getByRole("textbox", { name: "Element comment", exact: true });
	await editor.fill(comment);
	await composer.getByRole("button", { name: "Add comment", exact: true }).click();
	await expect(editor).toHaveValue("");
	await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
}

async function publishLaterPreview(
	terminal: Readonly<Pick<ReturnType<typeof launchPi>, "reply" | "send">>,
	version: number,
	shape: "targetless" | "source-only" | "targets" = "targets",
): Promise<void> {
	const published = terminal.reply("published-preview");
	terminal.send({ publishLaterPreview: shape });
	expect(await published).toContain(`"version":${version}`);
}

function focusOwner(expected: Readonly<Pick<Element, "id" | "tagName">>): string | undefined {
	if (!document.hasFocus()) {
		return "outside the document";
	}
	const active = document.activeElement;
	if (active === expected) {
		return "expected control";
	}
	if (active === null) {
		return undefined;
	}
	const { id } = active;
	return id === "" ? active.tagName : id;
}

async function clickPagerWithoutFocusing(
	button: Readonly<Pick<Locator, "evaluate" | "click" | "getAttribute">>,
): Promise<void> {
	await button.evaluate((node) => {
		if (!(node instanceof HTMLButtonElement)) {
			throw new Error("Expected an Earlier paging button");
		}
		delete node.dataset["fixturePointerClick"];
		// Suppress Chromium's mouse-down focus default without cancelling the native click.
		node.addEventListener(
			"pointerdown",
			(event) => {
				if (event.isTrusted && event.isPrimary && event.pointerType === "mouse" && event.button === 0) {
					event.preventDefault();
				}
			},
			{ once: true },
		);
		node.addEventListener(
			"click",
			(event) => {
				node.dataset["fixturePointerClick"] = String(
					event.isTrusted && event instanceof PointerEvent && event.pointerType === "mouse" && event.button === 0,
				);
			},
			{ capture: true, once: true },
		);
	});
	await button.click();
	const trustedClick = await button.getAttribute("data-fixture-pointer-click");
	expect(trustedClick, "expected a trusted mouse click").toBe("true");
}

async function roundTripWithSameActiveElement(
	page: Readonly<Pick<Page, "bringToFront" | "evaluate" | "evaluateHandle">>,
	foreground: Readonly<Pick<Page, "bringToFront">>,
): Promise<void> {
	const active = await page.evaluateHandle(() => {
		const { promise, resolve } = Promise.withResolvers<Element | null>();
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				resolve(document.activeElement);
			});
		});
		return promise;
	});
	try {
		await foreground.bringToFront();
		await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
		expect(await page.evaluate((element) => document.activeElement === element, active)).toBe(true);
		await page.bringToFront();
		await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
		expect(await page.evaluate((element) => document.activeElement === element, active)).toBe(true);
	} finally {
		await active.dispose();
	}
}

async function preserveEarlierSelectionDuringSelectedRead(
	page: Readonly<Pick<Page, "route" | "unrouteAll" | "evaluate">>,
	summary: Readonly<Locator>,
	selectedRow: Readonly<Locator>,
	comment: Readonly<Locator>,
	note: string,
): Promise<void> {
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const intercept = async (route: Route) => {
		if (new URLSearchParams(route.request().postData() ?? "").get("action") !== "read") {
			await route.fallback();
			return;
		}
		try {
			const response = await route.fetch();
			expect(response.status()).toBe(200);
			expect(await response.json()).toMatchObject({ kind: "page" });
			arrived.resolve();
			await release.promise;
			await route.fulfill({ response });
		} catch (error) {
			arrived.reject(error);
			throw error;
		}
	};
	await page.route("**/comments", intercept);
	try {
		await summary.click();
		await arrived.promise;
		await expect(comment).toBeVisible();
		const oldSelectedRow = await selectedRow.elementHandle();
		const selected = await comment.evaluateHandle((item) => {
			const text = item.firstChild;
			if (!(text instanceof Text)) {
				throw new Error("Expected earlier comment text");
			}
			document.getSelection()?.setBaseAndExtent(text, 0, text, text.length);
			return item.closest("li");
		});
		try {
			expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(note);
			release.resolve();
			await expect.poll(() => oldSelectedRow.evaluate((node) => node.isConnected)).toBe(false);
			await expect(selectedRow).toBeVisible();
			expect(await comment.evaluate((item, previous) => item.closest("li") === previous, selected)).toBe(true);
			expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(note);
		} finally {
			await Promise.all([oldSelectedRow.dispose(), selected.dispose()]);
		}
	} finally {
		release.resolve();
		await page.unrouteAll({ behavior: "wait" });
	}
}

async function withholdOriginalEntry(scratch: string): Promise<AsyncDisposable & { readonly entry: string }> {
	const artefacts = join(scratch, "agent", "artefacts", "artefacts");
	const [artefact] = await readdir(artefacts);
	assert.ok(artefact !== undefined);
	const entry = join(artefacts, artefact, "versions", "1", "files", "index.html");
	const withheld = join(scratch, "withheld-original-entry");
	await rename(entry, withheld);
	return { entry, [Symbol.asyncDispose]: () => rename(withheld, entry) };
}

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`reads Earlier in targetless Preview without historical payload, but not in Exact source or source-only in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-pins-targetless-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const pick = page.getByRole("button", { name: "Pick element", exact: true, includeHidden: true });
		const note = "Keep the closed path comment readable.";
		await openPreview(page, terminal);
		await pick.click();
		await pairPreview(page, terminal);
		await addEarlierPin(page, preview, "Closed path", note);
		await closeReview(page);
		await publishLaterPreview(terminal, 2, "targetless");
		{
			await using original = await withholdOriginalEntry(scratch.path);
			await expect(readFile(original.entry)).rejects.toHaveProperty("code", "ENOENT");
			await openPreview(page, terminal);
			await expect(preview.getByText("Route preview without targets", { exact: true })).toBeVisible();
			await expect(page.getByTitle("Limited source-derived preview", { exact: true })).toHaveAttribute("sandbox", "");
			await expect(pick).toHaveCount(0);
			await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
			await pairPreview(page, terminal);
			await page.locator("#comments > summary").click();
			const pane = page.locator("#earlier-pins");
			const earlier = pane.getByText("Earlier pins", { exact: true });
			const [historical] = await Promise.all([
				page.waitForResponse((reply) => isEarlierRead(reply.request())),
				earlier.click(),
			]);
			expect(historical.status()).toBe(200);
			const row = pane.getByRole("listitem");
			await expect(row.getByText("Original version 1", { exact: true })).toBeVisible();
			await expect(row.getByText(note, { exact: true })).toBeVisible();
			await expect(row.getByRole("button", { includeHidden: true })).toHaveCount(0);
			await expect(page.locator("#pin-markers button")).toHaveCount(0);
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await expect(pane).toBeHidden();
			await expect(page.locator("#source-version")).toHaveText("Exact source — version 2");
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await expect(pane).toHaveJSProperty("open", false);
			await expect(row).toHaveCount(0);
			let alreadyFailed = false;
			await page.route("**/comments", async (route) => {
				if (!isEarlierRead(route.request())) {
					await route.fallback();
					return;
				}
				if (alreadyFailed) {
					await route.fulfill({ status: 200, json: earlierPinPage(note) });
					return;
				}
				alreadyFailed = true;
				await route.fulfill({ status: 503, json: { kind: "error", reason: "unverified" } });
			});
			try {
				await earlier.click();
				const pager = pane.getByRole("button", { name: "Newest earlier pins" });
				await expect(pane.getByRole("status")).toHaveText(
					"Could not read checked history. Start again with Newest earlier pins.",
				);
				await expect(pager).toBeEnabled();
				await pager.press("Enter");
				await expect(row.getByText(note, { exact: true })).toBeVisible();
				await expect(pager).toBeFocused();
			} finally {
				await page.unrouteAll({ behavior: "wait" });
			}
			await closeReview(page);
		}
		await publishLaterPreview(terminal, 3, "source-only");
		await openPreview(page, terminal);
		await expect(page.getByRole("button", { name: "Limited source-derived preview", exact: true })).toBeDisabled();
		await page.locator("#comments > summary").click();
		await pairPreview(page, terminal);
		await expect(page.getByText("No comments submitted.")).toBeVisible();
		await expect(page.locator("#earlier-pins")).toHaveCount(0);
		await closeReview(page);
		await terminal.quit();
	});

	test(`shows only submitted earlier pins without Locate or markers in ${tuiMode} Pi`, async ({ page }) => {
		const narrow = tuiMode === "fullscreen";
		await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1360, height: 850 });
		await page.emulateMedia({ colorScheme: narrow ? "dark" : "light", reducedMotion: "reduce" });
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-pins-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const start = page.getByRole("button", { name: "Whole artefact", exact: true });
		const notes = [
			["Field review", "Clarify which route is step-free."],
			["Step-free access", "Label the accessible route."],
			["Ferry times", "Add the operator’s name."],
			["Gate hours", "Check the prior gate hours."],
			["Closed path", "Explain why the former path is closed."],
			["Read the harbour safety note", "Point to the short safety note."],
		] as const;
		await openPreview(page, terminal);
		await start.click();
		await pairPreview(page, terminal);
		const whole = "Original whole-artefact comment stays on its version.";
		await page.getByRole("textbox", { name: "Whole-artefact comment" }).fill(whole);
		await page.getByRole("button", { name: "Add comment" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		await pMap(notes, ([label, comment]) => addEarlierPin(page, preview, label, comment), { concurrency: 1 });
		await closeReview(page);
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await start.click();
		await pairPreview(page, terminal);
		await page.locator("#comments > summary").click();
		const pane = page.locator("#earlier-pins");
		await pane.getByText("Earlier pins", { exact: true }).click();
		await expect(pane.getByRole("listitem")).toHaveCount(notes.length);
		await expect(pane.getByText(whole, { exact: true })).toHaveCount(0);
		await pMap(
			notes,
			async ([, comment]) => {
				const row = pane.getByRole("listitem").filter({ hasText: comment });
				await expect(row.getByText("Original version 1", { exact: true })).toBeVisible();
				await expect(row.getByText(comment, { exact: true })).toBeVisible();
				await expect(row.getByRole("button", { includeHidden: true })).toHaveCount(0);
			},
			{ concurrency: 1 },
		);
		await expect(page.locator("#pin-markers button")).toHaveCount(0);
		await expect(page.getByRole("heading", { name: "Limited source-derived preview — version 2" })).toBeVisible();
		await closeReview(page);
		await terminal.quit();
	});

	test(`reads Earlier only on explicit open and keeps real Add independent in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-independent-add-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let earlierRequests = 0;
		let holdExplicit = false;
		await page.route("**/comments", async (route) => {
			if (!isEarlierRead(route.request())) {
				await route.fallback();
				return;
			}
			earlierRequests++;
			if (!holdExplicit) {
				await route.fallback();
				return;
			}
			try {
				const response = await route.fetch();
				expect(response.status()).toBe(200);
				expect(await response.json()).toStrictEqual({ kind: "earlier", pins: [] });
				held.resolve();
				await release.promise;
				await route.fulfill({ response });
			} catch (error) {
				held.reject(error);
				throw error;
			}
		});
		try {
			const summary = page.locator("#comments > summary");
			const earlier = page.locator("#earlier-pins");
			const editor = page.getByRole("textbox", { name: "Whole-artefact comment" });
			const add = page.getByRole("button", { name: "Add comment" });
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
			const items = page.getByRole("list", { name: "Submitted annotations" }).getByRole("listitem");
			const status = page.locator("#comment-status");
			const expectAdd = async (text: string, code: number) => {
				const completed = page.waitForResponse((response) => {
					const fields = new URLSearchParams(response.request().postData() ?? "");
					return fields.get("action") === "add" && fields.get("comment") === text;
				});
				await add.focus();
				await page.keyboard.press("Enter");
				const response = await completed;
				expect(response.status()).toBe(code);
				if (code === 400) {
					expect(await response.json()).toStrictEqual({ kind: "error", reason: "invalid" });
					await expect(status).toHaveText("This comment was not accepted. Check the text and try again.");
					await expect(editor).toHaveValue(text);
				} else {
					expect(await response.json()).toMatchObject({ kind: "page", saved: true });
					await expect(status).toHaveText("Comment added locally");
					await expect(editor).toHaveValue("");
				}
				await expect(editor).toBeEditable();
				await expect(editor).toBeFocused();
			};
			await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
			await summary.click();
			await expect(page.locator("#comments")).toHaveJSProperty("open", true);
			expect(earlierRequests, "opening Comments must not fetch history").toBe(0);
			await pairPreview(page, terminal);
			await expect(editor).toBeFocused();
			await expect(add).toBeEnabled();
			expect(earlierRequests, "pairing must not fetch history").toBe(0);
			await expect(earlier).toHaveJSProperty("open", false);
			await editor.fill("\t");
			await expectAdd("\t", 400);
			await expect(items).toHaveCount(0);
			await editor.fill("Before opening Earlier.");
			await expectAdd("Before opening Earlier.", 200);
			await expect(items).toHaveText(["Before opening Earlier."]);
			expect(earlierRequests, "selected controls must not fetch history").toBe(0);

			holdExplicit = true;
			await earlier.locator("summary").press("Enter");
			await held.promise;
			await expect(editor).toBeEditable();
			await expect(add).toBeEnabled();
			await pick.click();
			await expect(pick).toHaveAttribute("aria-pressed", "true");
			await pick.click();
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await expect(add).toBeEnabled();
			await editor.fill("\t");
			await expectAdd("\t", 400);
			await expect(items).toHaveText(["Before opening Earlier."]);
			const draft = "Keep this route step-free.";
			await editor.fill("");
			await page.keyboard.type(draft);
			await expect(editor).toHaveValue(draft);
			await expectAdd(draft, 200);
			await expect(items).toHaveText([draft, "Before opening Earlier."]);
			release.resolve();
			await expect(earlier.getByRole("status")).toHaveText("No pins in checked history.");
			await expect(editor).toBeFocused();
			expect(earlierRequests).toBe(1);
			await closeReview(page);
		} finally {
			release.resolve();
			await page.unrouteAll({ behavior: "wait" });
		}
		await terminal.quit();
	});

	test(`keeps one Earlier transport across disclosure collapse and admits selected Add in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-continuation-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const earlier = page.locator("#earlier-pins > summary");
		const comments = page.locator("#comments > summary");
		const historyStatus = page.locator("#earlier-pins-status");
		const historyRows = page.locator("#earlier-pins li");
		const editor = page.getByRole("textbox", { name: "Whole-artefact comment" });
		const add = page.getByRole("button", { name: "Add comment", exact: true });
		const openComments = async () => {
			const [refreshed] = await Promise.all([
				page.waitForResponse(
					(response) => new URLSearchParams(response.request().postData() ?? "").get("action") === "read",
				),
				comments.press("Enter"),
			]);
			expect(refreshed.status(), "selected refresh on Comments open").toBe(200);
			await expect(add).toBeEnabled();
		};
		await expect(add).toBeEnabled();
		await openComments();

		const old = {
			note: "Retired history reply",
			held: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		const current = {
			note: "Current history reply",
			held: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		const views: { view: string | null; capability: string | null; hasCursor: boolean }[] = [];
		const failed: Request[] = [];
		const additions: (string | null)[] = [];
		page.on("requestfailed", (request) => {
			if (isEarlierRead(request)) {
				failed.push(request);
			}
		});
		await page.route("**/comments", async (route) => {
			const fields = new URLSearchParams(route.request().postData() ?? "");
			if (fields.get("action") === "add") {
				additions.push(fields.get("comment"));
			}
			if (!isEarlierRead(route.request())) {
				await route.fallback();
				return;
			}
			const exchange = [old, current][views.length];
			views.push({ view: fields.get("view"), capability: fields.get("capability"), hasCursor: fields.has("cursor") });
			if (!exchange) {
				await route.fallback();
				return;
			}
			exchange.held.resolve();
			await exchange.release.promise;
			await route.fulfill({ status: 200, json: earlierPinPage(exchange.note) });
		});
		try {
			await test.step("hold the original reply and reopen both disclosures", async () => {
				await earlier.press("Enter");
				await old.held.promise;
				await earlier.press("Enter");
				await expect(historyStatus).toHaveText("");
				await earlier.press("Enter");
				await expect(historyStatus).toHaveText("Reading earlier pins…");
				await comments.press("Enter");
				await expect(historyStatus).toHaveText("");
				await openComments();
				await expect(historyStatus).toHaveText("Reading earlier pins…");
			});
			await test.step("admit selected Add once without replacing or aborting the held transport", async () => {
				const draft = "Keep this selected comment.";
				await expect(editor).toBeEditable();
				await editor.fill(draft);
				const [saved] = await Promise.all([
					page.waitForResponse(
						(response) => new URLSearchParams(response.request().postData() ?? "").get("action") === "add",
					),
					add.click(),
				]);
				expect(saved.status()).toBe(200);
				expect(await saved.json()).toMatchObject({ kind: "page", saved: true });
				await expect(editor).toBeEditable();
				await expect(page.locator("#submitted-annotations li")).toHaveText([draft]);
				expect(additions).toStrictEqual([draft]);
				expect(views).toHaveLength(1);
				expect(failed).toStrictEqual([]);
			});
			await test.step("discard the retired reply and publish only the current reply", async () => {
				const finished = page.waitForEvent("requestfinished", isEarlierRead);
				old.release.resolve();
				await Promise.all([finished, current.held.promise]);
				await expect(historyRows).toHaveCount(0);
				const [retired, replacement] = views;
				expect(views).toHaveLength(2);
				expect(replacement).toStrictEqual({
					view: expect.stringMatching(/^[a-f0-9]{64}$/u),
					capability: retired?.capability,
					hasCursor: false,
				});
				expect(replacement?.view).not.toBe(retired?.view);
				current.release.resolve();
				await expect(historyRows).toHaveText([`Original version 1${current.note}`]);
				await expect(editor).toBeFocused();
				expect(failed).toStrictEqual([]);
			});
		} finally {
			old.release.resolve();
			current.release.resolve();
			await page.unrouteAll({ behavior: "wait" });
		}
		await closeReview(page);
		await terminal.quit();
	});

	test(`retires Earlier on a coalesced disclosure close and reopen in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-coalesced-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const note = "Keep this historical pin visible.";
		const retiredNote = "Do not render this retired pin.";
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const add = page.getByRole("button", { name: "Add comment", exact: true });
		const pane = page.locator("#earlier-pins");
		await page.locator("#comments > summary").click();
		await expect(add).toBeEnabled();
		const expectedRows = [`Original version 1${note}`];
		const outcomes = await pMap(
			["earlier-pins", "comments"],
			async (disclosure) => {
				if (disclosure === "comments") {
					await page.getByRole("button", { name: "Exact source", exact: true }).click();
					await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
				}
				const list = pane.locator("ol");
				const rows = list.locator("li");
				const watched = await list.evaluateHandle((element) => {
					const rendered = Promise.withResolvers<(string | null)[]>();
					let didRender = false;
					const observer = new MutationObserver((records) => {
						const inserted = records.flatMap(({ addedNodes }) => Array.from(addedNodes, (row) => row.textContent));
						if (inserted.length > 0) {
							didRender = true;
							rendered.resolve(inserted);
							observer.disconnect();
						}
					});
					observer.observe(element, { childList: true });
					return {
						rendered: rendered.promise,
						hasRendered: () => didRender,
						stop: () => {
							observer.disconnect();
							rendered.resolve([]);
						},
					};
				});
				const original = { held: Promise.withResolvers<Request>(), release: Promise.withResolvers<void>() };
				const replacement = { held: Promise.withResolvers<Request>(), release: Promise.withResolvers<void>() };
				const requests: Request[] = [];
				let releasedOriginal = false;
				let prematureReplacement = false;
				await page.route("**/comments", async (route) => {
					const request = route.request();
					if (!isEarlierRead(request)) {
						await route.fallback();
						return;
					}
					const exchange = [original, replacement][requests.length];
					requests.push(request);
					prematureReplacement ||= requests.length > 1 && !releasedOriginal;
					if (exchange === undefined) {
						await route.abort();
						return;
					}
					exchange.held.resolve(request);
					await exchange.release.promise;
					await route.fulfill({
						status: 200,
						json: {
							kind: "earlier",
							pins: [
								{
									annotationId: "annotation_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
									version: 1,
									comment: exchange === original ? retiredNote : note,
								},
							],
						},
					});
				});
				try {
					await expect(pane).toHaveJSProperty("open", false);
					await pane.locator("summary").click();
					const held = await original.held.promise;
					await expect(pane.getByRole("status")).toHaveText("Reading earlier pins…");
					const toggle = await page.locator(`#${disclosure}`).evaluate(async (element) => {
						if (!(element instanceof HTMLDetailsElement)) {
							throw new TypeError("Expected a native disclosure");
						}
						const notification = Promise.withResolvers<{ oldState: string; newState: string; trusted: boolean }>();
						element.addEventListener(
							"toggle",
							(event) => {
								notification.resolve({ oldState: event.oldState, newState: event.newState, trusted: event.isTrusted });
							},
							{ once: true },
						);
						const states = [element.open];
						element.open = false;
						states.push(element.open);
						element.open = true;
						states.push(element.open);
						return { states, notification: await notification.promise };
					});
					expect(toggle).toStrictEqual({
						states: [true, false, true],
						notification: { oldState: "open", newState: "open", trusted: true },
					});
					await expect(add).toBeEnabled();
					await expect(preview.getByText("Step-free access", { exact: true })).toBeVisible();
					expect(requests).toStrictEqual([held]);
					const finished = page.waitForEvent("requestfinished", (request) => request === held);
					const published = watched.evaluate(async ({ rendered }) => ({ rows: await rendered }));
					releasedOriginal = true;
					original.release.resolve();
					const first = await Promise.race([published, replacement.held.promise]);
					await finished;
					if ("rows" in first) {
						return { disclosure, publishedBeforeReplacement: first.rows, requests: requests.length };
					}
					await expect(rows).toHaveCount(0);
					const requested = new URLSearchParams(held.postData() ?? "");
					const refreshed = new URLSearchParams(first.postData() ?? "");
					expect(requested.get("capability")).toMatch(/^[a-f0-9]{64}$/u);
					expect(requested.get("view")).toMatch(/^[a-f0-9]{64}$/u);
					expect(requested.has("cursor")).toBe(false);
					expect(refreshed.get("view")).toMatch(/^[a-f0-9]{64}$/u);
					expect({
						capability: refreshed.get("capability"),
						cursor: refreshed.has("cursor"),
						newView: refreshed.get("view") !== requested.get("view"),
					}).toStrictEqual({
						capability: requested.get("capability"),
						cursor: false,
						newView: true,
					});
					expect(prematureReplacement).toBe(false);
					expect(
						await watched.evaluate(({ hasRendered }) => hasRendered()),
						"the retired reply must not insert rows",
					).toBe(false);
					replacement.release.resolve();
					await expect(published).resolves.toStrictEqual({ rows: expectedRows });
					await expect(rows).toHaveText(expectedRows);
					return { disclosure, publishedBeforeReplacement: [], requests: requests.length };
				} finally {
					original.release.resolve();
					replacement.release.resolve();
					await page.unrouteAll({ behavior: "wait" });
					await watched.evaluate(({ stop }) => {
						stop();
					});
					await watched.dispose();
				}
			},
			{ concurrency: 1 },
		);
		await closeReview(page);
		await terminal.quit();
		expect(outcomes).toStrictEqual([
			{ disclosure: "earlier-pins", publishedBeforeReplacement: [], requests: 2 },
			{ disclosure: "comments", publishedBeforeReplacement: [], requests: 2 },
		]);
	});

	test(`scopes Earlier to the open disclosure, Preview and current pairing in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-pairing-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const add = page.getByRole("button", { name: "Add comment", exact: true });
		const comments = page.locator("#comments > summary");
		const pane = page.locator("#earlier-pins");
		const earlier = pane.locator("summary");
		const sourceRead = Promise.withResolvers<void>();
		const releaseSource = Promise.withResolvers<void>();
		const closeRead = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		const capabilities: (string | null)[] = [];
		const cancelled: Request[] = [];
		page.on("requestfailed", (request) => {
			if (isEarlierRead(request)) {
				cancelled.push(request);
			}
		});
		const intercept = async (route: Route) => {
			const req = route.request();
			if (!isEarlierRead(req)) {
				await route.fallback();
				return;
			}
			const pending = [sourceRead, closeRead][capabilities.length];
			capabilities.push(new URLSearchParams(req.postData() ?? "").get("capability"));
			if (!pending) {
				await route.fallback();
				return;
			}
			pending.resolve();
			if (pending === sourceRead) {
				await releaseSource.promise;
				await route.fulfill({ status: 200, json: { kind: "earlier", pins: [] } });
				return;
			}
			// Keep Playwright's route held until after observing the browser's own cancellation.
			await releaseClose.promise;
			await route.abort();
		};
		await page.route("**/comments", intercept);
		try {
			await whole.click();
			await comments.press("Enter");
			await earlier.press("Enter");
			await expect(pane.getByRole("status")).toHaveText("Pair with Pi to read earlier pins.");
			expect(capabilities).toStrictEqual([]);
			await pairPreview(page, terminal);
			await sourceRead.promise;
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await expect(pane).toBeHidden();
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await expect(pane).toHaveJSProperty("open", false);
			await expect(add).toBeEnabled();
			await earlier.press("Enter");
			await expect(pane.getByRole("status")).toHaveText("Reading earlier pins…");
			expect(capabilities).toHaveLength(1);
			expect(cancelled).toStrictEqual([]);
			const sourceFinished = page.waitForEvent("requestfinished", isEarlierRead);
			releaseSource.resolve();
			await Promise.all([sourceFinished, closeRead.promise]);
			await closeReview(page);
			await expect
				.poll(() => cancelled.length, { message: "checked Close must abort the held Earlier request" })
				.toBe(1);
			releaseClose.resolve();
			await expect(pane).toHaveJSProperty("open", false);

			await whole.click();
			await comments.press("Enter");
			await pairPreview(page, terminal);
			await expect(add).toBeEnabled();
			expect(capabilities).toStrictEqual([capabilities[0], capabilities[0]]);
			await earlier.press("Enter");
			await expect(pane.getByRole("status")).toHaveText("No pins in checked history.");
			expect(capabilities).toHaveLength(3);
			expect(capabilities[2]).not.toBe(capabilities[0]);
			await closeReview(page);
		} finally {
			releaseSource.resolve();
			releaseClose.resolve();
			await test.step("drain the intercepted Earlier responses", () => page.unrouteAll({ behavior: "wait" }));
		}
		await terminal.quit();
	});

	test(`does not focus a late Earlier failure after a tab round trip in ${tuiMode} Pi`, async ({ context, page }) => {
		await page.addInitScript(() => {
			let shellFocusIns = 0;
			document.addEventListener("focusin", () => {
				document.documentElement.dataset["shellFocusIns"] = String(++shellFocusIns);
			});
		});
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-failure-tab-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		await expect(page.getByRole("button", { name: "Pick element", exact: true })).toBeEnabled();
		await page.locator("#comments > summary").click();
		await expect(page.getByText("No comments submitted.")).toBeVisible();
		await expect(page.getByRole("button", { name: "Add comment" })).toBeEnabled();
		const root = page.locator("html");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const admitted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const intercept = async (route: Route) => {
			if (isEarlierRead(route.request())) {
				admitted.resolve();
				await release.promise;
			}
			await route.fallback();
		};
		const cdp = await context.newCDPSession(page);
		const foreground = await context.newPage();
		await page.route("**/comments", intercept);
		try {
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
			await page.bringToFront();
			await page.locator("#earlier-pins > summary").click();
			await admitted.promise;
			// A shell button receives another focusin on tab return; the opaque frame keeps the shell owner unchanged.
			await frame.contentFrame().getByRole("heading", { name: "Harbour walking routes", exact: true }).click();
			await expect(frame).toBeFocused();
			const shellFocusIns = await root.getAttribute("data-shell-focus-ins");
			await roundTripWithSameActiveElement(page, foreground);
			expect(await root.getAttribute("data-shell-focus-ins")).toBe(shellFocusIns);
			const ended = terminal.reply("viewer-review-ended");
			terminal.send({ endViewerReview: true });
			expect(await ended).toBe(true);
			const unavailable = page.waitForResponse((response) => isEarlierRead(response.request()));
			release.resolve();
			const response = await unavailable;
			expect(response.status()).toBe(404);
			expect(await response.json()).toStrictEqual({ kind: "error", reason: "unavailable" });
			await expect(page.locator("#comment-status")).toHaveText("Review ended. Choose Whole artefact to pair again.");
			await expect(page.getByRole("button", { name: "Add comment" })).toBeDisabled();
			const focus = await frame.evaluate((node) => ({
				keptFrame: document.activeElement === node,
				shellControl: document.activeElement?.id,
			}));
			expect(focus, "a late Earlier failure must not take focus").toStrictEqual({
				keptFrame: true,
				shellControl: "",
			});
		} finally {
			release.resolve();
			await page.unrouteAll({ behavior: "wait" });
			await foreground.close();
		}
		await terminal.quit();
	});

	for (const focused of ["marker", "Locate"] as const) {
		test(`returns focus from a removed ${focused} to Comments on Earlier authority loss in ${tuiMode} Pi`, async ({
			page,
		}) => {
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-failure-focus-"));
			await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			const admitted = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			try {
				await publishLaterPreview(terminal, 2);
				await openPreview(page, terminal);
				const preview = page.getByTitle("Limited source-derived preview", { exact: true });
				await page.getByRole("button", { name: "Pick element", exact: true }).click();
				await pairPreview(page, terminal);
				const selectedNote = "Keep this selected pin until review ends.";
				await addEarlierPin(page, preview.contentFrame(), "Harbour walking routes", selectedNote);
				const summary = page.locator("#comments > summary");
				await Promise.all([
					page.waitForResponse(
						(response) => new URLSearchParams(response.request().postData() ?? "").get("action") === "read",
					),
					summary.click(),
				]);
				await expect(page.getByRole("button", { name: "Add comment" })).toBeEnabled();
				await page.route("**/comments", async (route) => {
					if (isEarlierRead(route.request())) {
						admitted.resolve();
						await release.promise;
					}
					await route.fallback();
				});
				await page.locator("#earlier-pins > summary").click();
				await admitted.promise;
				await expect(page.getByRole("button", { name: "Newest earlier pins" })).toBeDisabled();
				const row = page.locator("#submitted-annotations li");
				await expect(row).toContainText(selectedNote);
				const locate = row.getByRole("button", { name: "Locate Harbour walking routes" });
				const markers = page.locator("#pin-markers button");
				await locate.click();
				await expect(markers).toBeFocused();
				if (focused === "Locate") {
					await page.keyboard.press("Enter");
					await expect(locate).toBeFocused();
				}
				expect(await page.evaluate(() => document.hasFocus())).toBe(true);
				const ended = terminal.reply("viewer-review-ended");
				terminal.send({ endViewerReview: true });
				expect(await ended).toBe(true);
				const unavailable = page.waitForResponse((response) => isEarlierRead(response.request()));
				release.resolve();
				const response = await unavailable;
				expect(response.status()).toBe(404);
				expect(await response.json()).toStrictEqual({ kind: "error", reason: "unavailable" });
				await expect(page.locator("#comment-status")).toHaveText("Review ended. Choose Whole artefact to pair again.");
				await expect(row).toHaveCount(0);
				await expect(markers).toHaveCount(0);
				const active = await summary.evaluate((node) =>
					document.activeElement === node ? "Comments" : document.activeElement?.tagName,
				);
				expect(active, "expiry must return focus from the removed pin control to Comments").toBe("Comments");
			} finally {
				release.resolve();
				try {
					await page.unrouteAll({ behavior: "wait" });
				} finally {
					await terminal.quit();
				}
			}
		});
	}

	test(`preserves row selection across panes and selected marker focus during Earlier in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-selected-row-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Pick element", exact: true }).click();
		await pairPreview(page, terminal);
		const earlierNote = "Keep the earlier access pin.";
		await addEarlierPin(page, preview, "Step-free access", earlierNote);
		await closeReview(page);
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Pick element", exact: true }).click();
		await pairPreview(page, terminal);
		const selectedNote = "Keep this selected comment text.";
		await addEarlierPin(page, preview, "Harbour walking routes", selectedNote);
		await Promise.all([
			page.waitForResponse((response) => {
				const fields = new URLSearchParams(response.request().postData() ?? "");
				return fields.get("action") === "read";
			}),
			page.locator("#comments > summary").click(),
		]);
		await expect(page.getByRole("button", { name: "Add comment" })).toBeEnabled();
		const pane = page.locator("#earlier-pins");
		await pane.locator("summary").click();
		await expect(pane.getByText(earlierNote, { exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		await expect(pane).toBeHidden();
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const intercept = async (route: Route) => {
			if (!isEarlierRead(route.request())) {
				await route.fallback();
				return;
			}
			arrived.resolve();
			await release.promise;
			await route.fulfill({ status: 200, json: earlierPinPage(earlierNote) });
		};
		await page.route("**/comments", intercept);
		try {
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await pane.locator("summary").click();
			await arrived.promise;
			const markers = page.locator("#pin-markers button");
			await expect(markers).toHaveCount(1);
			await expect(pane.getByText(earlierNote, { exact: true })).toHaveCount(0);
			const row = page.getByRole("list", { name: "Submitted annotations" }).getByRole("listitem");
			await expect(row).toContainText(selectedNote);
			const locate = row.getByRole("button", { name: "Locate Harbour walking routes" });
			await locate.click();
			await expect(markers).toBeFocused();
			const marker = await markers.elementHandle();
			const selectedRow = await row.evaluateHandle((item) => {
				const text = item.firstChild;
				if (!(text instanceof Text)) {
					throw new Error("Expected selected comment text");
				}
				document.getSelection()?.setBaseAndExtent(text, 0, text, text.length);
				return item;
			});
			try {
				expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selectedNote);
				await expect(markers).toBeFocused();
				release.resolve();
				await expect(pane.getByText(earlierNote, { exact: true })).toBeVisible();
				await expect(markers).toHaveCount(1);
				await expect(markers).toBeFocused();
				expect(await markers.evaluate((item, previous) => item === previous, marker)).toBe(true);
				expect(await row.evaluate((item, previous) => item === previous, selectedRow)).toBe(true);
				expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selectedNote);
				await markers.press("Enter");
				await expect(locate).toBeFocused();
			} finally {
				await Promise.all([selectedRow.dispose(), marker.dispose()]);
			}
		} finally {
			release.resolve();
			await page.unrouteAll({ behavior: "wait" });
		}
		const details = page.locator("#comments");
		const summary = page.locator("#comments > summary");
		await summary.click();
		await expect(details).not.toHaveAttribute("open", "");
		await preserveEarlierSelectionDuringSelectedRead(
			page,
			summary,
			page.getByRole("list", { name: "Submitted annotations" }).getByRole("listitem"),
			pane.getByText(earlierNote, { exact: true }),
			earlierNote,
		);
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps the same keyboard pager across controlled Earlier pages in ${tuiMode} Pi`, async ({ context, page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-earlier-paging-tab-"));
		await using terminal = launchPi(tuiMode, scratch.path, "earlier-pins");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		interface EarlierReply {
			readonly kind: "earlier";
			readonly pins: readonly { readonly annotationId: string; readonly version: number; readonly comment: string }[];
			readonly cursor?: string;
		}
		const newest: EarlierReply = { kind: "earlier", pins: [], cursor: "1".repeat(64) };
		const nextEmpty: EarlierReply = { kind: "earlier", pins: [], cursor: "2".repeat(64) };
		const restartedNewest: EarlierReply = { kind: "earlier", pins: [], cursor: "4".repeat(64) };
		const restartedNext: EarlierReply = { kind: "earlier", pins: [], cursor: "5".repeat(64) };
		const full: EarlierReply = {
			kind: "earlier",
			pins: Array.from({ length: 10 }, (_, index) => ({
				annotationId: `annotation_aaaaaaaa-aaaa-4aaa-8aaa-${String(10 - index).padStart(12, "0")}`,
				version: 1,
				comment: `Earlier access pin ${10 - index}.`,
			})),
			cursor: "3".repeat(64),
		};
		const note = "Keep the original terminal pin.";
		const last: EarlierReply = {
			kind: "earlier",
			pins: [{ annotationId: "annotation_aaaaaaaa-aaaa-4aaa-8aaa-000000000000", version: 1, comment: note }],
		};
		await publishLaterPreview(terminal, 2);
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		await page.locator("#comments > summary").click();
		const pane = page.locator("#earlier-pins");
		const pager = pane.getByRole("button");
		const status = pane.getByRole("status");
		const editor = page.getByRole("textbox", { name: "Whole-artefact comment" });
		const empty = "No pins in this part of checked history.";
		const exchangePage = async (
			activate: () => Promise<void>,
			json: EarlierReply | { readonly kind: "error"; readonly reason: "unavailable" },
			whileHeld?: () => Promise<void>,
		) => {
			const held = Promise.withResolvers<Request>();
			const deliver = Promise.withResolvers<void>();
			await page.route("**/comments", async (route) => {
				const request = route.request();
				if (!isEarlierRead(request)) {
					await route.fallback();
					return;
				}
				held.resolve(request);
				await deliver.promise;
				await route.fulfill({ status: json.kind === "earlier" ? 200 : 404, json });
			});
			try {
				const [, request] = await Promise.all([activate(), held.promise]);
				await expect(pager).toBeDisabled();
				await whileHeld?.();
				const postData = request.postData();
				const fields = new URLSearchParams(postData ?? "");
				return { postData, cursor: fields.get("cursor"), view: fields.get("view") };
			} finally {
				deliver.resolve();
				await page.unrouteAll({ behavior: "wait" });
			}
		};
		const initial = await exchangePage(() => pane.locator("summary").click(), newest);
		expect(initial.cursor).toBeNull();
		expect(initial.view).toMatch(/^[a-f0-9]{64}$/u);
		await expect(status).toHaveText(empty);
		await expect(pager).toHaveAccessibleName("More earlier pins");
		const originalPager = await pager.elementHandle();
		const cdp = await context.newCDPSession(page);
		const foreground = await context.newPage();
		try {
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
			await page.bringToFront();
			const pressPager = async () => {
				await expect(pager).toBeEnabled();
				await pager.press("Enter");
			};
			const expectSamePagerFocused = async () => {
				await expect(pager).toBeFocused();
				expect(await pager.evaluate((node, original) => node === original, originalPager)).toBe(true);
			};
			const second = await exchangePage(pressPager, nextEmpty, expectSamePagerFocused);
			expect(second).toMatchObject({ cursor: newest.cursor, view: initial.view });
			await expect(status).toHaveText(empty);
			await expect(pager).toBeEnabled();
			await expectSamePagerFocused();
			const third = await exchangePage(pressPager, full, expectSamePagerFocused);
			expect(third).toMatchObject({ cursor: nextEmpty.cursor, view: initial.view });
			const populated = full.pins.map(({ comment }) => `Original version 1${comment}`);
			await expect(pane.getByRole("listitem")).toHaveText(populated);
			await expect(pager).toHaveAccessibleName("More earlier pins");
			await expectSamePagerFocused();

			const refused = await test.step("refuse the continuation without admitting it upstream", async () => {
				await page.route("**/comments", async (route) => {
					if (!isEarlierRead(route.request())) {
						await route.fallback();
						return;
					}
					await route.fulfill({ status: 409, json: { kind: "error", reason: "conflict" } });
				});
				try {
					const [response] = await Promise.all([
						page.waitForResponse((reply) => isEarlierRead(reply.request())),
						pressPager(),
					]);
					expect(response.status()).toBe(409);
					await expect(status).toHaveText("An earlier read is still finishing. Try again with More earlier pins.");
					await expect(pane.getByRole("listitem")).toHaveText(populated);
					await expect(pager).toHaveAccessibleName("More earlier pins");
					await expectSamePagerFocused();
					return response.request().postData();
				} finally {
					await page.unrouteAll({ behavior: "wait" });
				}
			});
			const retried = await exchangePage(pressPager, last, async () => {
				await expectSamePagerFocused();
				await roundTripWithSameActiveElement(page, foreground);
			});
			expect(retried).toStrictEqual({ cursor: full.cursor, view: initial.view, postData: refused });
			await expect(pane.getByRole("listitem")).toHaveText([`Original version 1${note}`]);
			await expect(pane.getByRole("listitem").getByRole("button", { includeHidden: true })).toHaveCount(0);
			await expect(pager).toHaveAccessibleName("Newest earlier pins");
			await expectSamePagerFocused();

			const body = page.locator("body");
			const restarted = await exchangePage(pressPager, restartedNewest, async () => {
				await expectSamePagerFocused();
				await page.getByRole("heading", { name: "Inert artefact preview", exact: true }).click();
				expect(await body.evaluate(focusOwner)).toBe("expected control");
			});
			expect(restarted.cursor).toBeNull();
			expect(restarted.view).toMatch(/^[a-f0-9]{64}$/u);
			expect(restarted.view).not.toBe(initial.view);
			await expect(status).toHaveText(empty);
			expect(await body.evaluate(focusOwner), "paging must not focus the pager again").toBe("expected control");

			const draft = "Keep this selected draft after Earlier paging.";
			await editor.fill(draft);
			const add = page.getByRole("button", { name: "Add comment", exact: true });
			await add.focus();
			const afterRestart = await exchangePage(
				() => clickPagerWithoutFocusing(pager),
				restartedNext,
				async () => {
					await expect(add).toBeFocused();
					await expect(add).toBeEnabled();
					await expect(editor).toBeEditable();
				},
			);
			expect(afterRestart).toMatchObject({ cursor: restartedNewest.cursor, view: restarted.view });
			await expect(pager).toBeEnabled();
			await expect(add).toBeFocused();
			await expect(editor).toHaveValue(draft);

			await editor.focus();
			const expired = await exchangePage(
				() => clickPagerWithoutFocusing(pager),
				{ kind: "error", reason: "unavailable" },
				async () => {
					await expect(editor).toBeFocused();
					const ended = terminal.reply("viewer-review-ended");
					terminal.send({ endViewerReview: true });
					expect(await ended).toBe(true);
				},
			);
			expect(expired).toMatchObject({ cursor: restartedNext.cursor, view: restarted.view });
			await expect(page.locator("#comment-status")).toHaveText("Review ended. Choose Whole artefact to pair again.");
			await expect(pane).toHaveJSProperty("open", false);
			await expect(editor).toBeFocused();
			await expect(editor).toHaveValue(draft);
			await expect(add).toBeDisabled();
		} finally {
			await Promise.all([foreground.close(), originalPager.dispose()]);
		}
		await terminal.quit();
	});
	test(`switches an unsent pin draft to Whole artefact after acknowledged Close in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-close-whole-draft-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		const first = page
			.getByTitle("Limited source-derived preview", { exact: true })
			.contentFrame()
			.getByRole("heading", { name: "First target", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		await expect(first).toBeFocused();
		await page.keyboard.press("Enter");
		const pinEditor = page.getByRole("textbox", { name: "Element comment" });
		await expect(pinEditor).toHaveAccessibleDescription(/First target/u);
		const draft = "Keep this draft as a whole-artefact comment";
		await pinEditor.fill(draft);
		await closeReview(page);
		await expect(pinEditor).toHaveValue(draft);
		await expect(pinEditor).toHaveAccessibleDescription(/choose Pick element again/u);

		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const composer = page.getByRole("region", { name: "Whole artefact" });
		await expect(composer).toBeVisible();
		const editor = composer.getByRole("textbox", { name: "Whole-artefact comment" });
		const add = composer.getByRole("button", { name: "Add comment" });
		await expect(editor).toHaveValue(draft);
		await expect(editor).toHaveJSProperty("readOnly", true);
		await expect(add).toBeDisabled();
		await pairPreview(page, terminal);
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue(draft);
		await expect(add).toBeEnabled();
		const submitted = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await add.click();
		const request = await submitted;
		const body = new URLSearchParams(request.postData() ?? "");
		expect([body.get("action"), body.get("comment"), body.has("pin")]).toStrictEqual(["add", draft, false]);
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		await page.getByText("Comments", { exact: true }).click();
		const comments = page.getByRole("list", { name: "Submitted annotations" });
		await expect(comments.getByRole("listitem")).toHaveText([draft]);
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps a pin draft and exact Add across acknowledged Close in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-close-pin-draft-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const first = preview.getByRole("heading", { name: "First target", exact: true });
		const disclosure = preview.getByText("Disclosure", { exact: true });
		const composer = page.getByRole("region", { name: "Element pin" });
		const editor = composer.getByRole("textbox");
		const add = composer.getByRole("button", { name: "Add comment" });
		const draft = "Keep this pin draft across Close";
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		await expect(first).toBeFocused();
		await page.keyboard.press("Enter");
		await editor.fill(draft);
		await closeReview(page);
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(draft);
		await expect(editor).toHaveAccessibleDescription(/choose Pick element again/u);
		await expect(add).toBeDisabled();
		await pick.click();
		await pairPreview(page, terminal);
		await expect(add).toBeDisabled();
		await pick.click();
		await expect(first).toBeFocused();
		await disclosure.click();
		await expect(editor).toHaveAccessibleDescription(/Disclosure/u);
		await expect(editor).toHaveValue(draft);

		const savedAttempt = Promise.withResolvers<URLSearchParams>();
		await page.route(
			"**/comments",
			async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				savedAttempt.resolve(new URLSearchParams(route.request().postData() ?? ""));
				await route.abort();
			},
			{ times: 1 },
		);
		await add.click();
		const original = await savedAttempt.promise;
		await expect(page.locator("#comment-status")).toContainText("Retry Add comment to check the same submission.");
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(page.locator("#comment-status")).toContainText("Review closed.");
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(draft);
		await expect(add).toBeDisabled();
		await whole.click();
		await pairPreview(page, terminal);
		const replayed = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await add.click();
		const replayRequest = await replayed;
		const replay = new URLSearchParams(replayRequest.postData() ?? "");
		expect(replay.get("capability")).not.toBe(original.get("capability"));
		replay.delete("capability");
		original.delete("capability");
		expect([...replay]).toStrictEqual([...original]);
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		await page.getByText("Comments", { exact: true }).click();
		await expect(page.getByRole("listitem").filter({ hasText: draft })).toHaveCount(1);
		await closeReview(page);
		await terminal.quit();
	});

	test(`preserves the displayed Comments continuation through Pick in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-comment-cursor-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const editor = page.getByRole("textbox", { name: "Whole-artefact comment" });
		const add = page.getByRole("button", { name: "Add comment" });
		await pMap(
			Array.from({ length: 21 }, (_, index) => `Comment ${index + 1}`),
			async (comment) => {
				await editor.fill(comment);
				await add.click();
				await expect(editor).toHaveValue("");
			},
			{ concurrency: 1 },
		);
		await page.getByText("Comments", { exact: true }).click();
		const older = page.getByRole("button", { name: "Older comments" });
		const items = page.getByRole("list", { name: "Submitted annotations" }).getByRole("listitem");
		await older.click();
		const middle = Array.from({ length: 10 }, (_, index) => `Comment ${11 - index}`);
		await expect(items).toHaveText(middle);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		const heading = page
			.getByTitle("Limited source-derived preview", { exact: true })
			.contentFrame()
			.getByRole("heading", { name: "Demo report", exact: true });
		await pick.click();
		await expect(heading).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("textbox", { name: "Element comment" })).toHaveAccessibleDescription(/Demo report/u);
		await expect(items).toHaveText(middle);
		await older.click();
		await expect(items).toHaveText(["Comment 1"]);
		await expect(older).toBeHidden();
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps an owned selection during a Comments read in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-comment-read-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const first = preview.getByRole("heading", { name: "First target", exact: true });
		const disclosure = preview.getByText("Disclosure", { exact: true });
		const editor = page.getByRole("textbox", { name: "Element comment" });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		await expect(first).toBeFocused();
		await page.keyboard.press("Enter");
		await editor.fill("Use the newly selected target");
		await pick.click();
		await expect(first).toBeFocused();
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await page.route(
			"**/comments",
			async (route) => {
				expect(new URLSearchParams(route.request().postData() ?? "").get("action")).toBe("read");
				requested.resolve();
				await release.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		try {
			await page.getByText("Comments", { exact: true }).click();
			await requested.promise;
			await expect(pick).toHaveAttribute("aria-pressed", "true");
			await disclosure.click();
			await expect(pick).toHaveAttribute("aria-pressed", "false");
		} finally {
			release.resolve();
		}
		await expect(editor).toHaveAccessibleDescription(/Disclosure/u);
		await expect(editor).toHaveValue("Use the newly selected target");
		await expect(editor).toBeFocused();
		await page.getByRole("button", { name: "Add comment" }).click();
		await expect(page.getByRole("button", { name: "Locate Disclosure" })).toBeVisible();
		await closeReview(page);
		await terminal.quit();
	});

	test(`clips pin groups to the outer viewport and locates the saved point in ${tuiMode} Pi`, async ({
		page,
		context,
	}) => {
		await holdFrameGeometry(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-outer-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const heading = frame.contentFrame().getByRole("heading", { name: "First target", exact: true });
		await frame.evaluate((node) => {
			node.style.height = "420px";
		});
		const composer = page.getByRole("region", { name: "Element pin" });
		const addPin = async (offsetY: number, comment: string) => {
			await pick.click();
			await expect(heading).toBeFocused();
			await heading.click({ position: { x: 70, y: offsetY } });
			await composer.getByRole("textbox").fill(comment);
			await composer.getByRole("button", { name: "Add comment" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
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
		const upper = page.getByRole("listitem").filter({ hasText: "Upper point" }).getByRole("button");
		const lower = page.getByRole("listitem").filter({ hasText: "Lower point" }).getByRole("button");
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
		await page.getByRole("button", { name: "Close review" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
		await terminal.quit();
	});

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
		await page.route(
			"**/comments",
			async (route) => {
				expect(new URLSearchParams(route.request().postData() ?? "").get("action")).toBe("read");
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
			},
			{ times: 1 },
		);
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

	test(`keeps marker focus through a pending Comments read in ${tuiMode} Pi`, async ({ page }) => {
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
			await page.route(
				"**/comments",
				async (route) => {
					expect(new URLSearchParams(route.request().postData() ?? "").get("action")).toBe("read");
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
				},
				{ times: 1 },
			);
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
			await page.route(
				"**/comments",
				async (route) => {
					expect(new URLSearchParams(route.request().postData() ?? "").get("action")).toBe("read");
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
				},
				{ times: 1 },
			);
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

	for (const next of ["start picking", "confirm a target"] as const) {
		test(`checks an idle Pi review before trying to ${next} in ${tuiMode} Pi`, async ({ page }) => {
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-idle-review-"));
			await using terminal = launchPi(tuiMode, scratch.path, "initial");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
			const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
			const heading = page
				.getByTitle("Limited source-derived preview", { exact: true })
				.contentFrame()
				.getByRole("heading", { name: "Demo report", exact: true });
			const editor = page.getByRole("textbox", { name: "Element comment" });
			const draft = "Unsubmitted text to keep";
			await pick.click();
			await pairPreview(page, terminal);
			await expect(pick).toBeEnabled();
			await pick.press("Enter");
			await expect(heading).toBeFocused();
			if (next === "start picking") {
				await page.keyboard.press("Enter");
				await editor.fill(draft);
			}
			const ended = terminal.reply("viewer-review-ended");
			terminal.send({ endViewerReview: true });
			expect(await ended).toBe(true);
			await (next === "start picking" ? pick.press("Enter") : page.keyboard.press("Enter"));
			await expect(page.locator("#comment-status")).toContainText("Review ended.");
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await expect(whole).toBeFocused();
			if (next === "start picking") {
				await expect(editor).toHaveAccessibleDescription(/choose Pick element again/u);
				await expect(editor).toHaveValue(draft);
				await expect(editor).toBeEnabled();
				await expect(editor).toHaveJSProperty("readOnly", true);
				await expect(page.getByRole("button", { name: "Add comment" })).toBeDisabled();
			} else {
				await expect(editor).toBeHidden();
			}
			await pick.click();
			await pairPreview(page, terminal);
			await expect(pick).toBeEnabled();
			await pick.press("Enter");
			await expect(heading).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(editor).toBeFocused();
			await expect(editor).toHaveValue(next === "start picking" ? draft : "");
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
			await page.route(
				"**/comments",
				async (route) => {
					expect(new URLSearchParams(route.request().postData() ?? "").get("action")).toBe("check");
					requested.resolve();
					await release.promise;
					await route.continue();
				},
				{ times: 1 },
			);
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
			await page.route(
				"**/comments",
				async (route) => {
					try {
						expect(new URLSearchParams(route.request().postData() ?? "").get("action")).toBe("check");
						const response = await route.fetch();
						held.resolve(await response.json());
						await release.promise;
						await route.fulfill({ response });
					} catch (error) {
						held.reject(error);
						throw error;
					}
				},
				{ times: 1 },
			);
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
			await editor.fill("Pin before expiry");
			await page.getByRole("button", { name: "Add comment" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
			const requested = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			await page.route(
				"**/comments",
				async (route) => {
					const read = new URLSearchParams(route.request().postData() ?? "");
					expect(read.get("action")).toBe("read");
					requested.resolve();
					await release.promise;
					const close = new URLSearchParams(read);
					close.set("action", "close");
					const closed = await route.fetch({ postData: close.toString() });
					expect(await closed.json()).toStrictEqual({ kind: "closed" });
					if (reason === "binding-changed") {
						await route.fulfill({ status: 409, json: { kind: "error", reason } });
						return;
					}
					const response = await route.fetch();
					expect(await response.json()).toStrictEqual({ kind: "error", reason: "unavailable" });
					await route.fulfill({ response });
				},
				{ times: 1 },
			);
			const summary = page.getByText("Comments", { exact: true });
			const marker = page.getByRole("button", { name: /^Show comment on Demo report/u });
			const source = page.getByRole("button", { name: "Exact source", exact: true });
			const locate = page.getByRole("button", { name: "Locate Demo report", exact: true });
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

	test(`retargets stationary hover when the full frame translates in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-hover-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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

	test(`invalidates a selection at same-URL departure and preserves an exact Add in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await holdRenditionLoad(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-departure-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const root = page.locator("html");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const heading = frame.contentFrame().getByRole("heading", { name: "Demo report" });
		const editor = page.getByRole("textbox", { name: "Element comment" });
		const add = page.getByRole("button", { name: "Add comment" });
		const status = page.locator("#comment-status");
		const select = async () => {
			await pick.click();
			await expect(heading).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(editor).toBeFocused();
			await expect(add).toBeEnabled();
		};
		const reload = async () => {
			await root.evaluate((node) => {
				node.dataset["holdRenditionLoad"] = "hold";
			});
			await heading.evaluate(() => {
				location.reload();
			});
			await expect(root).toHaveAttribute("data-hold-rendition-load", "held");
		};
		await select();
		await editor.fill("Keep this private draft");
		await reload();
		await expect.soft(add).toBeDisabled();
		await expect.soft(editor).toHaveAccessibleDescription(/choose Pick element again/u);
		await expect(editor).toHaveValue("Keep this private draft");
		await root.evaluate(() => dispatchEvent(new Event("release-rendition-load")));
		await select();
		const addBody = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		await page.route(
			"**/comments",
			async (route) => {
				const body = route.request().postData() ?? "";
				expect(new URLSearchParams(body).get("action")).toBe("add");
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				addBody.resolve(body);
				await release.promise;
				await route.abort();
			},
			{ times: 1 },
		);
		try {
			await add.click();
			await addBody.promise;
			await reload();
		} finally {
			release.resolve();
		}
		await expect(status).toContainText("Retry Add comment to check the same submission.");
		const replay = page.waitForRequest(
			(request) => new URLSearchParams(request.postData() ?? "").get("action") === "add",
		);
		await add.click();
		const replayed = await replay;
		expect(replayed.postData()).toBe(await addBody.promise);
		await expect(status).toHaveText("Comment added locally");
		await root.evaluate(() => dispatchEvent(new Event("release-rendition-load")));
		await closeReview(page);
		await terminal.quit();
	});

	test(`uses the visible portion of a tall frame for keyboard picking in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-tall-frame-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 700, height: 280 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		await expect(page.getByRole("region", { name: "Element pin" })).toContainText("Q1");
		await page.getByRole("textbox", { name: "Element comment" }).fill("Visible part of Q1");
		const add = page.waitForRequest((request) => new URLSearchParams(request.postData() ?? "").get("action") === "add");
		await page.getByRole("button", { name: "Add comment" }).click();
		const request = await add;
		const pin: unknown = JSON.parse(new URLSearchParams(request.postData() ?? "").get("pin") ?? "null");
		assert.ok(typeof pin === "object" && pin && "position" in pin);
		const { position } = pin;
		assert.ok(typeof position === "object" && position && "y" in position && typeof position.y === "number");
		const bottom = selectedTop + selected.height;
		expect(selectedTop + selected.height * position.y).toBeCloseTo(bottom / 2, 0);
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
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
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
			const composer = page.getByRole("region", { name: "Element pin" });
			if (admits) {
				await expect(composer, "the returned geometry must accept the existing proposal").toContainText("First target");
				await expect(composer.getByRole("textbox")).toBeFocused();
			} else {
				await expect(status).toContainText("Select the element again when it’s visible in the preview.");
				await expect(pick).toHaveAttribute("aria-pressed", "true");
				await expect(composer).toBeHidden();
			}
			await inside.evaluate(() => dispatchEvent(new Event("release-clip")));
			await page.getByRole("button", { name: "Close review" }).press("Enter");
			await expect(page.locator("#comment-status")).toHaveText("Review closed.");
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
				const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
				if (empty) {
					await setHeight(230);
					await frame.evaluate(() => {
						document.body.style.paddingBottom = "100vh";
					});
				} else {
					await setHeight(resizes ? 900 : 1400);
				}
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
					if (new URLSearchParams(request.postData() ?? "").get("action") === "check") {
						authorityRequests.push("check");
					}
				});
				const retry = "Select the element again when it’s visible in the preview.";
				const composer = page.getByRole("region", { name: "Element pin" });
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
					await cdp.send("Input.synthesizePinchGesture", {
						x: 220,
						y: 110,
						scaleFactor: 4,
						relativeSpeed: 2000,
						gestureSourceType: "touch",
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
						height: viewportHeight / 3,
						scale: 3,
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
						gestureSourceType: "touch",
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
						(node, shellX) => Math.round(shellX - node.getBoundingClientRect().left - node.clientLeft),
						hitX,
					);
					const localY = Math.round(hitY - translated.top);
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		const composer = page.getByRole("region", { name: "Element pin" });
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		const composer = page.getByRole("region", { name: "Element pin" });
		await expect(composer, "the old-clip proposal must not swallow the new one").toContainText("Q1");
		await expect(composer.getByRole("textbox")).toBeFocused();
		await page.getByRole("button", { name: "Close review" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
		await terminal.quit();
	});

	test(`rejects a held clip proposal when only the outer viewport bottom moves in ${tuiMode} Pi`, async ({ page }) => {
		await holdPickSelectionStream(page);
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pick-outer-bottom-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 650, height: 320 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		await expect(page.getByRole("region", { name: "Element pin" })).toBeHidden();
		await page.getByRole("button", { name: "Close review" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		await page.getByRole("button", { name: "Close review" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
		await terminal.quit();
	});

	test(`applies inner clipping at the trusted pick in ${tuiMode} Pi`, async ({ page }) => {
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		const composer = page.getByRole("region", { name: "Element pin" });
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		await expect(page.getByRole("region", { name: "Element pin" })).toBeHidden();
		await page.getByRole("button", { name: "Close review" }).press("Enter");
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
		await terminal.quit();
	});

	test(`preserves an admitted Pick while the outer viewport scrolls in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-admitted-scroll-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await page.setViewportSize({ width: 650, height: 320 });
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		await page.route(
			"**/comments",
			async (route) => {
				const action = new URLSearchParams(route.request().postData() ?? "").get("action");
				if (action !== "check") {
					requested.reject(new Error(`Expected check; received ${action}`));
				}
				requested.resolve();
				await release.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		const composer = page.getByRole("region", { name: "Element pin" });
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		await expect.soft(indication).toBeInViewport();
		await expect.soft(indication).toHaveCSS("border-top-style", "solid");
		await page.keyboard.press("Enter");
		const editor = page.getByRole("textbox", { name: "Element comment" });
		await expect(editor).toBeFocused();
		await editor.fill("Inside the visible cell");
		const add = page.waitForRequest((request) => new URLSearchParams(request.postData() ?? "").get("action") === "add");
		await page.getByRole("button", { name: "Add comment" }).click();
		const request = await add;
		const pin: unknown = JSON.parse(new URLSearchParams(request.postData() ?? "").get("pin") ?? "null");
		assert.ok(typeof pin === "object" && pin && "position" in pin);
		const { position } = pin;
		assert.ok(typeof position === "object" && position && "x" in position && "y" in position);
		assert.ok(typeof position.x === "number" && typeof position.y === "number");
		expect(geometry.x + geometry.width * position.x).toBeCloseTo((geometry.left + geometry.right) / 2, 0);
		expect(geometry.y + geometry.height * position.y).toBeCloseTo(geometry.bottom / 2, 0);
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
			.soft(page.getByRole("textbox", { name: "Element comment" }))
			.toHaveAccessibleDescription(/^Target [1-9][0-9]* Release target$/u);
		await closeReview(page);
		await terminal.quit();
	});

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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await expect(pick).toBeEnabled();
		await pick.press("Enter");
		await expect(target).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("textbox", { name: "Element comment" })).toHaveAccessibleDescription(
			/^Target [1-9][0-9]* Demo report$/u,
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		await expect(page.getByRole("region", { name: "Element pin" })).toContainText("Q1");
		await closeReview(page);
		await terminal.quit();
	});

	test(`clips a saved point in a nested table through scroll and resize in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-layout-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		const composer = page.getByRole("region", { name: "Element pin" });
		await composer.getByRole("textbox", { name: "Element comment" }).fill("At the start of this cell");
		await composer.getByRole("button", { name: "Add comment" }).click();
		await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();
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
		await pick.focus();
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		const composer = page.getByRole("region", { name: "Element pin" });
		await composer.getByRole("textbox", { name: "Element comment" }).fill("Visible point on a wide cell");
		await composer.getByRole("button", { name: "Add comment" }).click();
		await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();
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
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const preview = frame.contentFrame();
		const target = preview.getByRole("heading", { name: "First target", exact: true });
		const composer = page.getByRole("region", { name: "Element pin" });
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
			await composer.getByRole("textbox", { name: "Element comment" }).fill(text);
			await composer.getByRole("button", { name: "Add comment" }).click();
			await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();
		};
		await addPin("Coincident pin 1");
		await addPin("Coincident pin 2");
		await addPin("Coincident pin 3");
		await addPin("Coincident pin 4");
		await addPin("Coincident pin 5");
		await addPin("Coincident pin 6");
		const details = page.getByText("Comments", { exact: true });
		const annotations = page.getByRole("list", { name: "Submitted annotations" });
		const entry = (text: string) => annotations.getByRole("listitem").filter({ hasText: text });
		const locate = (text: string) => entry(text).getByRole("button");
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

	test(`keeps whole-artefact review without an element picker in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-empty-layout-"));
		await using terminal = launchPi(tuiMode, scratch.path, "no-targets");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await expect(frame.contentFrame().getByText("Plain preview", { exact: true })).toBeVisible();
		await expect(page.getByRole("button", { name: "Pick element", exact: true })).toHaveCount(0);
		await expect(frame).toHaveAttribute("sandbox", "");
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		await expect(page.locator("#source code")).toContainText("<span>Plain preview</span>");
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await pairPreview(page, terminal);
		const composer = page.getByRole("region", { name: "Whole artefact" });
		await composer.getByRole("textbox", { name: "Whole-artefact comment" }).fill("A whole-artefact note");
		await composer.getByRole("button", { name: "Add comment" }).click();
		await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();
		await closeReview(page);
		await terminal.quit();
	});

	test(`exits picking when marked elements have no layout boxes in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-empty-boxes-"));
		await using terminal = launchPi(tuiMode, scratch.path, "empty-boxes");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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
		const editor = composer.getByRole("textbox", { name: "Whole-artefact comment" });
		await editor.scrollIntoViewIfNeeded();
		await expect(editor).toBeInViewport({ ratio: 1 });
		await editor.fill("A note without a box");
		await composer.getByRole("button", { name: "Add comment" }).click();
		await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();
		await closeReview(page);
		await terminal.quit();
	});

	test(`skips empty boxes and reaches newly disclosed targets with Tab in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-tab-"));
		await using terminal = launchPi(tuiMode, scratch.path, "pin-layout");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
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

	test(`resumes from a visible instruction when pairing began from Pick in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-pairing-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await expect(pick).toBeEnabled();
		await pick.press("Enter");
		await pairPreview(page, terminal);
		const status = page.getByText("Review paired. Choose Pick element in Preview to select a target.", { exact: true });
		await expect(status).toBeFocused();
		await expect(status).toBeInViewport();
		await expect(pick).toBeEnabled();
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		await expect(page.getByRole("region", { name: "Element pin" })).toBeHidden();
		await pick.press("Enter");
		const target = page
			.getByTitle("Limited source-derived preview", { exact: true })
			.contentFrame()
			.getByRole("heading", { name: "Demo report" });
		await expect(target).toBeFocused();
		await page.keyboard.press("Escape");
		await closeReview(page);

		await pick.click();
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await page.route(
			"**/comments",
			async (route) => {
				expect(new URLSearchParams(route.request().postData() ?? "").get("action")).toBe("pair");
				requested.resolve();
				await release.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		const showPreview = page.getByRole("button", { name: "Limited source-derived preview", exact: true });
		try {
			await pairPreview(page, terminal);
			await requested.promise;
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await showPreview.click();
		} finally {
			release.resolve();
		}
		await expect(page.getByRole("button", { name: "Continue review", exact: true })).toBeHidden();
		await expect(pick).toBeEnabled();
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		await expect(status).toBeHidden();
		await expect(showPreview).toBeFocused();
		await closeReview(page);
		await terminal.quit();
	});

	test(`keeps comments readable but suspends pin controls after unverified Close in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-close-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await expect(pick).toBeEnabled();
		await pick.press("Enter");
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		const target = frame.contentFrame().getByRole("heading", { name: "Demo report" });
		await expect(target).toBeFocused();
		await page.keyboard.press("Enter");
		const composer = page.getByRole("region", { name: "Element pin" });
		const comment = "Still readable after Close could not be verified";
		await composer.getByRole("textbox").fill(comment);
		await composer.getByRole("button", { name: "Add comment" }).click();
		await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();
		await frame.scrollIntoViewIfNeeded();
		const marker = page.getByRole("button", { name: /^Show comment on Demo report/u });
		await expect(marker).toBeVisible();
		await marker.click();
		const item = page.getByRole("listitem").filter({ hasText: comment });
		const locate = item.getByRole("button", { name: "Locate Demo report" });
		await expect(locate).toBeFocused();
		const bodies: (string | null)[] = [];
		await page.route(
			"**/comments",
			async (route) => {
				const body = route.request().postData();
				expect(new URLSearchParams(body ?? "").get("action")).toBe("close");
				bodies.push(body);
				if (bodies.length === 2) {
					const response = await route.fetch();
					expect(response.ok()).toBe(true);
				}
				await route.abort();
			},
			{ times: 2 },
		);
		const close = page.getByRole("button", { name: "Close review" });
		const status = page.locator("#comment-status");
		const unavailable = "Could not confirm that Pi closed review. Retry Close review or dismiss review in this tab.";
		await close.click();
		await expect(status).toHaveText(unavailable);
		await expect(item).toBeVisible();
		await expect(pick).toBeDisabled();
		await expect(locate).toBeDisabled();
		await expect(marker).toBeHidden();
		await close.click();
		await expect(status).toHaveText(unavailable);
		expect(bodies).toHaveLength(2);
		expect(bodies[1]).toBe(bodies[0]);
		await page.getByRole("button", { name: "Dismiss review in this tab" }).click();
		await expect(status).toHaveText("Review dismissed in this tab. Could not confirm that Pi closed review.");
		await expect(item).toBeHidden();
		await terminal.quit();
	});

	test(`distinguishes collapsed and offscreen pick targets in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-collapsed-boxes-"));
		await using terminal = launchPi(tuiMode, scratch.path, "collapsed-target");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		await pick.click();
		const status = page.getByRole("status", { name: "Element picker" });
		await expect(status).toHaveText("Open a disclosure in Preview, then choose Pick element again.");
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const target = preview.getByText("Collapsed and below the fold", { exact: true });
		await expect(target).toBeHidden();
		await preview.locator("details").click({ position: { x: 8, y: 8 } });
		await expect(target).toBeVisible();
		await expect(target).not.toBeInViewport();
		await pick.click();
		await expect(status).toContainText("Scroll the preview");
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		await target.click();
		await expect(page.getByRole("region", { name: "Element pin" })).toContainText("Collapsed and below the fold");
		await closeReview(page);
		await terminal.quit();
	});

	test.describe("element pins with mouse, touch and keyboard", () => {
		test.use({ hasTouch: true });
		test(`picks and reopens original element pins in ${tuiMode} Pi`, async ({ page }) => {
			await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-terminal-"));
			await using terminal = launchPi(tuiMode, scratch.path, "initial");
			assert.ok(typeof (await terminal.reply("ready")) === "string");
			await openPreview(page, terminal);
			const pick = page.getByRole("button", { name: "Pick element", exact: true });
			await expect(pick).toBeVisible();
			await pick.click();
			await pairPreview(page, terminal);
			const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
			const report = preview.getByRole("heading", { name: "Demo report" });
			const summary = preview.getByText("Quarterly breakdown", { exact: true });
			const breakdown = preview.getByText("Revenue by quarter", { exact: true });
			const target = page.getByRole("status", { name: "Element picker" });
			await expect(pick).toBeEnabled();
			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await summary.hover();
			await expect(target).toContainText("Pointer: Quarterly breakdown");
			await expect(summary).toHaveCSS("outline-style", "dashed");
			await page.keyboard.press("Escape");
			await expect(pick).toBeFocused();
			await expect(summary).toHaveCSS("outline-style", "none");
			await summary.click();
			await expect(breakdown).toBeVisible();
			await summary.click();
			await expect(breakdown).toBeHidden();

			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await report.press("Tab");
			await expect(summary).toBeFocused();
			await expect(target).toContainText("Quarterly breakdown");
			await expect(summary).toHaveCSS("outline-style", "solid");
			await page.keyboard.press("Enter");
			await expect(breakdown).toBeHidden();
			const composer = page.getByRole("region", { name: "Element pin" });
			await expect(composer).toContainText("Version 1");
			await expect(composer).toContainText("Quarterly breakdown");
			const text = composer.getByRole("textbox", { name: "Element comment" });
			await expect(text).toBeFocused();
			await text.fill("A note about the breakdown");
			const add = composer.getByRole("button", { name: "Add comment" });
			const pickAgain = "In Preview, choose Pick element again before adding this comment.";
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await expect(add).toBeDisabled();
			const modeSwitchTarget = await composer.textContent();
			expect.soft(modeSwitchTarget).toContain(pickAgain);
			expect.soft(modeSwitchTarget).not.toContain("Quarterly breakdown");
			await expect(text).toHaveValue("A note about the breakdown");
			await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await summary.click();
			await expect(add).toBeEnabled();
			await report.evaluate(() => {
				location.reload();
			});
			await expect(add).toBeDisabled();
			const frameReloadTarget = await composer.textContent();
			expect.soft(frameReloadTarget).toContain(pickAgain);
			expect.soft(frameReloadTarget).not.toContain("Quarterly breakdown");
			await expect(text).toHaveValue("A note about the breakdown");
			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await summary.click();
			await expect(breakdown).toBeHidden();
			await expect(add).toBeEnabled();
			await add.click();
			await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();

			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			await preview.getByRole("separator").tap();
			await expect(composer).toContainText("Horizontal rule");
			await pick.click();
			await expect(report).toHaveJSProperty("tabIndex", 0);
			const paragraph = preview.locator("p").filter({ hasText: "End of long paragraph" });
			await preview.getByText("End of long paragraph", { exact: true }).tap();
			await expect(composer).toContainText("Long paragraph");
			await text.fill("A note near the end of the long paragraph");
			await page.route(
				"**/comments",
				async (route) => {
					const response = await route.fetch();
					expect(response.ok()).toBe(true);
					await route.abort();
				},
				{ times: 1 },
			);
			const first = page.waitForRequest(
				(request) => request.url().endsWith("/comments") && request.method() === "POST",
			);
			await add.click();
			const firstRequest = await first;
			const initialBody = new URLSearchParams(firstRequest.postData() ?? "");
			const point: unknown = JSON.parse(initialBody.get("pin") ?? "null");
			assert.ok(typeof point === "object" && point !== null && "position" in point);
			const { position } = point;
			assert.ok(typeof position === "object" && position !== null && "x" in position && "y" in position);
			const { x, y } = position;
			assert.ok(typeof x === "number" && typeof y === "number");
			expect(y).toBeGreaterThan(0.9);
			await expect(page.locator("#comment-status")).toContainText("Retry Add comment");
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			await expect(add).toBeDisabled();
			await expect(composer).toContainText("Long paragraph");
			await expect(composer).not.toContainText(pickAgain);
			await expect(text).toHaveValue("A note near the end of the long paragraph");
			await page.reload();
			await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
			await pairPreview(page, terminal);
			await expect(composer).toContainText("Long paragraph");
			await expect(text).toHaveValue("A note near the end of the long paragraph");
			const replay = page.waitForRequest(
				(request) => request.url().endsWith("/comments") && request.method() === "POST",
			);
			await add.click();
			const replayRequest = await replay;
			const replayBody = new URLSearchParams(replayRequest.postData() ?? "");
			expect(replayBody.get("capability")).not.toBe(initialBody.get("capability"));
			initialBody.delete("capability");
			replayBody.delete("capability");
			expect([...replayBody]).toStrictEqual([...initialBody]);
			await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();
			await page.getByRole("button", { name: "Close review" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Review closed.");
			await openPreview(page, terminal);
			await page.getByText("Comments", { exact: true }).click();
			await pairPreview(page, terminal);
			const comments = page.getByRole("list", { name: "Submitted annotations" });
			await expect(comments.getByRole("listitem")).toHaveCount(2);
			const locate = comments.getByRole("button", { name: /^Locate Long paragraph/u });
			const marker = page.getByRole("button", { name: /^Show comment on Long paragraph/u });
			const frame = page.getByTitle("Limited source-derived preview", { exact: true });
			const locateSavedPoint = async () => {
				await expect(marker).toBeHidden();
				await locate.click();
				await expect(marker).toBeFocused();
				await expect(marker).toBeInViewport();
				await expect
					.poll(async () => {
						const [element, pin, viewport] = await Promise.all([
							paragraph.boundingBox(),
							marker.boundingBox(),
							frame.boundingBox(),
						]);
						if (element === null || pin === null || viewport === null) {
							return false;
						}
						const savedY = element.y + element.height * y;
						return (
							element.height > viewport.height * 2 &&
							savedY > viewport.y &&
							savedY < viewport.y + viewport.height &&
							Math.abs(element.x + element.width * x - (pin.x + pin.width / 2)) < 4 &&
							Math.abs(savedY - (pin.y + pin.height / 2)) < 4
						);
					})
					.toBe(true);
			};
			await locateSavedPoint();
			await page.setViewportSize({ width: 390, height: 520 });
			await preview.locator("body").evaluate(() => {
				window.scrollTo(0, 0);
			});
			await locateSavedPoint();
			await marker.click();
			await expect(locate).toBeFocused();
			await page.getByRole("button", { name: "Exact source" }).click();
			await expect(pick).toBeHidden();
			await expect(page.locator("#source code")).toContainText("<hr>");
			await expect(locate).toBeHidden();
			await page.getByRole("button", { name: "Close review" }).click();
			await expect(page.locator("#comment-status")).toHaveText("Review closed.");
			await terminal.quit();
		});
	});

	test(`keeps a whole-artefact Add separate from delayed element selection in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-terminal-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const whole = page.getByRole("button", { name: "Whole artefact", exact: true });
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		const composer = page.getByRole("region", { name: "Whole artefact" });
		const editor = composer.getByRole("textbox", { name: "Whole-artefact comment" });
		const add = composer.getByRole("button", { name: "Add comment" });
		const draft = "This is a whole-artefact draft";
		await whole.click();
		await pairPreview(page, terminal);
		await editor.fill(draft);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const report = preview.getByRole("heading", { name: "Demo report" });
		await pick.click();
		await expect(report).toHaveJSProperty("tabIndex", 0);
		await expect(pick).toHaveAttribute("aria-pressed", "true");
		expect.soft(await add.isEnabled()).toBe(false);
		await page.keyboard.press("Escape");
		await expect(pick).toBeFocused();
		await expect(add).toBeEnabled();
		await expect(editor).toHaveValue(draft);

		// Delay delivery of the real frame selection until Add is in flight.
		await page.evaluate(() => {
			const listener = new AbortController();
			addEventListener(
				"message",
				(event) => {
					const data: unknown = event.data;
					if (
						!event.isTrusted ||
						typeof data !== "object" ||
						data === null ||
						!("kind" in data) ||
						data.kind !== "select"
					) {
						return;
					}
					event.stopImmediatePropagation();
					listener.abort();
					document.documentElement.dataset["selectionHeld"] = "true";
					addEventListener(
						"release-selection",
						() => {
							dispatchEvent(event);
						},
						{ once: true },
					);
				},
				{ capture: true, signal: listener.signal },
			);
		});
		await pick.click();
		await expect(report).toHaveJSProperty("tabIndex", 0);
		const summary = preview.getByText("Quarterly breakdown", { exact: true });
		await summary.hover();
		await expect(summary).toHaveCSS("outline-style", "dashed");
		await summary.click();
		await expect(page.locator("html")).toHaveAttribute("data-selection-held", "true");
		await whole.click();
		await expect(pick).toHaveAttribute("aria-pressed", "false");
		await expect(editor).toHaveValue(draft);
		const held = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		await page.route(
			"**/comments",
			async (route) => {
				held.resolve(route.request().postData() ?? "");
				await release.promise;
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				await route.abort();
			},
			{ times: 1 },
		);
		try {
			await add.click();
			const original = new URLSearchParams(await held.promise);
			expect(original.get("action")).toBe("add");
			expect(original.get("comment")).toBe(draft);
			expect(original.has("pin")).toBe(false);
			await page.evaluate(() => dispatchEvent(new Event("release-selection")));
			await expect(pick).toBeDisabled();
			await expect(composer).toBeVisible();
			await expect(composer).not.toContainText("Quarterly breakdown");
			await expect(editor).toHaveValue(draft);
		} finally {
			release.resolve();
		}
		await expect(page.locator("#comment-status")).toContainText("Retry Add comment");
		expect.soft(await pick.isEnabled()).toBe(false);
		const replay = page.waitForRequest((request) => request.url().endsWith("/comments") && request.method() === "POST");
		await add.click();
		const request = await replay;
		expect(request.postData()).toBe(await held.promise);
		await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
		await terminal.quit();
	});

	test(`labels a picked paragraph from the parsed rendition in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-pin-terminal-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const paragraph = preview.getByText("Retained paragraph text", { exact: true });
		await expect(paragraph).toBeVisible();
		await expect(preview.getByText("Displaced key text", { exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		const draft = "A note about the visible paragraph";
		await page.getByRole("textbox", { name: "Whole-artefact comment" }).fill(draft);
		await pick.click();
		await expect(preview.getByRole("heading", { name: "Demo report" })).toHaveJSProperty("tabIndex", 0);
		await paragraph.hover();
		await expect(page.getByRole("status", { name: "Element picker" })).toHaveText(/Pointer: Retained paragraph text$/u);
		await paragraph.click();
		const composer = page.getByRole("region", { name: "Element pin" });
		await expect(composer).toContainText("Retained paragraph text");
		await expect(composer).not.toContainText("Displaced key text");
		await expect(composer).not.toContainText("Trailing paragraph text");
		await expect(composer.getByRole("textbox", { name: "Element comment" })).toHaveValue(draft);
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
		await terminal.quit();
	});

	test(`adds a local whole-artefact comment from the preview in ${tuiMode} Pi`, async ({ page, context }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-viewer-terminal-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const opened = terminal.reply("opened");
		terminal.send({ openPreview: true });
		const url = await opened;
		assert.ok(typeof url === "string");
		expect(await terminal.reply("preview-ready")).toBe(true);
		await page.goto(url);

		const toolbar = page.getByRole("group", { name: "View mode" });
		const comment = toolbar.getByRole("button", { name: "Whole artefact", exact: true });
		await expect(comment).toBeVisible();
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();
		const comments = page.getByText("Comments", { exact: true });
		const submitted = page.getByRole("list", { name: "Submitted annotations" });
		await expect(submitted).toBeHidden();
		const requested = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		await page.route(
			"**/comments",
			async (route) => {
				requested.resolve();
				await proceed.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		await comment.focus();
		await page.keyboard.press("Enter");
		await requested.promise;
		const source = toolbar.getByRole("button", { name: "Exact source" });
		try {
			await source.focus();
		} finally {
			proceed.resolve();
		}
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		await expect(page.locator("#pairing-help")).toBeVisible();
		await expect(source).toBeFocused();
		const continueReview = page.getByRole("button", { name: "Continue review", exact: true });
		await page.route(
			"**/comments",
			(route) => route.fulfill({ status: 409, json: { kind: "error", reason: "conflict" } }),
			{ times: 1 },
		);
		await continueReview.click();
		await expect(page.locator("#comment-status")).toHaveText("Could not continue review. Retry Continue review.");
		await continueReview.click();
		await expect(page.locator("#comment-status")).toHaveText("Confirm the pairing code in Pi, then continue.");
		await failNextContinue(page, "read");
		await pairPreview(page, terminal);
		await expect(page.locator("#comment-status")).toHaveText("Could not continue review. Retry Continue review.");
		await expect(page.locator("#pairing-help")).toBeHidden();
		await expect(continueReview).toHaveAccessibleDescription("");
		await continueReview.click();

		const composer = page.getByRole("region", { name: "Whole artefact" });
		await expect(composer).toContainText("Private review");
		await expect(composer).toContainText(/Version 1\b/u);
		const commentText = "<b>Local annotation</b> 🐿️";
		const editor = composer.getByRole("textbox", { name: "Whole-artefact comment" });
		await editor.fill(commentText);
		const add = composer.getByRole("button", { name: "Add comment" });
		await page.route(
			"**/comments",
			(route) =>
				route.fulfill({
					status: 409,
					json: { kind: "error", reason: "stale" },
				}),
			{ times: 1 },
		);
		await add.click();
		await expect(add).toBeDisabled();
		await composer.getByRole("button", { name: "Refresh comments" }).click();
		await expect(editor).toHaveValue(commentText);
		const submission = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await page.route(
			"**/comments",
			async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				await route.abort();
			},
			{ times: 1 },
		);
		await add.click();
		const firstSubmission = await submission;
		await expect(page.locator("#comment-status")).toContainText("Retry Add comment to check the same submission.");
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		await page.route("**/source?*", (route) => route.abort(), { times: 1 });
		await notes.click();
		await expect(page.locator("#selection-status")).toHaveText(
			"Could not read notes.txt. Source and preview unchanged.",
		);
		await expect(editor).toHaveValue(commentText);
		await expect(frame).toBeVisible();
		await notes.click();
		await expect(page.getByRole("heading", { name: "notes.txt", exact: true })).toBeVisible();
		await page.route("**/source", (route) => route.abort(), { times: 1 });
		await page.goBack();
		await expect(page).toHaveURL(url);
		await expect(page.locator("#selection-status")).toHaveText("Could not read index.html. Still showing notes.txt.");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await page.getByRole("button", { name: "Retry source selection" }).click();
		await expect(page.getByRole("heading", { name: "index.html", exact: true })).toBeVisible();
		await expect(editor).toHaveValue(commentText);
		await toolbar.getByRole("button", { name: "Limited source-derived preview" }).click();
		const restoreAfterReload = async () => {
			await page.reload();
			await comment.click();
			await pairPreview(page, terminal);
			await expect(editor).toHaveValue(commentText);
			await expect(editor).not.toBeEditable();
		};
		await restoreAfterReload();
		await restoreAfterReload();
		const replay = page.waitForRequest((request) => request.url().endsWith("/comments") && request.method() === "POST");
		await add.click();
		const retriedSubmission = await replay;
		const originalFields = new URLSearchParams(firstSubmission.postData() ?? "");
		const retriedFields = new URLSearchParams(retriedSubmission.postData() ?? "");
		expect(retriedFields.get("capability")).not.toBe(originalFields.get("capability"));
		originalFields.delete("capability");
		retriedFields.delete("capability");
		expect([...retriedFields]).toStrictEqual([...originalFields]);
		await expect(page.getByRole("status").filter({ hasText: "Comment added locally" })).toBeVisible();
		await expect(submitted).toBeHidden();
		await comments.click();
		await expect(submitted.getByRole("listitem")).toHaveText(commentText);
		await expect(submitted.locator("b")).toHaveCount(0);
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();
		expect(context.pages()).toStrictEqual([page]);
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(page.getByRole("status").filter({ hasText: "Review closed." })).toBeVisible();
		await comments.click();
		await pairPreview(page, terminal);
		await expect(submitted.getByRole("listitem")).toHaveText(commentText);
		await page.reload();
		await comments.click();
		await pairPreview(page, terminal);
		await expect(submitted.getByRole("listitem")).toHaveText(commentText);
		await comment.click();
		const unsaved = "Keep this text after review ends";
		await editor.fill(unsaved);
		await page.route(
			"**/comments",
			async (route) => {
				const original = new URLSearchParams(route.request().postData() ?? "");
				const capability = original.get("capability");
				assert.ok(capability !== null);
				const body = new URLSearchParams({ action: "close", capability }).toString();
				const closed = await route.fetch({ postData: body });
				assert.ok(closed.ok());
				await route.fulfill({ status: 404, json: { kind: "error", reason: "unavailable" } });
			},
			{ times: 1 },
		);
		await add.click();
		const warning = page.getByRole("status").filter({ hasText: "A previous submission may have saved." });
		await expect(warning).toBeVisible();
		await comment.click();
		await pairPreview(page, terminal);
		await expect(editor).toHaveValue(unsaved);
		await expect(warning).toBeVisible();
		await expect(submitted.getByRole("listitem")).toHaveText(commentText);
		await add.click();
		await expect(add).toBeDisabled();
		await expect(page.locator("#comment-status")).toHaveText(
			"Pi can no longer verify this submission. Check Comments before choosing to use a new submission.",
		);
		await composer.getByRole("button", { name: "Use a new submission" }).click();
		await composer.getByRole("button", { name: "Refresh comments" }).click();
		await expect(add).toBeEnabled();
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue(unsaved);
		const close = page.getByRole("button", { name: "Close review" });
		const status = page.locator("#comment-status");
		await close.click();
		await expect(status).toHaveText("Review closed.");
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(unsaved);
		await expect(editor).toHaveJSProperty("readOnly", true);
		await expect(add).toBeDisabled();
		await comment.click();
		await expect(page.locator("#pairing-help")).toBeVisible();
		await failNextContinue(page, "disconnect");
		await pairPreview(page, terminal);
		await expect(status).toHaveText("Could not continue review. Retry Continue review.");
		await expect(close).toBeVisible();
		await close.click();
		await expect(status).toHaveText("Review closed.");
		await expect(comment).toBeFocused();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();

		await comment.click();
		await pairPreview(page, terminal);
		await expect(editor).toBeEditable();
		await expect(editor).toHaveValue(unsaved);
		const interruptedText = "Keep this text when Pi cannot be reached";
		await editor.fill(interruptedText);
		const addResponded = Promise.withResolvers<void>();
		const releaseAdd = Promise.withResolvers<void>();
		await page.route(
			"**/comments",
			async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				addResponded.resolve();
				await releaseAdd.promise;
			},
			{ times: 1 },
		);
		await add.click();
		try {
			await addResponded.promise;
			await expect(close).toBeEnabled();
			const abortedAdd = page.waitForEvent(
				"requestfailed",
				(request) => new URLSearchParams(request.postData() ?? "").get("action") === "add",
			);
			await page.route("**/comments", (route) => route.abort(), { times: 1 });
			await close.click();
			await abortedAdd;
			await expect(status).toContainText("Could not confirm that Pi closed review.");
			await expect(editor).toHaveValue(interruptedText);
			await expect(editor).not.toBeEditable();
		} finally {
			releaseAdd.resolve();
		}
		await page.route(
			"**/comments",
			async (route) => {
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				await route.abort();
			},
			{ times: 1 },
		);
		await close.click();
		await expect(status).toContainText("Could not confirm that Pi closed review.");
		await page.getByRole("button", { name: "Dismiss review in this tab" }).click();
		await expect(status).toHaveText(
			"Review dismissed in this tab. Could not confirm that Pi closed review. A previous submission may have saved. Pair with Pi to check the same submission.",
		);
		await expect(close).toBeHidden();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();

		const check = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await check).toBe(true);

		await page.reload();
		await expect(status).toContainText("A previous submission may have saved.");
		await expect(composer).toBeHidden();
		await page.route(
			"**/comments",
			(route) => route.fulfill({ status: 409, json: { kind: "error", reason: "binding-changed" } }),
			{ times: 1 },
		);
		await comments.click();
		await expect(status).toContainText("The binding changed.");
		await expect(editor).toBeVisible();
		await expect(editor).toHaveValue(interruptedText);
		await expect(editor).toBeEnabled();
		await expect(editor).not.toBeEditable();
		await expect(add).toBeDisabled();
		await expect(comment).toBeDisabled();
		await expect(frame.contentFrame().getByText("Authored content", { exact: true })).toBeVisible();
		await terminal.quit();
	});

	test(`keeps another tab's offer when closing a paired review in ${tuiMode} Pi`, async ({ page, context }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-viewer-tabs-"));
		await using terminal = launchPi(tuiMode, scratch.path, "initial");
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const opened = terminal.reply("opened");
		terminal.send({ openPreview: true });
		const url = await opened;
		assert.ok(typeof url === "string");
		expect(await terminal.reply("preview-ready")).toBe(true);
		await page.goto(url);
		await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await expect(page.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const stale = await context.newPage();
		await stale.goto(url);
		const staleComment = stale.getByRole("button", { name: "Whole artefact", exact: true });
		await staleComment.click();
		await expect(stale.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		await failNextContinue(page, "disconnect");
		await pairPreview(page, terminal);
		await expect(page.locator("#comment-status")).toHaveText("Could not continue review. Retry Continue review.");

		await stale.getByRole("button", { name: "Continue review", exact: true }).click();
		await expect(stale.locator("#comment-status")).toHaveText(
			"This pairing is no longer valid. Choose Whole artefact to pair again.",
		);
		await expect(staleComment).toBeFocused();
		await expect(stale).toHaveURL(url);
		await expect(stale.getByTitle("Limited source-derived preview", { exact: true })).toBeVisible();
		await stale.close();

		const second = await context.newPage();
		await second.goto(url);
		await second.getByRole("button", { name: "Whole artefact", exact: true }).click();
		await expect(second.locator("#pairing-code")).toHaveText(/^[a-f0-9]{8}$/u);
		const offeredCode = await second.locator("#pairing-code").textContent();
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(page.locator("#comment-status")).toHaveText("Review closed.");
		await expect(page).toHaveURL(url);
		await expect(page.getByTitle("Limited source-derived preview", { exact: true })).toBeVisible();

		await second.getByRole("button", { name: "Continue review", exact: true }).click();
		await expect(second.locator("#comment-status")).toHaveText("Confirm the pairing code in Pi, then continue.");
		await expect(second.locator("#pairing-code")).toHaveText(offeredCode ?? "");
		await pairPreview(second, terminal);
		await expect(second.getByRole("textbox", { name: "Whole-artefact comment" })).toBeEditable();
		await second.route("**/comments", (route) => route.abort(), { times: 1 });
		const comments = second.getByText("Comments", { exact: true });
		const status = second.locator("#comment-status");
		await comments.click();
		await expect(status).toHaveText("Could not read comments. Try again.");
		await comments.click();
		const read = second.waitForResponse(
			(response) => new URLSearchParams(response.request().postData() ?? "").get("action") === "read",
		);
		await comments.click();
		const response = await read;
		expect(response.ok()).toBe(true);
		await expect(status).toBeEmpty();
		await second.getByRole("button", { name: "Close review" }).click();
		await expect(second.locator("#comment-status")).toHaveText("Review closed.");
		await second.close();
		await terminal.quit();
	});

	test(`adds a local comment from exact source when rendition is unavailable in ${tuiMode} Pi`, async ({ page }) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-viewer-source-only-"));
		await using terminal = launchPi(tuiMode, scratch.path, "source-only");
		await page.addInitScript(() => {
			Object.defineProperty(globalThis, "sessionStorage", {
				get: () => {
					throw new DOMException("Session storage is unavailable", "SecurityError");
				},
			});
		});
		assert.ok(typeof (await terminal.reply("ready")) === "string");
		const opened = terminal.reply("opened");
		terminal.send({ openPreview: true });
		const url = await opened;
		assert.ok(typeof url === "string");
		expect(await terminal.reply("preview-ready")).toBe(true);
		await page.goto(url);
		await expect(page.getByRole("region", { name: "Exact source", exact: true })).toBeVisible();
		await expect(
			page.getByRole("status").filter({ hasText: "Limited source-derived preview unavailable (limit)" }),
		).toBeVisible();
		const toolbar = page.getByRole("group", { name: "View mode" });
		await expect(toolbar.getByRole("button", { name: "Exact source", exact: true, pressed: true })).toBeVisible();
		await expect(toolbar.getByRole("button", { name: "Limited source-derived preview" })).toBeDisabled();
		await expect(page.getByTitle("Limited source-derived preview", { exact: true })).toHaveCount(0);
		const openComment = toolbar.getByRole("button", { name: "Comment", exact: true });
		const starting = Promise.withResolvers<void>();
		const releaseStart = Promise.withResolvers<void>();
		const holdOffer = async (route: Route) => {
			const fields = new URLSearchParams(route.request().postData() ?? "");
			if (fields.get("action") !== "start") {
				await route.fallback();
				return;
			}
			const offered = await route.fetch();
			expect(offered.ok()).toBe(true);
			starting.resolve();
			await releaseStart.promise;
		};
		await page.route("**/comments", holdOffer);
		try {
			await openComment.click();
			await starting.promise;
			const close = page.getByRole("button", { name: "Close review" });
			await expect(close).toBeEnabled();
			const cancelled = page.waitForEvent(
				"requestfailed",
				(request) => new URLSearchParams(request.postData() ?? "").get("action") === "start",
			);
			await close.click();
			await cancelled;
			await expect(page.locator("#comment-status")).toHaveText("Review closed.");
			await expect(page).toHaveURL(url);
			await expect(openComment).toBeFocused();
		} finally {
			releaseStart.resolve();
			await page.unroute("**/comments", holdOffer);
		}
		await openComment.click();
		await pairPreview(page, terminal);
		const composer = page.getByRole("region", { name: "Whole artefact" });
		await expect(composer).toContainText(/Version 1\b/u);
		const editor = composer.getByRole("textbox", { name: "Whole-artefact comment" });
		const add = composer.getByRole("button", { name: "Add comment" });
		const status = page.locator("#comment-status");
		await editor.fill("\t");
		const firstAdd = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await page.route(
			"**/comments",
			async (route) => {
				const refused = await route.fetch();
				expect(refused.status()).toBe(400);
				await route.abort();
			},
			{ times: 1 },
		);
		await add.click();
		await expect(status).toHaveText(
			"Could not verify that the comment was added. Retry Add comment to check the same submission. This tab cannot recover the submission after a reload.",
		);
		const retryAdd = page.waitForRequest(
			(request) => request.url().endsWith("/comments") && request.method() === "POST",
		);
		await add.click();
		const retried = await retryAdd;
		const original = await firstAdd;
		expect(retried.postData()).toBe(original.postData());
		await expect(status).toHaveText("This comment was not accepted. Check the text and try again.");
		await expect(editor).toBeEditable();
		const comment = "Local annotation from exact source";
		await editor.fill(comment);
		await add.click();
		await expect(status).toHaveText("Comment added locally");
		await page.getByText("Comments", { exact: true }).click();
		await expect(page.getByRole("list", { name: "Submitted annotations" }).getByRole("listitem")).toHaveText(comment);
		await page.getByRole("button", { name: "Close review" }).click();
		await expect(status).toHaveText("Review closed.");
		await toolbar.getByRole("button", { name: "Comment", exact: true }).click();
		await pairPreview(page, terminal);
		await editor.fill("Keep this text on the original version");
		await page.route(
			"**/comments",
			async (route) => {
				const fields = new URLSearchParams(route.request().postData() ?? "");
				const capability = fields.get("capability");
				assert.ok(capability !== null);
				const closed = await route.fetch({ postData: new URLSearchParams({ action: "close", capability }).toString() });
				expect(closed.ok()).toBe(true);
				await route.fulfill({ status: 409, json: { kind: "error", reason: "binding-changed" } });
			},
			{ times: 1 },
		);
		await add.click();
		await expect(status).toHaveText(
			"The binding changed. Reopen the artefact from Pi to review the current version. A previous submission may have saved on this version. This tab cannot recover the submission after a reload.",
		);
		await expect(editor).toHaveValue("Keep this text on the original version");
		await expect(editor).not.toBeEditable();
		await expect(add).toBeDisabled();
		await expect(toolbar.getByRole("button", { name: "Comment", exact: true })).toBeDisabled();
		await expect(page.getByRole("region", { name: "Exact source", exact: true })).toBeVisible();
		const checked = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await checked).toBe(true);
		await terminal.quit();
	});

	test(`lists escaped pin context in the script-free annotation form, separately from private drafts in ${tuiMode} Pi`, async ({
		page,
	}) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "artefacts-review-terminal-"));
		await using initial = launchPi(tuiMode, scratch.path, "initial");
		let terminal = initial;
		const args = await terminal.reply("ready");
		assert.ok(typeof args === "string");
		const run = async (invocation: string) => {
			const opened = terminal.reply("opened");
			terminal.command(invocation);
			const url = await opened;
			assert.ok(typeof url === "string");
			const launch = new URL(url);
			const target = `${launch.origin}/review`;
			expect(url === target).toBe(true);
			await page.goto(target);
			const code = await page.locator("#pairing-code").textContent();
			assert.ok(code !== null);
			expect(/^[a-f0-9]{8}$/u.test(code)).toBe(true);
			const paired = terminal.reply("paired");
			for (const character of code) {
				terminal.send(character);
			}
			terminal.send("\r");
			expect(await paired).toBe(true);
			const proceed = page.getByRole("button", { name: "Continue to private review" });
			await page.keyboard.press("Tab");
			await expect(proceed).toBeFocused();
			const admission = page.waitForResponse(
				(response) => response.request().method() === "POST" && response.url() === target,
			);
			await page.keyboard.press("Enter");
			const admitted = await admission;
			expect(admitted.status()).toBe(200);
			expect(admitted.headers()["content-security-policy"]).toContain("default-src 'none'");
			await expect(proceed).toBeHidden();
			return { wait: () => terminal.reply("closed") };
		};
		const privateText = "\n<i>Private notes</i> 🦊\nA second line with & and quotes.";
		let closed = await run(`/artefacts-review ${args}`);
		const editor = page.getByRole("textbox");
		await expect(editor).toHaveValue("");
		await expect(page.locator("body")).not.toContainText("Authored content");
		await editor.fill(privateText);
		const save = page.getByRole("button", { name: "Save private draft" });
		const form = page.locator("form").filter({ has: editor });
		const action = await form.getAttribute("action");
		assert.ok(action !== null);
		const target = new URL(action, page.url()).href;
		const first = Promise.withResolvers<{ readonly status: number; readonly body: string | null }>();
		await page.route(
			target,
			async (route) => {
				const response = await route.fetch();
				first.resolve({ status: response.status(), body: route.request().postData() });
				await route.fulfill({ status: 204 });
			},
			{ times: 1 },
		);
		const submit = async () => {
			await editor.focus();
			await page.keyboard.press("Tab");
			await expect(save).toBeFocused();
			await page.keyboard.press("Enter");
		};
		const withheld = page.waitForResponse((response) => response.url() === target && response.status() === 204);
		await submit();
		const [lost] = await Promise.all([first.promise, withheld]);
		await expect(editor).toHaveValue(privateText);
		const replay = page.waitForRequest((request) => request.url() === target && request.method() === "POST");
		await submit();
		const resubmitted = await replay;
		expect({
			status: lost.status,
			sameSubmission: lost.body !== null && resubmitted.postData() === lost.body,
		}).toStrictEqual({
			status: 200,
			sameSubmission: true,
		});
		await expect(page.getByRole("heading", { name: "Private draft saved" })).toBeVisible();
		const close = page.getByRole("button", { name: "Close", exact: true });
		await page.keyboard.press("Tab");
		await expect(close).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("heading", { name: "Private draft form closed" })).toBeVisible();
		await closed.wait();

		await openPreview(page, terminal);
		const pick = page.getByRole("button", { name: "Pick element", exact: true });
		await pick.click();
		await pairPreview(page, terminal);
		const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
		const publishPin = async (element: Locator, comment: string) => {
			await pick.click();
			await expect(element).toHaveJSProperty("tabIndex", 0);
			await element.click();
			await expect(pick).toHaveAttribute("aria-pressed", "false");
			await page.getByRole("textbox", { name: "Element comment" }).fill(comment);
			await page.getByRole("button", { name: "Add comment" }).click();
			await expect(page.getByText("Comment added locally", { exact: true })).toBeVisible();
		};
		const originalContext = "<em>Original context</em> & details";
		await publishPin(preview.getByText(originalContext, { exact: true }), "Text pin");
		await publishPin(preview.getByRole("separator"), "Rule pin");
		await closeReview(page);

		const comment = "<b>Submitted annotation</b> 🐿️\nSecond line.";
		closed = await run(`/artefacts-review annotate ${args}`);
		await expect(page.getByRole("heading", { name: "Whole-document annotations" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Save private draft" })).toHaveCount(0);
		await expect(page.locator("body")).not.toContainText("Private notes");
		const annotation = page.getByRole("textbox", { name: "Whole-document comment" });
		await expect(annotation).toHaveJSProperty("spellcheck", false);
		await expect(annotation).toHaveAttribute("autocomplete", "off");
		await expect(annotation).toHaveAttribute("autocapitalize", "off");
		await expect(annotation).toHaveAttribute("autocorrect", "off");
		await expect(annotation).toHaveValue("");
		await annotation.fill(comment);
		await annotation.focus();
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Add annotation" })).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("heading", { name: "Annotation added" })).toBeVisible();
		await close.click();
		await expect(page.getByRole("heading", { name: "Annotation form closed" })).toBeVisible();
		await closed.wait();

		const initialCheck = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await initialCheck).toBe(true);
		const sibling = terminal.reply("sibling");
		terminal.send({ persistSibling: true });
		expect(await sibling).toBe(true);
		await terminal.quit();

		await using restarted = launchPi(tuiMode, scratch.path, "resume");
		terminal = restarted;
		expect(await terminal.reply("ready")).toBe(true);
		closed = await run(`/artefacts-review annotate ${args}`);
		const submitted = page.getByRole("list", { name: "Submitted annotations" });
		const items = submitted.getByRole("listitem");
		await expect(items).toHaveCount(3);
		await expect(items.nth(0)).toContainText("Whole-artefact comment");
		await expect(items.nth(0)).toContainText(comment);
		await expect(items.nth(1)).toContainText("Element pin");
		await expect(items.nth(1)).toContainText("Rule pin");
		await expect(items.nth(1)).toContainText("Open the exact version in Preview to locate this pin.");
		await expect(items.nth(2)).toContainText("Element pin");
		await expect(items.nth(2)).toContainText("Text pin");
		await expect(items.nth(2)).toContainText(originalContext);
		await expect(items.nth(2)).toContainText("example<id>");
		await expect(submitted.locator("b, em, id")).toHaveCount(0);
		await expect(page.locator("script, iframe")).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Pick element" })).toHaveCount(0);
		await expect(page.getByRole("textbox", { name: "Whole-document comment" })).toBeEnabled();
		await expect(page.locator("body")).not.toContainText("Private notes");
		terminal.send("\u001B");
		await closed.wait();
		const tree = terminal.reply("tree");
		terminal.command("/tree");
		await tree;
		const all = terminal.reply("all");
		terminal.send("\u0001");
		await all;
		const branchSummary = terminal.reply("branch-summary");
		terminal.send("fixture-review-point");
		terminal.send("\r");
		await branchSummary;
		const navigated = terminal.reply("navigated");
		terminal.send("\r");
		await navigated;

		closed = await run(`/artefacts-review ${args}`);
		await expect(editor).toHaveValue(privateText);
		terminal.send("\u001B");
		await closed.wait();

		closed = await run(`/artefacts-review discard ${args}`);
		await expect(page.locator("body")).not.toContainText("Private notes");
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Discard private draft" })).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("heading", { name: "Private draft discarded" })).toBeVisible();
		await page.keyboard.press("Tab");
		await expect(close).toBeFocused();
		await page.keyboard.press("Enter");
		await closed.wait();

		closed = await run(`/artefacts-review ${args}`);
		await expect(editor).toHaveValue("");
		terminal.send("\u001B");
		await closed.wait();
		const checked = terminal.reply("checked");
		terminal.send({ check: true });
		expect(await checked).toBe(true);
		await terminal.quit();
	});
}
