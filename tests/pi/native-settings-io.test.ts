import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ArtefactSettings, MAX_SETTINGS_BYTES } from "../../src/config/artefact-settings.ts";
import { nativeArtefactSettingsIo } from "../../src/config/native-settings-io.ts";

const directories: string[] = [];

async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-settings-"));
	directories.push(directory);
	const agentDir = join(directory, "agent");
	const settings = new ArtefactSettings({ agentDir, io: nativeArtefactSettingsIo });
	return { directory, agentDir, settings, ctx: { cwd: directory, isProjectTrusted: () => false } };
}

describe("native artefact settings I/O", () => {
	afterEach(async () => {
		await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
	});

	it("writes and reads the separate agent-level JSON without creating the selected store", async () => {
		const value = await fixture();
		const storageRoot = join(value.directory, "unopened");
		await value.settings.saveStorageRoot(storageRoot);
		await expect(value.settings.resolve(value.ctx)).resolves.toStrictEqual({ storageRoot, source: "agent" });
		const text = await readFile(value.settings.agentFile, "utf8");
		expect(JSON.parse(text)).toStrictEqual({ schemaVersion: 1, storageRoot });
		await expect(readFile(storageRoot)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each([
		{ name: "invalid UTF-8", bytes: new Uint8Array([0xff]) },
		{ name: "oversized JSON", bytes: new TextEncoder().encode(`{"schemaVersion":1}${" ".repeat(MAX_SETTINGS_BYTES)}`) },
	])("fails closed for $name", async ({ bytes }) => {
		const value = await fixture();
		await mkdir(value.agentDir);
		await writeFile(value.settings.agentFile, bytes);
		await expect(value.settings.resolve(value.ctx)).rejects.toMatchObject({
			name: "ArtefactConfigurationError",
			kind: "invalid",
			path: value.settings.agentFile,
		});
	});

	it("bounds actual native reads even when the file is larger than the configured limit", async () => {
		const value = await fixture();
		await mkdir(value.agentDir);
		await writeFile(value.settings.agentFile, "x".repeat(MAX_SETTINGS_BYTES * 2));
		const bytes = await nativeArtefactSettingsIo.read(value.settings.agentFile, MAX_SETTINGS_BYTES);
		expect(bytes?.byteLength).toStrictEqual(MAX_SETTINGS_BYTES + 1);
	});

	it("does not treat a directory or a symlink as absent configuration", async () => {
		const value = await fixture();
		await mkdir(value.settings.agentFile, { recursive: true });
		await expect(value.settings.resolve(value.ctx)).rejects.toMatchObject({
			name: "ArtefactConfigurationError",
			kind: "io",
		});
		await rm(value.settings.agentFile, { recursive: true });
		const target = join(value.directory, "target.json");
		await writeFile(target, '{"schemaVersion":1}');
		await symlink(target, value.settings.agentFile);
		await expect(value.settings.resolve(value.ctx)).rejects.toMatchObject({
			name: "ArtefactConfigurationError",
			kind: "io",
		});
	});
});
