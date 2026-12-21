import { expect, test } from "@playwright/test";

import type { VersionRef } from "../../src/api/types.ts";
import type { CheckedPublishedSnapshot } from "../../src/server/inert-preview.ts";
import { startNodeInertPreview } from "../../src/server/node-inert-preview.ts";
import { publishedPreviewFixture, sourceFragmentUrl } from "../server/published-preview-fixture.ts";

test("earlier exact entry source leaves the opening source position and inert frame intact", async ({ page }) => {
	const source = `<h1>Opening version</h1>\n${"<p>A line of source</p>\n".repeat(300)}`;
	const opening = publishedPreviewFixture(source);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("<h1>Earlier version</h1>");
	const reads = Array.from({ length: 2 }, () => ({
		started: Promise.withResolvers<void>(),
		result: Promise.withResolvers<CheckedPublishedSnapshot>(),
	}));
	const [first, second] = reads;
	if (first === undefined || second === undefined) {
		throw new Error("Expected two explicit source requests");
	}
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{
			ref: earlier.version.ref,
			read: () => {
				const read = reads.shift();
				if (read === undefined) {
					throw new Error("Unexpected source request");
				}
				read.started.resolve();
				return read.result.promise;
			},
		},
	);
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const previous = page.getByRole("button", { name: "Read version 1 entry source" });
		const region = page.getByRole("region", { name: "Published source" });
		const status = page.locator("#selection-status");
		await region.evaluate((element) => {
			element.scrollTo(0, 250);
		});
		await previous.focus();
		await page.keyboard.press("Enter");
		await first.started.promise;
		await expect(status).toHaveText("Loading version 1 source…");
		await expect(region.locator("code")).toHaveJSProperty("textContent", source);
		await expect(region).toHaveJSProperty("scrollTop", 250);
		first.result.reject(new Error("Checked earlier source unavailable"));
		await expect(status).toHaveText("Could not read version 1 source. Source and preview unchanged.");
		await expect(region).toHaveJSProperty("scrollTop", 250);

		await page.getByRole("button", { name: "Limited source-derived preview", exact: true }).click();
		const frame = page.getByTitle("Limited source-derived preview", { exact: true });
		await expect(frame).toBeVisible();
		const originalFrame = await frame.elementHandle();
		await previous.click();
		await second.started.promise;
		await expect(status).toHaveText("Loading version 1 source…");
		await expect(page.getByText("Version 2", { exact: true })).toBeVisible();
		await expect(page.getByRole("region", { name: "Limited source-derived preview" })).toBeVisible();
		second.result.resolve(earlier);
		await expect(status).toHaveText("Loaded version 1 source. Preview unchanged.");
		await expect(region).toBeHidden();
		await expect(frame).toBeVisible();
		expect(await frame.evaluate((current, before) => current === before, originalFrame)).toBe(true);
		await originalFrame.dispose();

		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		await expect(page.getByText("Exact source — version 1")).toBeVisible();
		await expect(region.locator("code")).toHaveJSProperty("textContent", "<h1>Earlier version</h1>");
		await expect(region).toHaveJSProperty("scrollTop", 0);
		await page.getByRole("button", { name: "Return to version 2 source" }).click();
		await expect(page.getByText("Exact source — version 2")).toBeVisible();
		await expect(region).toHaveJSProperty("scrollTop", 250);
		await expect(page).toHaveURL(preview.url);
	} finally {
		first.result.resolve(earlier);
		second.result.resolve(earlier);
		await preview.close();
	}
});

test.describe("with JavaScript disabled", () => {
	test.use({ javaScriptEnabled: false });

	test("ordinary keyboard links open the selected file and checked earlier entry", async ({ page }) => {
		const opening = publishedPreviewFixture("Opening entry", [
			{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
		]);
		const ref = { ...opening.version.ref, version: 2 };
		const earlierSource = '<h1>Earlier entry</h1><script>document.title = "Authored script";</script>';
		const earlier = publishedPreviewFixture(earlierSource);
		const reads: VersionRef[] = [];
		const preview = await startNodeInertPreview(
			ref,
			{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
			{
				ref: earlier.version.ref,
				read: (candidate) => {
					reads.push(candidate);
					return Promise.resolve(earlier);
				},
			},
		);
		try {
			await page.goto(preview.url);
			const notes = page.getByRole("link", { name: "notes.txt", exact: true });
			const source = page.getByRole("region", { name: "Published source" });
			await notes.focus();
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(`${preview.url}?file=1`);
			await expect(source.locator("code")).toHaveText("Opening notes");
			await expect(page.getByRole("button", { name: "Read version 1 entry source" })).toHaveCount(0);
			expect(reads).toStrictEqual([]);

			const link = page.getByRole("link", { name: "Open version 1 entry source" });
			await link.focus();
			await expect(link).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(new URL("versions/1/entry-source?page=1", preview.url).href);
			await expect(page).toHaveTitle("Exact source — version 1: index.html");
			await expect(page.getByRole("heading", { name: "Exact source — version 1" })).toBeVisible();
			await expect(page.getByRole("heading", { name: "index.html" })).toBeVisible();
			await expect(source.locator("code")).toHaveJSProperty("textContent", earlierSource);
			await expect(page.locator("script, iframe, #rendition-panel")).toHaveCount(0);
			expect(reads).toStrictEqual([earlier.version.ref]);

			await page.goBack();
			await expect(page).toHaveURL(`${preview.url}?file=1`);
			await expect(notes).toHaveAttribute("aria-current", "page");
			await expect(source.locator("code")).toHaveText("Opening notes");
		} finally {
			await preview.close();
		}
	});
});

test("file navigation cancels an earlier-source load and allows a manual retry after it drains", async ({ page }) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const started = Promise.withResolvers<void>();
	const disconnected = Promise.withResolvers<void>();
	const first = Promise.withResolvers<CheckedPublishedSnapshot>();
	const reads = [
		(signal: Readonly<AbortSignal>) => {
			signal.addEventListener(
				"abort",
				() => {
					disconnected.resolve();
				},
				{ once: true },
			);
			started.resolve();
			return first.promise;
		},
		() => Promise.resolve(earlier),
	];
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{
			ref: earlier.version.ref,
			read: (_ref, _guard, signal) => {
				const read = reads.shift();
				if (read === undefined) {
					throw new Error("Unexpected source read");
				}
				return read(signal);
			},
		},
	);
	const earlierUrl = new URL("versions/1/entry-source", preview.url).href;
	const requests: string[] = [];
	page.on("request", (request) => {
		if (request.url() === earlierUrl) {
			requests.push(request.url());
		}
	});
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const source = page.getByRole("region", { name: "Published source" });
		const status = page.locator("#selection-status");
		await compare.click();
		await started.promise;
		await expect(status).toHaveText("Loading version 1 source…");

		await notes.click();
		await disconnected.promise;
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(source.locator("code")).toHaveText("Opening notes");
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await compare.click();
		await expect(status).toHaveText("An earlier source read is still in progress. Try again.");
		await expect(compare).toBeEnabled();
		await expect(source).not.toHaveAttribute("aria-busy");
		await expect(source.locator("code")).toHaveText("Opening notes");

		first.resolve(earlier);
		// The server already awaits this promise, so it releases admission before the retry click.
		await first.promise;
		await compare.click();
		await expect(status).toHaveText("Loaded version 1 source. Preview unchanged.");
		await expect(source.locator("code")).toHaveText("Earlier entry");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		expect(requests).toStrictEqual([earlierUrl, earlierUrl, earlierUrl]);
	} finally {
		first.resolve(earlier);
		await preview.close();
	}
});

test("a failed file click offers ordinary recovery without the Navigation API", async ({ page }) => {
	const openingSource = "Opening entry\n".repeat(300);
	const opening = publishedPreviewFixture(openingSource, [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
		{ path: "summary.txt", mediaType: "text/plain", data: "Opening summary" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const releaseFragment = Promise.withResolvers<void>();
	const openingUrl = `${preview.url}#source`;
	const notesUrl = `${preview.url}?file=1`;
	const documentRequests: string[] = [];
	page.on("request", (request) => {
		if (request.isNavigationRequest()) {
			documentRequests.push(request.url());
		}
	});
	try {
		await page.addInitScript(() => {
			Object.defineProperty(globalThis, "navigation", { value: undefined, configurable: true });
		});
		await page.goto(openingUrl);
		await page.route(sourceFragmentUrl(notesUrl), async (route) => {
			await releaseFragment.promise;
			await route.abort();
		});
		const source = page.getByRole("region", { name: "Published source" });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const recovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		const entry = page.getByRole("link", { name: "index.html", exact: true });
		const historyLength = await page.evaluate(() => history.length);
		await source.evaluate((element) => {
			element.scrollTo(0, 250);
		});
		await expect(page.getByRole("link", { name: "Open version 1 entry source" })).toHaveCount(0);
		await notes.click();
		await expect(source).toHaveAttribute("aria-busy", "true");
		await expect(compare).toBeDisabled();
		await expect(recovery).toHaveCount(0);

		releaseFragment.resolve();
		await expect(page.locator("#selection-status")).toHaveText(
			"Could not read notes.txt. Source and preview unchanged.",
		);
		await expect(source).not.toHaveAttribute("aria-busy");
		await expect(compare).toBeEnabled();
		await expect(recovery).toHaveAttribute("href", notesUrl);
		await expect(page).toHaveURL(openingUrl);
		await expect(entry).toHaveAttribute("aria-current", "page");
		await expect(source.locator("code")).toHaveJSProperty("textContent", openingSource);
		await expect(source).toHaveJSProperty("scrollTop", 250);
		expect(await page.evaluate(() => history.length)).toBe(historyLength);

		await entry.click();
		await expect(recovery).toHaveAttribute("href", notesUrl);
		await expect(page).toHaveURL(openingUrl);
		await expect(compare).toBeEnabled();
		expect(await page.evaluate(() => history.length)).toBe(historyLength);
		await compare.click();
		await expect(source.locator("code")).toHaveText("Earlier entry");
		await page.getByRole("button", { name: "Return to version 2 source" }).click();
		await expect(source.locator("code")).toHaveJSProperty("textContent", openingSource);
		await expect(recovery).toHaveAttribute("href", notesUrl);
		await page.getByRole("link", { name: "summary.txt", exact: true }).click();
		await expect(source.locator("code")).toHaveText("Opening summary");
		await expect(recovery).toHaveAttribute("href", notesUrl);
		expect(documentRequests).toStrictEqual([preview.url]);

		await recovery.focus();
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL(notesUrl);
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(source.locator("code")).toHaveText("Opening notes");
		await expect(recovery).toHaveCount(0);
		expect(documentRequests).toStrictEqual([preview.url, notesUrl]);
	} finally {
		releaseFragment.resolve();
		try {
			await page.unrouteAll({ behavior: "wait" });
		} finally {
			await preview.close();
		}
	}
});

test("same-tab recovery cancels an earlier-source read before loading the full page", async ({ page }) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const readStarted = Promise.withResolvers<void>();
	const releaseRead = Promise.withResolvers<void>();
	const readReady = Promise.withResolvers<void>();
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{
			ref: earlier.version.ref,
			read: async () => {
				readStarted.resolve();
				await releaseRead.promise;
				readReady.resolve();
				return earlier;
			},
		},
	);
	const notesUrl = `${preview.url}?file=1`;
	const earlierUrl = new URL("versions/1/entry-source", preview.url).href;
	const documentRequested = Promise.withResolvers<void>();
	const releaseDocument = Promise.withResolvers<void>();
	const fragmentSettled = Promise.withResolvers<"finished" | "failed">();
	page.on("requestfinished", (request) => {
		if (request.url() === earlierUrl) {
			fragmentSettled.resolve("finished");
		}
	});
	page.on("requestfailed", (request) => {
		if (request.url() === earlierUrl) {
			fragmentSettled.resolve("failed");
		}
	});
	const activation = Promise.withResolvers<string>();
	const activationPrefix = "Recovery activation: ";
	page.on("console", (message) => {
		const text = message.text();
		if (text.startsWith(activationPrefix)) {
			activation.resolve(text.slice(activationPrefix.length));
		}
	});
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		await page.route(sourceFragmentUrl(notesUrl), (route) => route.fulfill({ status: 503 }));
		await page.route(notesUrl, async (route) => {
			documentRequested.resolve();
			await releaseDocument.promise;
			await route.continue();
		});
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		const recovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const status = page.locator("#selection-status");
		const source = page.getByRole("region", { name: "Published source" });
		await notes.click();
		await expect(recovery).toHaveAttribute("href", notesUrl);
		await compare.click();
		await readStarted.promise;

		await recovery.evaluate((link, prefix) => {
			// Observe the controller's handling while suppressing native navigation for these alternative activations.
			const suppressNavigation = new AbortController();
			link.addEventListener(
				"click",
				(event) => {
					event.preventDefault();
				},
				{ signal: suppressNavigation.signal },
			);
			for (const init of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
				link.dispatchEvent(new MouseEvent("click", { cancelable: true, ...init }));
			}
			link.setAttribute("target", "_blank");
			link.dispatchEvent(new MouseEvent("click", { cancelable: true }));
			link.removeAttribute("target");
			suppressNavigation.abort();
			// Capture after the controller's click handler, before the browser starts the default navigation.
			link.addEventListener(
				"click",
				(event) => {
					console.info(
						prefix +
							JSON.stringify({
								defaultPrevented: event.defaultPrevented,
								busy: document.querySelector("#source")?.hasAttribute("aria-busy"),
								status: document.querySelector("#selection-status")?.textContent,
								comparisonEnabled: document.querySelector("#previous-source")?.matches(":enabled"),
								source: document.querySelector("#source code")?.textContent,
							}),
					);
				},
				{ once: true },
			);
		}, activationPrefix);
		await expect(source).toHaveAttribute("aria-busy", "true");
		await expect(status).toHaveText("Loading version 1 source…");
		await recovery.focus();
		await page.keyboard.press("Enter");
		expect(JSON.parse(await activation.promise)).toStrictEqual({
			defaultPrevented: false,
			busy: false,
			status: "",
			comparisonEnabled: true,
			source: "Opening entry",
		});
		await documentRequested.promise;
		releaseRead.resolve();
		await readReady.promise;
		expect(await fragmentSettled.promise).toBe("failed");
		releaseDocument.resolve();

		await page.waitForURL(notesUrl, { waitUntil: "load" });
		await expect(source.locator("code")).toHaveText("Opening notes");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(recovery).toHaveCount(0);
	} finally {
		releaseRead.resolve();
		releaseDocument.resolve();
		try {
			await page.unrouteAll({ behavior: "wait" });
		} finally {
			await preview.close();
		}
	}
});

test("a failed Return keeps both file recoveries and a retry clears only the opening file", async ({ page }) => {
	const openingNotes = "Opening notes\n".repeat(300);
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: openingNotes },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const notesUrl = `${preview.url}?file=1`;
	const earlierUrl = new URL("versions/1/entry-source", preview.url).href;
	const documentRequests: string[] = [];
	page.on("request", (request) => {
		if (request.isNavigationRequest()) {
			documentRequests.push(request.url());
		}
	});
	try {
		await page.goto(notesUrl);
		await page.route(sourceFragmentUrl(preview.url), (route) => route.fulfill({ status: 503 }));
		await page.route(earlierUrl, (route) => route.fulfill({ status: 503 }), { times: 1 });
		await page.route(sourceFragmentUrl(notesUrl), (route) => route.fulfill({ status: 503 }), { times: 1 });
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		const entry = page.getByRole("link", { name: "index.html", exact: true });
		const source = page.getByRole("region", { name: "Published source" });
		const code = source.locator("code");
		const status = page.locator("#selection-status");
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const returnToOpening = page.getByRole("button", { name: "Return to version 2 source" });
		const entryRecovery = page.getByRole("link", { name: "Open index.html as a page" });
		const recovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const historyLength = await page.evaluate(() => history.length);
		await source.evaluate((element) => {
			element.scrollTo(0, 250);
		});

		await entry.click();
		await expect(entryRecovery).toHaveAttribute("href", `${preview.url}#source`);
		await compare.click();
		await expect(status).toHaveText("Could not read version 1 source. Source and preview unchanged.");
		await expect(code).toHaveJSProperty("textContent", openingNotes);
		await expect(entryRecovery).toHaveAttribute("href", `${preview.url}#source`);

		await compare.click();
		await expect(code).toHaveText("Earlier entry");
		await expect(entryRecovery).toHaveAttribute("href", `${preview.url}#source`);
		await returnToOpening.click();
		await expect(status).toHaveText("Could not read notes.txt. Source and preview unchanged.");
		await expect(recovery).toHaveAttribute("href", notesUrl);
		await expect(entryRecovery).toHaveAttribute("href", `${preview.url}#source`);
		await expect(returnToOpening).toBeEnabled();
		await expect(source).not.toHaveAttribute("aria-busy");
		await expect(code).toHaveText("Earlier entry");
		await expect(page.getByText("Exact source — version 1")).toBeVisible();
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(page).toHaveURL(notesUrl);
		expect(await page.evaluate(() => history.length)).toBe(historyLength);
		expect(documentRequests).toStrictEqual([notesUrl]);

		await returnToOpening.click();
		await expect(status).toHaveText("Loaded version 2 source. Preview unchanged.");
		await expect(code).toHaveJSProperty("textContent", openingNotes);
		await expect(source).toHaveJSProperty("scrollTop", 250);
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(page).toHaveURL(notesUrl);
		await expect(recovery).toHaveCount(0);
		await expect(entryRecovery).toHaveAttribute("href", `${preview.url}#source`);
		expect(await page.evaluate(() => history.length)).toBe(historyLength);
		expect(documentRequests).toStrictEqual([notesUrl]);
	} finally {
		await preview.close();
	}
});

test("retry after failed Back to a direct #source URL preserves Forward and unrelated recovery", async ({ page }) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
		{ path: "summary.txt", mediaType: "text/plain", data: "Opening summary" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const notesPage = `${preview.url}?file=1`;
	const notesUrl = `${notesPage}#source`;
	const summaryUrl = `${preview.url}?file=2`;
	let documentRequests = 0;
	page.on("request", (request) => {
		if (request.isNavigationRequest()) {
			documentRequests += 1;
		}
	});
	try {
		await page.goto(notesUrl);
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		const entry = page.getByRole("link", { name: "index.html", exact: true });
		const summary = page.getByRole("link", { name: "summary.txt", exact: true });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const code = page.getByRole("region", { name: "Published source" }).locator("code");
		const status = page.locator("#selection-status");
		const notesRecovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const summaryRecovery = page.getByRole("link", { name: "Open summary.txt as a page" });
		const historyLength = await page.evaluate(() => history.length);
		await expect(code).toHaveText("Opening notes");
		await compare.click();
		await expect(code).toHaveText("Earlier entry");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(page).toHaveURL(notesUrl);
		await page.getByRole("button", { name: "Return to version 2 source" }).click();
		await expect(code).toHaveText("Opening notes");
		await expect(page).toHaveURL(notesUrl);
		expect(await page.evaluate(() => history.length)).toBe(historyLength);

		await entry.click();
		await expect(page).toHaveURL(preview.url);
		await expect(code).toHaveText("Opening entry");
		await page.goBack();
		await expect(page).toHaveURL(notesUrl);
		await expect(code).toHaveText("Opening notes");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(compare).toBeEnabled();
		expect(documentRequests).toBe(1);

		await page.goForward();
		await expect(entry).toHaveAttribute("aria-current", "page");
		await page.route(sourceFragmentUrl(notesPage), (route) => route.fulfill({ status: 503 }), { times: 1 });
		await page.route(sourceFragmentUrl(summaryUrl), (route) => route.fulfill({ status: 503 }));

		await page.goBack();
		await expect(page).toHaveURL(notesUrl);
		await expect(status).toHaveText("Could not read notes.txt. Source and preview unchanged.");
		await expect(notesRecovery).toHaveAttribute("href", notesPage);
		await expect(code).toHaveText("Opening entry");
		await expect(entry).toHaveAttribute("aria-current", "page");
		await expect(compare).toBeDisabled();

		await summary.click();
		await expect(status).toHaveText("Could not read summary.txt. Source and preview unchanged.");
		await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);
		await expect(notesRecovery).toHaveAttribute("href", notesPage);
		await expect(page).toHaveURL(notesUrl);

		await notes.click();
		await expect(code).toHaveText("Opening notes");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(compare).toBeEnabled();
		await expect(notesRecovery).toHaveCount(0);
		await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);
		await expect(page).toHaveURL(notesUrl);
		expect(await page.evaluate(() => history.length)).toBe(historyLength + 1);

		await page.goForward();
		await expect(page).toHaveURL(preview.url);
		await expect(code).toHaveText("Opening entry");
		await expect(entry).toHaveAttribute("aria-current", "page");
		await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);
		expect(documentRequests).toBe(1);
	} finally {
		await preview.close();
	}
});

test("repeated Back to the same checked file clears only its traversal recovery on return", async ({ page }) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
		{ path: "summary.txt", mediaType: "text/plain", data: "Opening summary" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const notesUrl = `${preview.url}?file=1`;
	const notesAtSource = `${notesUrl}#source`;
	const summaryUrl = `${preview.url}?file=2`;
	const notesFragment = sourceFragmentUrl(notesUrl);
	const documentRequests: string[] = [];
	page.on("request", (request) => {
		if (request.isNavigationRequest()) {
			documentRequests.push(request.url());
		}
	});
	try {
		await page.goto(notesUrl);
		const entry = page.getByRole("link", { name: "index.html", exact: true });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const source = page.getByRole("region", { name: "Published source" });
		const status = page.locator("#selection-status");
		const notesRecovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const summaryRecovery = page.getByRole("link", { name: "Open summary.txt as a page" });
		await page.route(sourceFragmentUrl(summaryUrl), (route) => route.fulfill({ status: 503 }));
		await page.getByRole("link", { name: "summary.txt", exact: true }).click();
		await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);

		await page.evaluate(() => {
			history.pushState(undefined, "", "#source");
		});
		await expect(page).toHaveURL(notesAtSource);
		await entry.click();
		await expect(page).toHaveURL(preview.url);
		await expect(entry).toHaveAttribute("aria-current", "page");
		const historyLength = await page.evaluate(() => history.length);
		await page.route(notesFragment, (route) => route.fulfill({ status: 503 }));

		const failBackToNotes = async (target: string): Promise<void> => {
			const failedRead = page.waitForResponse(notesFragment);
			await page.goBack();
			await failedRead;
			await expect(page).toHaveURL(target);
			await expect(status).toHaveText("Could not read notes.txt. Source and preview unchanged.");
			await expect(notesRecovery).toHaveAttribute("href", notesUrl);
			await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);
			await expect(entry).toHaveAttribute("aria-current", "page");
			await expect(source.locator("code")).toHaveText("Opening entry");
			await expect(compare).toBeDisabled();
		};
		await failBackToNotes(notesAtSource);
		await failBackToNotes(notesUrl);

		await page.evaluate(() => {
			history.go(2);
		});
		await expect(page).toHaveURL(preview.url);
		await expect(status).toBeEmpty();
		await expect(compare).toBeEnabled();
		await expect(entry).toHaveAttribute("aria-current", "page");
		await expect(source.locator("code")).toHaveText("Opening entry");
		await expect(notesRecovery).toHaveCount(0);
		await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);
		expect(await page.evaluate(() => history.length)).toBe(historyLength);
		expect(documentRequests).toStrictEqual([notesUrl]);
	} finally {
		await preview.close();
	}
});

test("returning to displayed source clears the latest failed traversal even when its recovery already exists", async ({
	page,
}) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
		{ path: "summary.txt", mediaType: "text/plain", data: "Opening summary" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const notesUrl = `${preview.url}?file=1`;
	const summaryUrl = `${preview.url}?file=2`;
	const documentRequests: string[] = [];
	page.on("request", (request) => {
		if (request.isNavigationRequest()) {
			documentRequests.push(request.url());
		}
	});
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const summary = page.getByRole("link", { name: "summary.txt", exact: true });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const code = page.getByRole("region", { name: "Published source" }).locator("code");
		const status = page.locator("#selection-status");
		const notesRecovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const entryRecovery = page.getByRole("link", { name: "Open index.html as a page" });
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(code).toHaveText("Opening notes");
		await summary.click();
		await expect(code).toHaveText("Opening summary");
		const historyLength = await page.evaluate(() => history.length);
		await page.route(sourceFragmentUrl(notesUrl), (route) => route.fulfill({ status: 503 }));
		await page.route(sourceFragmentUrl(preview.url), (route) => route.fulfill({ status: 503 }));

		await page.goBack();
		await expect(page).toHaveURL(notesUrl);
		await expect(status).toHaveText("Could not read notes.txt. Source and preview unchanged.");
		await expect(notesRecovery).toHaveAttribute("href", notesUrl);

		await page.goBack();
		await expect(page).toHaveURL(preview.url);
		await expect(status).toHaveText("Could not read index.html. Source and preview unchanged.");
		await expect(entryRecovery).toHaveAttribute("href", `${preview.url}#source`);

		await page.goForward();
		await expect(page).toHaveURL(notesUrl);
		await expect(status).toHaveText("Could not read notes.txt. Source and preview unchanged.");
		await expect(notesRecovery).toHaveAttribute("href", notesUrl);
		await expect(entryRecovery).toHaveAttribute("href", `${preview.url}#source`);
		await expect(compare).toBeDisabled();

		await page.goForward();
		await expect(page).toHaveURL(summaryUrl);
		await expect(status).toBeEmpty();
		await expect(compare).toBeEnabled();
		await expect(summary).toHaveAttribute("aria-current", "page");
		await expect(code).toHaveText("Opening summary");
		await expect(notesRecovery).toHaveCount(0);
		await expect(entryRecovery).toHaveAttribute("href", `${preview.url}#source`);
		expect(await page.evaluate(() => history.length)).toBe(historyLength);
		expect(documentRequests).toStrictEqual([preview.url, preview.url.replace("/viewer", "/rendition")]);
	} finally {
		await preview.close();
	}
});

test("returning during a different pending traversal keeps the earlier failed file's recovery", async ({ page }) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
		{ path: "summary.txt", mediaType: "text/plain", data: "Opening summary" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const notesUrl = `${preview.url}?file=1`;
	const summaryUrl = `${preview.url}?file=2`;
	const entryTraversalStarted = Promise.withResolvers<void>();
	const releaseEntryTraversal = Promise.withResolvers<void>();
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const summary = page.getByRole("link", { name: "summary.txt", exact: true });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const source = page.getByRole("region", { name: "Published source" });
		const status = page.locator("#selection-status");
		const notesRecovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const entryRecovery = page.getByRole("link", { name: "Open index.html as a page" });
		await page.getByRole("link", { name: "notes.txt", exact: true }).click();
		await expect(source.locator("code")).toHaveText("Opening notes");
		await summary.click();
		await expect(source.locator("code")).toHaveText("Opening summary");
		await page.route(sourceFragmentUrl(notesUrl), (route) => route.fulfill({ status: 503 }));
		await page.route(sourceFragmentUrl(preview.url), async (route) => {
			entryTraversalStarted.resolve();
			await releaseEntryTraversal.promise;
			await route.abort();
		});

		await page.goBack();
		await expect(page).toHaveURL(notesUrl);
		await expect(status).toHaveText("Could not read notes.txt. Source and preview unchanged.");
		await expect(notesRecovery).toHaveAttribute("href", notesUrl);

		await page.goBack();
		await entryTraversalStarted.promise;
		await expect(page).toHaveURL(preview.url);
		await expect(status).toHaveText("Loading index.html…");
		await expect(source).toHaveAttribute("aria-busy", "true");
		await expect(notesRecovery).toHaveAttribute("href", notesUrl);

		await page.evaluate(() => {
			history.go(2);
		});
		await expect(page).toHaveURL(summaryUrl);
		await expect(compare).toBeEnabled();
		await expect(source).not.toHaveAttribute("aria-busy");
		await expect(status).toBeEmpty();
		await expect(summary).toHaveAttribute("aria-current", "page");
		await expect(source.locator("code")).toHaveText("Opening summary");
		await expect(notesRecovery).toHaveAttribute("href", notesUrl);
		await expect(entryRecovery).toHaveCount(0);
	} finally {
		releaseEntryTraversal.resolve();
		try {
			await page.unrouteAll({ behavior: "wait" });
		} finally {
			await preview.close();
		}
	}
});

test("a failed explicit retry upgrades traversal recovery across fragments until source loads", async ({ page }) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const notesUrl = `${preview.url}?file=1`;
	const notesAtSource = `${notesUrl}#source`;
	const notesFragment = sourceFragmentUrl(notesUrl);
	const pendingTraversalStarted = Promise.withResolvers<void>();
	const releasePendingTraversal = Promise.withResolvers<void>();
	try {
		await page.goto(notesUrl);
		const entry = page.getByRole("link", { name: "index.html", exact: true });
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const source = page.getByRole("region", { name: "Published source" });
		const status = page.locator("#selection-status");
		const recovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const failure = "Could not read notes.txt. Source and preview unchanged.";
		await page.evaluate(() => {
			history.pushState(undefined, "", "#source");
		});
		await entry.click();
		await expect(source.locator("code")).toHaveText("Opening entry");
		const historyLength = await page.evaluate(() => history.length);
		let attempts = 0;
		await page.route(notesFragment, async (route) => {
			if (++attempts === 2) {
				pendingTraversalStarted.resolve();
				await releasePendingTraversal.promise;
				await route.abort();
				return;
			}
			await route.fulfill({ status: 503 });
		});

		await page.goBack();
		await expect(page).toHaveURL(notesAtSource);
		await expect(status).toHaveText(failure);
		await expect(recovery).toHaveAttribute("href", notesUrl);

		await page.goBack();
		await pendingTraversalStarted.promise;
		await expect(page).toHaveURL(notesUrl);
		await expect(status).toHaveText("Loading notes.txt…");
		await expect(source).toHaveAttribute("aria-busy", "true");
		await notes.click();
		await expect(status).toHaveText(failure);
		await expect(source).not.toHaveAttribute("aria-busy");
		await expect(recovery).toHaveAttribute("href", notesUrl);

		await page.evaluate(() => {
			history.go(2);
		});
		await expect(page).toHaveURL(preview.url);
		await expect(status).toBeEmpty();
		await expect(compare).toBeEnabled();
		await expect(entry).toHaveAttribute("aria-current", "page");
		await expect(source.locator("code")).toHaveText("Opening entry");
		await expect(recovery).toHaveAttribute("href", notesUrl);

		await page.goBack();
		await expect(page).toHaveURL(notesAtSource);
		await expect(status).toHaveText(failure);
		await page.goForward();
		await expect(page).toHaveURL(preview.url);
		await expect(status).toBeEmpty();
		await expect(recovery).toHaveAttribute("href", notesUrl);
		expect(await page.evaluate(() => history.length)).toBe(historyLength);

		releasePendingTraversal.resolve();
		await page.unrouteAll({ behavior: "wait" });
		await page.goBack();
		await expect(page).toHaveURL(notesAtSource);
		await expect(source.locator("code")).toHaveText("Opening notes");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(recovery).toHaveCount(0);
	} finally {
		releasePendingTraversal.resolve();
		try {
			await page.unrouteAll({ behavior: "wait" });
		} finally {
			await preview.close();
		}
	}
});

for (const [traversal, priorRecovery] of [
	["Back", false],
	["Back", true],
	["Forward", false],
	["Forward", true],
] as const) {
	const recoveryContext = priorRecovery ? "with prior recovery" : "without prior recovery";
	test(`a failed ${traversal} keeps source and blocks comparison (${recoveryContext})`, async ({ page }) => {
		const opening = publishedPreviewFixture("Opening entry", [
			{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
			{ path: "summary.txt", mediaType: "text/plain", data: "Opening summary" },
		]);
		const ref = { ...opening.version.ref, version: 2 };
		const earlier = publishedPreviewFixture("Earlier entry");
		const reads: VersionRef[] = [];
		const preview = await startNodeInertPreview(
			ref,
			{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
			{
				ref: earlier.version.ref,
				read: (candidate) => {
					reads.push(candidate);
					return Promise.resolve(earlier);
				},
			},
		);
		const notesUrl = `${preview.url}?file=1`;
		const summaryUrl = `${preview.url}?file=2`;
		const back = traversal === "Back";
		const displayedUrl = back ? notesUrl : preview.url;
		const requestedUrl = back ? preview.url : notesUrl;
		const recoveryUrl = back ? `${preview.url}#source` : notesUrl;
		const displayedFile = back ? "notes.txt" : "index.html";
		const requestedFile = back ? "index.html" : "notes.txt";
		const displayedSource = back ? "Opening notes" : "Opening entry";
		const requestedSource = back ? "Opening entry" : "Opening notes";
		const traverse = () => (back ? page.goBack() : page.goForward());
		const documentRequests: string[] = [];
		const fragmentRequests: string[] = [];
		page.on("request", (request) => {
			const url = request.url();
			if (request.isNavigationRequest()) {
				documentRequests.push(url);
			} else if (url === sourceFragmentUrl(displayedUrl) || url === sourceFragmentUrl(requestedUrl)) {
				fragmentRequests.push(url);
			}
		});
		try {
			await page.goto(preview.url);
			await page.getByRole("button", { name: "Exact source", exact: true }).click();
			const source = page.getByRole("region", { name: "Published source" });
			const compare = page.getByRole("button", { name: "Read version 1 entry source" });
			const status = page.locator("#selection-status");
			const displayed = page.getByRole("link", { name: displayedFile, exact: true });
			const requested = page.getByRole("link", { name: requestedFile, exact: true });
			const recovery = page.getByRole("link", { name: `Open ${requestedFile} as a page` });
			const summaryRecovery = page.getByRole("link", { name: "Open summary.txt as a page" });
			await page.route(sourceFragmentUrl(summaryUrl), (route) => route.fulfill({ status: 503 }));
			await page.getByRole("link", { name: "summary.txt", exact: true }).click();
			await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);
			await page.getByRole("link", { name: "notes.txt", exact: true }).click();
			await expect(page).toHaveURL(notesUrl);
			if (!back) {
				await page.goBack();
			}
			await expect(displayed).toHaveAttribute("aria-current", "page");
			const requestedFragment = sourceFragmentUrl(requestedUrl);
			const failure = `Could not read ${requestedFile}. Source and preview unchanged.`;
			await page.route(requestedFragment, (route) => route.fulfill({ status: 503 }));
			if (priorRecovery) {
				await requested.click();
				await expect(status).toHaveText(failure);
				await expect(recovery).toHaveAttribute("href", recoveryUrl);
				await expect(compare).toBeEnabled();
				await expect(page).toHaveURL(displayedUrl);
			}
			const historyLength = await page.evaluate(() => history.length);

			const failedRead = page.waitForResponse(requestedFragment);
			await traverse();
			await failedRead;
			await expect(page).toHaveURL(requestedUrl);
			await expect(recovery).toHaveAttribute("href", recoveryUrl);
			await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);
			await expect(source).not.toHaveAttribute("aria-busy");
			await expect(compare).toBeDisabled();
			await compare.dispatchEvent("click");
			await expect(status).toHaveText(failure);
			await expect(displayed).toHaveAttribute("aria-current", "page");
			await expect(requested).not.toHaveAttribute("aria-current");
			await expect(source.locator("code")).toHaveText(displayedSource);
			expect(await page.evaluate(() => history.length)).toBe(historyLength);

			const fragmentsBeforeAbandonment = [...fragmentRequests];
			await (back ? displayed.click() : page.goBack());
			await expect(page).toHaveURL(displayedUrl);
			await expect(displayed).toHaveAttribute("aria-current", "page");
			await expect(source.locator("code")).toHaveText(displayedSource);
			await expect(compare).toBeEnabled();
			await expect(recovery).toHaveCount(priorRecovery ? 1 : 0);
			if (priorRecovery) {
				await expect(recovery).toHaveAttribute("href", recoveryUrl);
			}
			await expect(summaryRecovery).toHaveAttribute("href", summaryUrl);
			expect(fragmentRequests).toStrictEqual(fragmentsBeforeAbandonment);
			expect(documentRequests).toStrictEqual([preview.url, preview.url.replace("/viewer", "/rendition")]);

			await traverse();
			await expect(status).toHaveText(failure);
			await expect(recovery).toHaveAttribute("href", recoveryUrl);
			await recovery.click();
			await expect(page).toHaveURL(recoveryUrl);
			await expect(source.locator("code")).toHaveText(requestedSource);
			await expect(requested).toHaveAttribute("aria-current", "page");
			await expect(compare).toBeEnabled();
			await expect(recovery).toHaveCount(0);
			expect(documentRequests).toStrictEqual([preview.url, preview.url.replace("/viewer", "/rendition"), requestedUrl]);
			expect(reads).toStrictEqual([]);
		} finally {
			await preview.close();
		}
	});
}

test("cancelling a pending Back keeps the target file's prior recovery", async ({ page }) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
	]);
	const ref = { ...opening.version.ref, version: 2 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const notesUrl = `${preview.url}?file=1`;
	const fragmentUrl = sourceFragmentUrl(notesUrl);
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	try {
		await page.goto(notesUrl);
		const entry = page.getByRole("link", { name: "index.html", exact: true });
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		const recovery = page.getByRole("link", { name: "Open notes.txt as a page" });
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const source = page.getByRole("region", { name: "Published source" });
		const code = source.locator("code");
		const status = page.locator("#selection-status");
		await entry.click();
		await expect(page).toHaveURL(preview.url);
		await expect(code).toHaveText("Opening entry");
		await page.route(fragmentUrl, (route) => route.fulfill({ status: 503 }), { times: 1 });
		await notes.click();
		await expect(status).toHaveText("Could not read notes.txt. Source and preview unchanged.");
		await expect(recovery).toHaveAttribute("href", notesUrl);
		await expect(page).toHaveURL(preview.url);

		await page.route(fragmentUrl, async (route) => {
			arrived.resolve();
			await release.promise;
			await route.abort();
		});
		try {
			await page.goBack();
			await arrived.promise;
			await expect(page).toHaveURL(notesUrl);
			await expect(status).toHaveText("Loading notes.txt…");
			await expect(source).toHaveAttribute("aria-busy", "true");
			await expect(compare).toBeDisabled();
			await expect(recovery).toHaveAttribute("href", notesUrl);

			await page.goForward();
			await expect(page).toHaveURL(preview.url);
			await expect(source).not.toHaveAttribute("aria-busy");
			await expect(compare).toBeEnabled();
			await expect(entry).toHaveAttribute("aria-current", "page");
			await expect(code).toHaveText("Opening entry");
			await expect(status).toBeEmpty();
			await expect(recovery).toHaveAttribute("href", notesUrl);
		} finally {
			release.resolve();
			await page.unrouteAll({ behavior: "wait" });
		}

		await page.goBack();
		await expect(page).toHaveURL(notesUrl);
		await expect(code).toHaveText("Opening notes");
		await expect(notes).toHaveAttribute("aria-current", "page");
		await expect(recovery).toHaveCount(0);
	} finally {
		await preview.close();
	}
});

test("Back keeps the canonical file selection while its source load is pending", async ({ page }) => {
	const opening = publishedPreviewFixture("Opening entry", [
		{ path: "notes.txt", mediaType: "text/plain", data: "Opening notes" },
	]);
	const ref = { ...opening.version.ref, version: 4 };
	const earlier = publishedPreviewFixture("Earlier entry");
	const preview = await startNodeInertPreview(
		ref,
		{ readPublished: () => Promise.resolve({ ...opening, version: { ...opening.version, ref } }) },
		{ ref: earlier.version.ref, read: () => Promise.resolve(earlier) },
	);
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	try {
		await page.goto(preview.url);
		await page.getByRole("button", { name: "Exact source", exact: true }).click();
		const notes = page.getByRole("link", { name: "notes.txt", exact: true });
		const entry = page.getByRole("link", { name: "index.html", exact: true });
		const source = page.getByRole("region", { name: "Published source" });
		const code = source.locator("code");
		const status = page.locator("#selection-status");
		const compare = page.getByRole("button", { name: "Read version 1 entry source" });
		const returnToOpening = page.getByRole("button", { name: "Return to version 4 source" });

		await notes.click();
		await expect(notes).toHaveAttribute("aria-current", "page");
		await compare.click();
		await expect(code).toHaveText("Earlier entry");
		await expect(page).toHaveURL(`${preview.url}?file=1`);
		await expect(notes).toHaveAttribute("aria-current", "page");
		await returnToOpening.click();
		await expect(code).toHaveText("Opening notes");
		await expect(page).toHaveURL(`${preview.url}?file=1`);

		await compare.click();
		await expect(code).toHaveText("Earlier entry");
		await page.route(sourceFragmentUrl(preview.url), async (route) => {
			const response = await route.fetch();
			arrived.resolve();
			await release.promise;
			await route.fulfill({ response });
		});
		await page.goBack();
		await arrived.promise;
		await expect(page).toHaveURL(preview.url);
		await expect(returnToOpening).toBeDisabled();
		await returnToOpening.dispatchEvent("click");
		await expect(status).toHaveText("Loading index.html…");
		await expect(source).toHaveAttribute("aria-busy", "true");
		await expect(code).toHaveText("Earlier entry");

		release.resolve();
		await expect(code).toHaveText("Opening entry");
		await expect(entry).toHaveAttribute("aria-current", "page");
		await expect(compare).toBeEnabled();
		await expect(page).toHaveURL(preview.url);
	} finally {
		release.resolve();
		try {
			await page.unrouteAll({ behavior: "wait" });
		} finally {
			await preview.close();
		}
	}
});
