import { describe, expect, it } from "vitest";

import manifest from "../package.json" with { type: "json" };

describe("the package contract", () => {
	it("declares an unpublished ESM package with explicit resource discovery", () => {
		expect({
			name: manifest.name,
			type: manifest.type,
			engines: manifest.engines,
			private: manifest.private,
			license: manifest.license,
			keywords: manifest.keywords,
			pi: manifest.pi,
			runtimeDependenciesDeclared: Object.hasOwn(manifest, "dependencies"),
		}).toStrictEqual({
			name: "pi-artefacts",
			type: "module",
			engines: { node: "^24.15.0 || >=26.0.0" },
			private: true,
			license: "MIT",
			keywords: ["pi-package"],
			pi: { extensions: [], skills: [], prompts: [], themes: [] },
			runtimeDependenciesDeclared: false,
		});
	});
});
