import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cloneParent } from "../../src/pi/clone-parent.ts";
import { BINDING_MUTATION_REFERENCE_TYPE, PUBLICATION_REFERENCE_TYPE } from "../../src/pi/registry-reference.ts";

const directories: string[] = [];

function read(path: string) {
	return readFile(path, "utf8");
}

async function fixture() {
	const directory = await mkdtemp(join(import.meta.dirname, ".clone-parent-"));
	directories.push(directory);
	const manager = SessionManager.create(directory, directory);
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);
	const event: SessionStartEvent = { type: "session_start", reason: "fork", previousSessionFile: path };
	const parent = manager.getSessionId();
	const root = manager.appendMessage({ role: "user", content: "Original", timestamp: 1 });
	return { event, manager, parent, path, root };
}

describe("identification of the parent of a Pi clone", () => {
	afterEach(async () => {
		await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
	});

	it("reads only the previous session file to identify a live clone", async () => {
		const { event, manager, parent, path, root } = await fixture();
		manager.createBranchedSession(root);
		const reader = vi.fn<typeof read>(read);

		await expect(cloneParent(event, manager, reader)).resolves.toBe(parent);
		expect(reader.mock.calls).toStrictEqual([[path]]);
	});

	it("recognises the saved tip after Pi moves labels and rewrites a compaction boundary", async () => {
		const { event, manager, parent, root } = await fixture();
		manager.appendCustomEntry("sibling");
		manager.branch(root);
		const label = manager.appendLabelChange(root, "Original");
		manager.appendCustomEntry("published", { version: 1 });
		manager.appendCompaction("Summary", label, 10);
		const tip = manager.appendLabelChange(root, "Current");
		manager.createBranchedSession(tip);

		await expect(cloneParent(event, manager, read)).resolves.toBe(parent);
	});

	it("allows unrelated extension metadata after Pi copies the complete branch", async () => {
		const { event, manager, parent, root } = await fixture();
		manager.createBranchedSession(root);
		manager.appendCustomEntry("another-extension", { active: true });
		await expect(cloneParent(event, manager, read)).resolves.toBe(parent);
	});

	it.each([BINDING_MUTATION_REFERENCE_TYPE, PUBLICATION_REFERENCE_TYPE])("rejects an additional %s", async (type) => {
		const { event, manager, root } = await fixture();
		manager.createBranchedSession(root);
		manager.appendCustomEntry(type, {});
		await expect(cloneParent(event, manager, read)).resolves.toBeUndefined();
	});

	it("rejects a fork before a later user message", async () => {
		const { event, manager, root } = await fixture();
		manager.appendMessage({ role: "user", content: "Later", timestamp: 2 });
		manager.createBranchedSession(root);

		await expect(cloneParent(event, manager, read)).resolves.toBeUndefined();
	});

	it.each(["resume", "reload", "startup", "new"] as const)("does not read a parent on %s", async (reason) => {
		const { event, manager, root } = await fixture();
		manager.createBranchedSession(root);
		const reader = vi.fn<typeof read>(read);

		await expect(cloneParent({ ...event, reason }, manager, reader)).resolves.toBeUndefined();
		expect(reader).not.toHaveBeenCalled();
	});

	it("does not follow a parent path outside the fork event", async () => {
		const { event, manager, root } = await fixture();
		manager.createBranchedSession(root);
		const reader = vi.fn<typeof read>(read);

		const previousSessionFile = join(manager.getCwd(), "different");
		await expect(cloneParent({ ...event, previousSessionFile }, manager, reader)).resolves.toBeUndefined();
		expect(reader).not.toHaveBeenCalled();
	});

	it("declines when the saved parent is unreadable", async () => {
		const { event, manager, path, root } = await fixture();
		manager.createBranchedSession(root);
		await rm(path);

		await expect(cloneParent(event, manager, read)).resolves.toBeUndefined();
	});

	it.each(["truncated", "changed", "workspace", "identity"] as const)(
		"declines when the saved parent fails the %s check",
		async (problem) => {
			const { event, manager, parent, path, root } = await fixture();
			manager.createBranchedSession(root);
			const saved = await read(path);
			const evidence = {
				truncated: `${saved}{`,
				changed: saved.replace("Original", "Edited"),
				workspace: saved.replace(manager.getCwd(), "/other"),
				identity: saved.replace(parent, manager.getSessionId()),
			};
			const reader = () => Promise.resolve(evidence[problem]);

			await expect(cloneParent(event, manager, reader)).resolves.toBeUndefined();
		},
	);

	it("rejects a child with later entries even if the active leaf moves back", async () => {
		const { event, manager, root } = await fixture();
		manager.createBranchedSession(root);
		manager.appendCustomEntry("later");
		manager.branch(root);

		await expect(cloneParent(event, manager, read)).resolves.toBeUndefined();
	});
});
