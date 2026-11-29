import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { on, once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

function launchPi(tuiMode: "regular" | "fullscreen", scratch: string, phase: "initial" | "resume") {
	const child = fork(new URL("private-review-terminal.ts", import.meta.url), [tuiMode, scratch, phase], {
		env: { ...process.env, PI_OFFLINE: "1", TMPDIR: scratch, TMP: scratch, TEMP: scratch },
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const lifetime = new AbortController();
	const exited: Promise<readonly unknown[]> = once(child, "close");
	child.once("close", () => {
		lifetime.abort(new Error("Pi terminal fixture exited before replying"));
	});
	const messages: AsyncIterator<readonly unknown[]> = on(child, "message", { signal: lifetime.signal });
	return {
		send: (input: string | object) => child.send(input),
		command: (input: string) => {
			child.send(`\u001B[200~${input}\u001B[201~`);
			child.send("\r");
		},
		async reply(kind: string): Promise<unknown> {
			const next = await messages.next();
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

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`keeps private drafts separate from submitted annotations in ${tuiMode} Pi`, async ({ page }) => {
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
		await expect(submitted.getByRole("listitem")).toHaveText(comment);
		await expect(submitted.locator("b")).toHaveCount(0);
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
