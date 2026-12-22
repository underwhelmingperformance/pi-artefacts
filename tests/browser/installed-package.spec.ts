import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";

import { expect, test } from "@playwright/test";

import { testEnvironment } from "../harness/test-profile.ts";
import { installPackedConsumer } from "../package/packed-consumer.ts";
import { closeReview, pairPreview, reviewTerminal } from "./private-review-fixture.ts";
import { submitComment } from "./private-review-form-fixture.ts";

const resources = new AsyncDisposableStack();

async function install(scratch: string) {
	const { consumer, directory } = await installPackedConsumer(scratch, async (command, args, options) => {
		assert.ok(!resources.disposed);
		const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
		const closed = once(child, "close");
		resources.defer(async () => {
			child.kill("SIGKILL");
			await closed;
		});
		const [status, stdout, stderr] = await Promise.all([closed, text(child.stdout), text(child.stderr)]);
		assert.equal(status[0], 0, `${command} failed: ${stderr}`);
		return { stdout, stderr };
	});
	await mkdir(join(directory, "pi"));
	await copyFile(
		new URL("../pi/interactive-terminal-fixture.ts", import.meta.url),
		join(directory, "pi/interactive-terminal-fixture.ts"),
	);
	await Promise.all(
		["pi-workflow.mts", "pi-host.mts", "pi-workflow-extension.ts", "workflow-handoff.ts"].map((file) =>
			copyFile(new URL(`../package/${file}`, import.meta.url), join(consumer, file)),
		),
	);
	const home = join(directory, "home");
	await mkdir(home);
	const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
	return (phase: "create" | "reopen") => {
		assert.ok(!resources.disposed);
		return resources.use(
			reviewTerminal(() =>
				fork("pi-workflow.mts", [sdk, home, phase], {
					cwd: consumer,
					env: { ...testEnvironment(home, process.env), TMPDIR: home, TMP: home, TEMP: home, JITI_FS_CACHE: "false" },
					stdio: ["ignore", "ignore", "pipe", "ipc"],
				}),
			),
		);
	};
}

async function ready(terminal: Readonly<Pick<ReturnType<typeof reviewTerminal>, "reply">>) {
	const [url, result] = await Promise.all([terminal.reply("launched"), terminal.reply("ready")]);
	assert.ok(typeof result === "object" && result !== null && "sessionFile" in result);
	assert.ok("artefactId" in result && typeof result.artefactId === "string");
	const { sessionFile, artefactId } = result;
	assert.ok(typeof url === "string" && typeof sessionFile === "string");
	return { url, sessionFile, artefactId };
}

async function publishRevision() {
	const prefix = join(tmpdir(), "artefacts-distribution-");
	const scratch = resources.use(await mkdtempDisposable(prefix));
	const launch = await install(scratch.path);
	const author = launch("create");
	const published = await ready(author);
	return { scratch, launch, author, ...published };
}

const workflow: { published?: Awaited<ReturnType<typeof publishRevision>> } = {};

test.beforeAll("Install the package, fork a draft and publish two revisions in Pi", async () => {
	workflow.published = await publishRevision();
});

test.afterAll(async () => {
	await resources.disposeAsync();
});

test("the installed extension saves feedback, reopens the revision and exports it before cleanup", async ({
	page,
	browser,
}) => {
	assert.ok(workflow.published);
	const { scratch, launch, author, url, sessionFile, artefactId } = workflow.published;
	const transcript = () => readFile(sessionFile, "utf8");
	const before = await transcript();
	const comment = "Please include the tide height.";
	const preview = page.getByTitle("Limited source-derived preview", { exact: true }).contentFrame();
	const heading = preview.getByRole("heading", { name: "Revised harbour report", exact: true });
	await page.goto(url);
	await expect(heading).toBeVisible();
	await page.getByRole("button", { name: "Whole artefact", exact: true }).click();
	await pairPreview(page, author);
	await page.getByRole("textbox", { name: "Whole-artefact comment" }).fill(comment);
	await submitComment(page, page.getByRole("button", { name: "Add comment" }), comment);
	await expect(page.locator("#comment-status")).toHaveText("Comment added locally");
	await page.getByText("Review and send", { exact: true }).click();
	await page.getByRole("checkbox", { name: "Select comment 1", exact: true }).check();
	await page.getByRole("button", { name: "Share selected…" }).click();
	const dialog = page.getByRole("dialog", { name: "Send comments to Pi?" });
	await expect(dialog).toContainText(comment);
	expect(await transcript()).toBe(before);
	await dialog.getByRole("button", { name: "Send for later", exact: true }).click();
	await expect(page.locator("#comment-status")).toContainText("Comments sent to Pi.");
	await author.quit({ stop: true });
	const sent = await transcript();
	expect(sent.startsWith(before)).toBe(true);
	const entry: unknown = JSON.parse(sent.slice(before.length));
	assert.ok(typeof entry === "object" && entry !== null && "content" in entry && typeof entry.content === "string");
	expect(entry.content.startsWith(`Feedback on ${artefactId}, version 2 (batch `)).toBe(true);
	expect(entry).toMatchObject({
		type: "custom_message",
		customType: "pi-artefacts:feedback",
		content: expect.stringContaining(comment),
	});

	const reader = launch("reopen");
	const reopened = await ready(reader);
	expect(reopened).toMatchObject({ sessionFile, artefactId });
	await page.goto(reopened.url);
	await expect(heading).toBeVisible();
	await page.getByText("Comments", { exact: true }).click();
	await pairPreview(page, reader);
	const row = page.getByRole("list", { name: "Submitted annotations" }).getByRole("listitem");
	await expect(row).toContainText(comment);
	await expect(row).toContainText("Sent");
	await closeReview(page);
	await page.getByText("Export", { exact: true }).click();
	const downloading = page.waitForEvent("download");
	await page.getByRole("link", { name: "Download static HTML (version 2)" }).click();
	const saved = join(scratch.path, "revision.html");
	const download = await downloading;
	await download.saveAs(saved);
	reader.send({ cleanup: true });
	expect(await reader.reply("cleaned")).toBe(true);
	await reader.quit({ stop: true });
	const offline = await browser.newContext({ offline: true });
	try {
		const file = await offline.newPage();
		await file.goto(pathToFileURL(saved).href);
		await expect(file.getByRole("heading", { name: "Revised harbour report" })).toBeVisible();
		await expect(file.getByText("The tide turns at noon.")).toBeVisible();
		expect(await readFile(saved, "utf8")).not.toContain(comment);
	} finally {
		await offline.close();
	}
});
