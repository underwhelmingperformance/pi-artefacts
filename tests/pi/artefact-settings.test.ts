import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
	ArtefactConfigurationError,
	ArtefactSettings,
	MAX_SETTINGS_BYTES,
	MAX_STORAGE_ROOT_BYTES,
} from "../../src/config/artefact-settings.ts";
import type { ArtefactSettingsIo } from "../../src/config/artefact-settings.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";

const agentDir = resolve("/agent");
const cwd = resolve("/work");
const agentFile = resolve(agentDir, "artefacts.json");
const projectFile = resolve(cwd, ".pi/artefacts.json");
const configured = (storageRoot: string) => JSON.stringify({ schemaVersion: 1, storageRoot });

function fixture(files: Readonly<Record<string, string>> = {}, storageRoot?: string) {
	const contents = new Map(Object.entries(files));
	const reads: string[] = [];
	const writes: { path: string; text: string }[] = [];
	const io: ArtefactSettingsIo = {
		read: (path) => {
			reads.push(path);
			const text = contents.get(path);
			return Promise.resolve(text === undefined ? undefined : new TextEncoder().encode(text));
		},
		write: (path, text) => {
			writes.push({ path, text });
			contents.set(path, text);
			return Promise.resolve();
		},
	};
	const settings = new ArtefactSettings({ agentDir, io, ...(storageRoot === undefined ? {} : { storageRoot }) });
	return { settings, reads, writes, io };
}

const trusted = { cwd, isProjectTrusted: () => true };
const untrusted = { cwd, isProjectTrusted: () => false };

describe("artefact settings", () => {
	it.each([
		{
			override: resolve("/embedded"),
			files: { [projectFile]: configured(resolve("/project")), [agentFile]: configured(resolve("/custom")) },
			root: resolve("/embedded"),
			source: "embedded",
			reads: [],
		},
		{
			override: undefined,
			files: { [projectFile]: configured(resolve("/project")), [agentFile]: configured(resolve("/custom")) },
			root: resolve("/project"),
			source: "project",
			reads: [projectFile],
		},
		{
			override: undefined,
			files: { [projectFile]: '{"schemaVersion":1}', [agentFile]: configured(resolve("/custom")) },
			root: resolve("/custom"),
			source: "agent",
			reads: [projectFile, agentFile],
		},
		{
			override: undefined,
			files: {},
			root: resolve(agentDir, "artefacts"),
			source: "default",
			reads: [projectFile, agentFile],
		},
	])(
		"resolves $source precedence without reading lower-priority data",
		async ({ override, files, root, source, reads }) => {
			const value = fixture(files, override);
			await expect(value.settings.resolve(trusted)).resolves.toStrictEqual({ storageRoot: root, source });
			expect(value.reads).toStrictEqual(reads);
		},
	);

	it("checks trust before any project read and never reads untrusted configuration", async () => {
		const value = fixture({ [projectFile]: "invalid", [agentFile]: configured(resolve("/custom")) });
		const order: string[] = [];
		const settings = new ArtefactSettings({
			agentDir,
			io: {
				...value.io,
				read: (path, maximum) => {
					order.push(path);
					return value.io.read(path, maximum);
				},
			},
		});
		await expect(
			settings.resolve({
				cwd,
				isProjectTrusted: () => {
					order.push("trust");
					return false;
				},
			}),
		).resolves.toStrictEqual({ storageRoot: resolve("/custom"), source: "agent" });
		expect(order).toStrictEqual(["trust", agentFile]);
	});

	it.each([
		"{",
		'{"schemaVersion":2}',
		'{"schemaVersion":1,"storageRoot":null}',
		'{"schemaVersion":1,"storageRoot":"relative"}',
		'{"schemaVersion":1,"extra":true}',
		String.raw`{"schemaVersion":1,"storageRoot":"/bad\u0000path"}`,
		"x".repeat(16_385),
	])("fails closed for selected invalid JSON %j", async (text) => {
		const value = fixture({ [projectFile]: text, [agentFile]: configured(resolve("/custom")) });
		await expect(value.settings.resolve(trusted)).rejects.toMatchObject({
			name: "ArtefactConfigurationError",
			kind: "invalid",
			path: projectFile,
		});
		expect(value.reads).toStrictEqual([projectFile]);
	});

	it("does not inspect invalid lower-priority data with an explicit override", async () => {
		const value = fixture({ [projectFile]: "invalid", [agentFile]: "invalid" }, resolve("/embedded"));
		await expect(value.settings.resolve(trusted)).resolves.toStrictEqual({
			storageRoot: resolve("/embedded"),
			source: "embedded",
		});
		expect(value.reads).toStrictEqual([]);
	});

	it("preserves an absent optional setting and saves only the agent-level file", async () => {
		const value = fixture({ [agentFile]: '{"schemaVersion":1}' });
		await expect(value.settings.agent()).resolves.toStrictEqual({ schemaVersion: 1 });
		await expect(value.settings.saveStorageRoot(resolve("/new"))).resolves.toStrictEqual({
			schemaVersion: 1,
			storageRoot: resolve("/new"),
		});
		expect(value.writes).toStrictEqual([
			{
				path: agentFile,
				text: `${JSON.stringify({ schemaVersion: 1, storageRoot: resolve("/new") }, undefined, 2)}\n`,
			},
		]);
		await expect(value.settings.resolve(untrusted)).resolves.toStrictEqual({
			storageRoot: resolve("/new"),
			source: "agent",
		});
	});

	it.each(["relative", "", "/bad\0path", `/${"a".repeat(4096)}`])(
		"rejects invalid saved roots without writing %j",
		async (root) => {
			const value = fixture();
			await expect(value.settings.saveStorageRoot(root)).rejects.toBeInstanceOf(ArtefactConfigurationError);
			expect(value.writes).toStrictEqual([]);
		},
	);

	it("rejects oversized encoded settings without replacing the selected agent configuration", async () => {
		const storageRoot = resolve("/retained");
		const value = fixture({ [agentFile]: configured(storageRoot) });
		const escapedRoot = `/${"\u0001".repeat(3000)}`;
		const invalidCause: unknown = expect.any(InputValidationError);
		expect(Buffer.byteLength(escapedRoot, "utf8")).toBeLessThanOrEqual(MAX_STORAGE_ROOT_BYTES);
		expect(Buffer.byteLength(configured(escapedRoot), "utf8")).toBeGreaterThan(MAX_SETTINGS_BYTES);
		await expect(value.settings.saveStorageRoot(escapedRoot)).rejects.toMatchObject({
			name: "ArtefactConfigurationError",
			kind: "invalid",
			path: agentFile,
			cause: invalidCause,
		});
		expect(value.writes).toStrictEqual([]);
		await expect(value.settings.resolve(untrusted)).resolves.toStrictEqual({ storageRoot, source: "agent" });
	});

	it("retains typed save failures and does not select an unwritten setting", async () => {
		const failure = new TypeError("write failed");
		const value = fixture();
		const settings = new ArtefactSettings({ agentDir, io: { ...value.io, write: () => Promise.reject(failure) } });
		await expect(settings.saveStorageRoot(resolve("/new"))).rejects.toMatchObject({
			name: "ArtefactConfigurationError",
			kind: "io",
			path: agentFile,
			cause: failure,
		});
		await expect(settings.resolve(untrusted)).resolves.toStrictEqual({
			storageRoot: resolve(agentDir, "artefacts"),
			source: "default",
		});
	});

	it.each(["relative", "", "/bad\0path"])(
		"rejects invalid embedded overrides %j before reading settings",
		(storageRoot) => {
			expect(() => fixture({}, storageRoot)).toThrow(ArtefactConfigurationError);
		},
	);

	it("retains typed I/O causes without treating failures as missing", async () => {
		const failure = new TypeError("read failed");
		const settings = new ArtefactSettings({
			agentDir,
			io: { read: () => Promise.reject(failure), write: () => Promise.resolve() },
		});
		await expect(settings.resolve(untrusted)).rejects.toMatchObject({
			name: "ArtefactConfigurationError",
			kind: "io",
			path: agentFile,
			cause: failure,
		});
	});
});
