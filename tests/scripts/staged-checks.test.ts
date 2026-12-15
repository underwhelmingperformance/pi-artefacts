import { describe, expect, it } from "vitest";

import { selectChecks } from "../../scripts/staged-checks.ts";

describe("staged checks", () => {
	it.each([
		{
			change: "prose",
			diff: "M\0README.md\0A\0docs/architecture.md\0",
			expected: { tests: [], browser: [], packed: false },
		},
		{
			change: "shared domain modules and a test",
			diff: "M\0src/domain/publication.ts\0A\0tests/domain/publication.test.ts\0",
			expected: {
				tests: ["src/domain/publication.ts", "tests/domain/publication.test.ts"],
				browser: [],
				packed: false,
			},
		},
		{
			change: "a compiled browser module",
			diff: "M\0src/browser/viewer-pairing.ts\0",
			expected: {
				tests: ["src/browser/viewer-pairing.ts", "tests/server/inert-preview.test.ts"],
				browser: ["private-review-form.spec.ts", "private-review-command.spec.ts", "inert-preview.spec.ts"],
				packed: true,
			},
		},
		{
			change: "a compiled browser module shared by several views",
			diff: "M\0src/browser/source-view.ts\0",
			expected: {
				tests: ["src/browser/source-view.ts", "tests/server/inert-preview.test.ts"],
				browser: "all",
				packed: true,
			},
		},
		...["publication-worker", "publication-thread", "publication-connection", "sqlite-publications"].map((module) => ({
			change: module,
			diff: `M\0src/storage/${module}.ts\0`,
			expected: {
				tests: [
					`src/storage/${module}.ts`,
					"tests/storage/sqlite-publications.test.ts",
					"tests/storage/kernel-lock.test.ts",
					"tests/storage/filesystem-native.test.ts",
					"tests/harness/native-abi.test.ts",
				],
				browser: [],
				packed: true,
			},
		})),
		...["kernel-lock-native.ts", "fs-native-extensions.d.ts", "filesystem.ts"].map((file) => ({
			change: file,
			diff: `M\0src/storage/${file}\0`,
			expected: {
				tests: [
					`src/storage/${file}`,
					"tests/storage/kernel-lock.test.ts",
					"tests/storage/filesystem-native.test.ts",
					"tests/harness/native-abi.test.ts",
				],
				browser: [],
				packed: true,
			},
		})),
		...["darwin-owned-chromium", "chromium-group-observation"].map((module) => ({
			change: module,
			diff: `M\0src/server/${module}.ts\0`,
			expected: { tests: [`src/server/${module}.ts`], browser: "all", packed: true },
		})),
		{
			change: "a stylesheet",
			diff: "M\0src/server/gallery-view.css\0",
			expected: {
				tests: ["tests/server/gallery.test.ts", "src/server/local-approval-view.ts"],
				browser: [
					"gallery.spec.ts",
					"app-data-grant.spec.ts",
					"removal-approval.spec.ts",
					"standalone-removal.spec.ts",
				],
				packed: true,
			},
		},
		{
			change: "the native session reader",
			diff: "M\0src/pi/saved-point-io.ts\0",
			expected: {
				tests: [
					"src/pi/saved-point-io.ts",
					"tests/pi/native-authoring.test.ts",
					"tests/pi/linux-saved-point-io.test.ts",
				],
				browser: [],
				packed: true,
			},
		},
		{
			change: "a Vitest case beside the browser specs",
			diff: "A\0tests/browser/gallery.test.ts\0",
			expected: { tests: ["tests/browser/gallery.test.ts"], browser: [], packed: false },
		},
		...["private-review-form", "private-review-command"].map((suite) => ({
			change: `${suite} terminal`,
			diff: `M\0tests/browser/${suite}-terminal.ts\0`,
			expected: { tests: [], browser: [`tests/browser/${suite}.spec.ts`], packed: false },
		})),
		{
			change: "a browser spec",
			diff: "M\0tests/browser/gallery.spec.ts\0",
			expected: { tests: [], browser: ["tests/browser/gallery.spec.ts"], packed: false },
		},
		{
			change: "a packed resource",
			diff: "M\0resources/skills/artefacts-authoring/SKILL.md\0",
			expected: { tests: ["tests/package.test.ts"], browser: [], packed: true },
		},
		{
			change: "the desktop opener subprocess",
			diff: "M\0src/pi/desktop-url-exec.ts\0",
			expected: {
				tests: ["src/pi/desktop-url-exec.ts", "tests/pi/native-authoring.test.ts"],
				browser: [],
				packed: true,
			},
		},
		{
			change: "a package driver",
			diff: "M\0tests/package/authoring-smoke.ts\0",
			expected: { tests: [], browser: [], packed: true },
		},
		{
			change: "a removed package changelog",
			diff: "D\0CHANGELOG.md\0",
			expected: { tests: "all", browser: "all", packed: true },
		},
		{
			change: "a deletion",
			diff: "D\0src/domain/publication.ts\0",
			expected: { tests: "all", browser: "all", packed: true },
		},
		{
			change: "a rename across boundaries",
			diff: "D\0src/server/gallery-view.css\0A\0src/browser/gallery.css\0",
			expected: { tests: "all", browser: "all", packed: true },
		},
		{
			change: "new build inputs",
			diff: "A\0scripts/new build.ts\0",
			expected: { tests: "all", browser: "all", packed: true },
		},
		{
			change: "a lockfile",
			diff: "M\0pnpm-lock.yaml\0",
			expected: { tests: "all", browser: "all", packed: true },
		},
	])("selects the required suites for $change", ({ diff, expected }) => {
		expect(selectChecks(diff)).toStrictEqual(expected);
	});
});
