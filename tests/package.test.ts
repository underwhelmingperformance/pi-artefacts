import { readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import nativeManifest from "fs-native-extensions/package.json" with { type: "json" };
import { describe, expect, it } from "vitest";

import manifest from "../package.json" with { type: "json" };

describe("the package contract", () => {
	it("declares the adapter host as a wildcard peer with exact released development types", () => {
		expect({
			peers: manifest.peerDependencies,
			developmentHost: manifest.devDependencies["@earendil-works/pi-coding-agent"],
		}).toStrictEqual({
			peers: { "@earendil-works/pi-coding-agent": "*" },
			developmentHost: "1.5.0",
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
			desktopPrebuilds: platforms.filter((platform) => /^(?:darwin|linux)-(?:arm64|x64)$/u.test(platform)).toSorted(),
		}).toStrictEqual({
			version: "1.5.3",
			license: "Apache-2.0",
			hasInstall: false,
			desktopPrebuilds: ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"],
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
			pi: { extensions: ["./src/extension.ts"], skills: [], prompts: [], themes: [] },
			files: ["src", "dist/offline-libraries", "dist/node", "LICENSE", "README.md"],
			dependencies: {
				"fs-native-extensions": "1.5.3",
				koffi: "3.3.7",
				"p-map": "7.1.1",
				parse5: "8.1.0",
			},
		});
	});
});
