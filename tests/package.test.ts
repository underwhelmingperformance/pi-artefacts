import { readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DefaultPackageManager, loadSkills, SettingsManager } from "@earendil-works/pi-coding-agent";
import nativeManifest from "fs-native-extensions/package.json" with { type: "json" };
import { describe, expect, it } from "vitest";

import manifest from "../package.json" with { type: "json" };

describe("the package contract", () => {
	it("resolves the package changelog for the enabled extension through the released Pi package resolver", async () => {
		const directory = fileURLToPath(new URL("../", import.meta.url));
		const manager = new DefaultPackageManager({
			cwd: directory,
			agentDir: directory,
			settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
		});
		const { extensions, installFailures } = await manager.resolveExtensionSources([directory], { temporary: true });
		expect({
			installFailures,
			extensions: extensions.map(({ path, enabled, metadata: { origin, changelogPath } }) => ({
				path,
				enabled,
				origin,
				changelogPath,
			})),
		}).toStrictEqual({
			installFailures: [],
			extensions: [
				{
					path: join(directory, "src/extension.ts"),
					enabled: true,
					origin: "package",
					changelogPath: join(directory, "CHANGELOG.md"),
				},
			],
		});
	});

	it("loads the explicitly declared authoring skill through the released Pi package resolver", async () => {
		const directory = fileURLToPath(new URL("../", import.meta.url));
		const manager = new DefaultPackageManager({
			cwd: directory,
			agentDir: directory,
			settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
		});
		const resources = await manager.resolveExtensionSources([directory], { temporary: true });
		const loaded = loadSkills({
			cwd: directory,
			agentDir: directory,
			skillPaths: resources.skills.filter((resource) => resource.enabled).map((resource) => resource.path),
			includeDefaults: false,
		});
		expect({
			paths: resources.skills.map(({ path, enabled }) => ({ path, enabled })),
			diagnostics: loaded.diagnostics,
			skills: loaded.skills.map(({ name, filePath, baseDir, disableModelInvocation }) => ({
				name,
				filePath,
				baseDir,
				disableModelInvocation,
			})),
		}).toStrictEqual({
			paths: [{ path: join(directory, "resources/skills/artefacts-authoring/SKILL.md"), enabled: true }],
			diagnostics: [],
			skills: [
				{
					name: "artefacts-authoring",
					filePath: join(directory, "resources/skills/artefacts-authoring/SKILL.md"),
					baseDir: join(directory, "resources/skills/artefacts-authoring"),
					disableModelInvocation: false,
				},
			],
		});
	});

	it("declares Pi's host packages as wildcard peers with exact released development versions", () => {
		expect({
			peers: manifest.peerDependencies,
			developmentAgent: manifest.devDependencies["@earendil-works/pi-coding-agent"],
			developmentTui: manifest.devDependencies["@earendil-works/pi-tui"],
		}).toStrictEqual({
			peers: { "@earendil-works/pi-coding-agent": "*", "@earendil-works/pi-tui": "*" },
			developmentAgent: "1.10.0",
			developmentTui: "1.10.0",
		});
	});

	it("pins a prebuilt native runtime dependency without an install script", async () => {
		const require = createRequire(import.meta.url);
		const directory = dirname(require.resolve("fs-native-extensions/package.json"));
		const platforms = await readdir(join(directory, "prebuilds"));
		expect({
			version: nativeManifest.version,
			license: nativeManifest.license,
			hasInstall: Object.hasOwn(nativeManifest.scripts, "install"),
			desktopPrebuilds: platforms
				.filter((platform) => /^(?:darwin-arm64|linux-(?:arm64|x64))$/u.test(platform))
				.toSorted(),
		}).toStrictEqual({
			version: "1.5.3",
			license: "Apache-2.0",
			hasInstall: false,
			desktopPrebuilds: ["darwin-arm64", "linux-arm64", "linux-x64"],
		});
	});

	it("declares an unpublished ESM package with explicit resource discovery", () => {
		expect({
			name: manifest.name,
			type: manifest.type,
			engines: manifest.engines,
			private: manifest.private,
			license: manifest.license,
			keywords: manifest.keywords,
			pi: manifest.pi,
			files: manifest.files,
			dependencies: manifest.dependencies,
		}).toStrictEqual({
			name: "pi-artefacts",
			type: "module",
			engines: { node: "^24.15.0 || >=26.0.0" },
			private: true,
			license: "MIT",
			keywords: ["pi-package"],
			pi: {
				extensions: ["./src/extension.ts"],
				skills: ["./resources/skills/artefacts-authoring"],
				prompts: [],
				themes: [],
			},
			files: [
				"src",
				"resources/skills/artefacts-authoring",
				"dist/offline-libraries",
				"dist/node",
				"docs/*.md",
				"docs/demos/*.mp4",
				"docs/demos/*.webp",
				"LICENSE",
				"README.md",
				"CHANGELOG.md",
			],
			dependencies: {
				effect: "4.2.1",
				"es-module-lexer": "2.3.2",
				"fs-native-extensions": "1.5.3",
				koffi: "3.3.7",
				"p-map": "7.1.1",
				parse5: "8.1.0",
				"playwright-core": "1.65.0",
			},
		});
	});
});
