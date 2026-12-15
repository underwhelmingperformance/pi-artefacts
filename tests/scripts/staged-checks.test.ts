import { describe, expect, it } from "vitest";

import { selectChecks } from "../../scripts/staged-checks.ts";

const sqliteTests = ["tests/storage/sqlite-publications.test.ts", "tests/storage/sqlite-references.test.ts"];
const commandSpec = "tests/browser/private-review-command.spec.ts";
const sessionSpecs = ["tests/browser/private-review-lifecycle.spec.ts", commandSpec];
const reviewSpecs = ["tests/browser/private-review-form.spec.ts", ...sessionSpecs];
const configurationSpecs = [
	"tests/browser/gallery.spec.ts",
	"tests/browser/app-data-grant.spec.ts",
	"tests/browser/standalone-removal.spec.ts",
];
const renditionChecks = {
	tests: [
		"tests/export/inline-style.test.ts",
		"tests/export/rendition-targets.test.ts",
		"tests/export/static-html.test.ts",
		"tests/server/inert-preview.test.ts",
		"tests/server/locked-inert-preview.test.ts",
		"tests/server/node-inert-preview.test.ts",
		"tests/server/published-inert-preview.test.ts",
		"tests/server/viewer-comments.test.ts",
		"tests/service/static-previews.test.ts",
		"tests/pi/authoring-runtime-open.test.ts",
		"tests/pi/native-authoring.test.ts",
	],
	browser: [
		"tests/browser/inert-preview.spec.ts",
		"tests/browser/inert-rendition.spec.ts",
		"tests/browser/locked-inert-preview.spec.ts",
		"tests/browser/previous-source.spec.ts",
		...reviewSpecs,
	],
	packed: false,
};
const authoringTests = [
	"tests/pi/authoring-runtime.test.ts",
	"tests/pi/authoring-runtime-recovery-pages.test.ts",
	"tests/pi/artefact-tool.test.ts",
	"tests/pi/native-authoring.test.ts",
	"tests/pi/native-catalogue.test.ts",
	"tests/pi/capture-cleanup-command.test.ts",
	"tests/pi/artefact-data-tool.test.ts",
	"tests/pi/artefact-catalogue-command.test.ts",
	"tests/service/binding-operation-reads.test.ts",
	"tests/service/binding-operation-read-rebuild.test.ts",
];
const serviceTests = [...authoringTests, "tests/storage/capture-cleanup.test.ts"];
const inventory = [
	...serviceTests,
	"tests/storage/retained-references.test.ts",
	...sqliteTests,
	"tests/domain/binding-create.test.ts",
	"tests/storage/publication-namespace.test.ts",
	"tests/storage/active-use-process.test.ts",
	"tests/storage/active-uses.test.ts",
	"tests/storage/kernel-lock.test.ts",
	"tests/storage/kernel-lock-failure-traversal.test.ts",
	"tests/storage/runtime-lease.test.ts",
	"tests/storage/store-root.test.ts",
];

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
				browser: [...reviewSpecs, "tests/browser/inert-preview.spec.ts"],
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
		...[
			"publication-worker",
			"publication-thread",
			"publication-connection",
			"sqlite-publications",
			"sqlite-references",
		].map((module) => ({
			change: module,
			diff: `M\0src/storage/${module}.ts\0`,
			expected: { tests: sqliteTests, browser: [], packed: false },
		})),
		{
			change: "attachment storage and a test",
			diff: "A\0src/domain/stored-operation.ts\0M\0src/storage/publication-connection.ts\0M\0src/storage/publication-namespace.ts\0M\0tests/storage/sqlite-publications.test.ts\0",
			expected: { tests: [...sqliteTests, "tests/storage/publication-namespace.test.ts"], browser: [], packed: false },
		},
		{
			change: "binding creation and the worker",
			diff: "M\0src/domain/binding-create.ts\0M\0src/storage/publication-worker.ts\0",
			expected: { tests: ["tests/domain/binding-create.test.ts", ...sqliteTests], browser: [], packed: false },
		},
		{
			change: "worker and browser behaviour together",
			diff: "M\0src/storage/publication-worker.ts\0M\0tests/browser/gallery.spec.ts\0",
			expected: { tests: sqliteTests, browser: ["tests/browser/gallery.spec.ts"], packed: false },
		},
		{
			change: "the staged selector and runner",
			diff: "M\0scripts/staged-checks.ts\0M\0scripts/check-staged.ts\0",
			expected: {
				tests: ["tests/scripts/staged-checks.test.ts", "tests/scripts/staged-files.test.ts"],
				browser: [],
				packed: false,
			},
		},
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
					"tests/browser/gallery.spec.ts",
					"tests/browser/app-data-grant.spec.ts",
					"tests/browser/removal-approval.spec.ts",
					"tests/browser/standalone-removal.spec.ts",
				],
				packed: true,
			},
		},
		{
			change: "the Pi gallery command",
			diff: "M\0src/pi/artefact-gallery-command.ts\0",
			expected: {
				tests: ["src/pi/artefact-gallery-command.ts", "tests/pi/native-authoring.test.ts"],
				browser: ["tests/browser/gallery.spec.ts"],
				packed: false,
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
		{
			change: "the private review form terminal",
			diff: "M\0tests/browser/private-review-form-terminal.ts\0",
			expected: {
				tests: [],
				browser: ["tests/browser/private-review-form.spec.ts", "tests/browser/private-review-lifecycle.spec.ts"],
				packed: false,
			},
		},
		{
			change: "the private review command terminal",
			diff: "M\0tests/browser/private-review-command-terminal.ts\0",
			expected: { tests: [], browser: [commandSpec], packed: false },
		},
		...[
			{ module: "exact-review-session", browser: sessionSpecs },
			{ module: "private-review-commands", browser: sessionSpecs },
			{ module: "native-review-draft-command", browser: sessionSpecs },
			{ module: "native-viewer-review", browser: reviewSpecs },
			{ module: "artefact-configuration-command", browser: configurationSpecs },
			{ module: "native-authoring", browser: [...configurationSpecs, commandSpec] },
			{ module: "unknown-review-bridge", browser: "all" },
		].map(({ module, browser }) => ({
			change: module,
			diff: `M\0src/pi/${module}.ts\0`,
			expected: { tests: [`src/pi/${module}.ts`, "tests/pi/native-authoring.test.ts"], browser, packed: false },
		})),
		{
			change: "the private review session reader",
			diff: "M\0src/pi/review-saved-points.ts\0",
			expected: {
				tests: [
					"src/pi/review-saved-points.ts",
					"tests/pi/native-authoring.test.ts",
					"tests/pi/linux-saved-point-io.test.ts",
				],
				browser: sessionSpecs,
				packed: true,
			},
		},
		{
			change: "the extension entry point and a selected browser spec",
			diff: "M\0src/extension.ts\0M\0tests/browser/standalone-removal.spec.ts\0",
			expected: {
				tests: ["src/extension.ts", "tests/package.test.ts", "tests/pi/native-authoring.test.ts"],
				browser: ["tests/browser/standalone-removal.spec.ts", commandSpec],
				packed: true,
			},
		},
		{
			change: "the viewer lifetime",
			diff: "M\0src/service/static-previews.ts\0",
			expected: {
				tests: ["src/service/static-previews.ts"],
				browser: ["tests/browser/gallery.spec.ts", ...sessionSpecs],
				packed: false,
			},
		},
		{
			change: "the review session and its viewer",
			diff: "M\0src/pi/exact-review-session.ts\0M\0tests/browser/private-review-form.spec.ts\0",
			expected: {
				tests: ["src/pi/exact-review-session.ts", "tests/pi/native-authoring.test.ts"],
				browser: [...sessionSpecs, "tests/browser/private-review-form.spec.ts"],
				packed: false,
			},
		},
		...["terminal", "fixture"].map((helper) => ({
			change: `the shared private review ${helper}`,
			diff: `M\0tests/browser/private-review-${helper}.ts\0`,
			expected: { tests: [], browser: reviewSpecs, packed: false },
		})),
		...["inline-style", "png", "rendition-targets", "static-html", "static-html-types"].map((module) => ({
			change: `the ${module} rendition module`,
			diff: `M\0src/export/${module}.ts\0`,
			expected: renditionChecks,
		})),
		{
			change: "a chart in the rendition and private review",
			diff: [
				"M\0src/export/static-html.ts\0",
				"M\0tests/browser/private-review-form.spec.ts\0",
				"M\0tests/browser/private-review-terminal.ts\0",
				"M\0tests/export/rendition-targets.test.ts\0",
				"M\0tests/export/static-html.test.ts\0",
			].join(""),
			expected: renditionChecks,
		},
		{
			change: "an unknown export",
			diff: "A\0src/export/new-format.ts\0",
			expected: { tests: "all", browser: "all", packed: true },
		},
		{
			change: "a browser spec",
			diff: "M\0tests/browser/gallery.spec.ts\0",
			expected: { tests: [], browser: ["tests/browser/gallery.spec.ts"], packed: false },
		},
		{
			change: "a test helper that Vitest can trace",
			diff: "M\0tests/storage/publication-evidence.ts\0",
			expected: { tests: ["tests/storage/publication-evidence.ts"], browser: [], packed: false },
		},
		{
			change: "a forked storage owner",
			diff: "M\0tests/storage/active-use-owner.ts\0",
			expected: {
				tests: ["tests/storage/active-use-process.test.ts", "tests/storage/active-uses.test.ts"],
				browser: [],
				packed: false,
			},
		},
		{
			change: "the shared authoring service",
			diff: "M\0src/service/authoring-service.ts\0",
			expected: { tests: serviceTests, browser: [], packed: false },
		},
		{
			change: "the Pi runtime",
			diff: "M\0src/pi/authoring-runtime.ts\0",
			expected: {
				tests: authoringTests,
				browser: [],
				packed: false,
			},
		},
		...["active-use-records", "reference-snapshot", "reference-protection"].map((module) => ({
			change: `shared version protection in ${module}`,
			diff: `M\0src/storage/${module}.ts\0`,
			expected: {
				tests: [
					"tests/storage/active-use-process.test.ts",
					"tests/storage/active-uses.test.ts",
					"tests/storage/retained-references.test.ts",
				],
				browser: [],
				packed: false,
			},
		})),
		{
			change: "a module without tests in its own directory",
			diff: "M\0src/storage/draft-owner-corroboration.ts\0",
			expected: { tests: ["src/storage/draft-owner-corroboration.ts"], browser: [], packed: false },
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
		expect(selectChecks(diff, inventory)).toStrictEqual(expected);
	});

	it("adds direct coverage to the tests for both callers of a shared reference module", () => {
		const direct = "tests/storage/reference-snapshot.test.ts";
		expect(selectChecks("M\0src/storage/reference-snapshot.ts\0", [...inventory, direct])).toStrictEqual({
			tests: [
				"tests/storage/active-use-process.test.ts",
				"tests/storage/active-uses.test.ts",
				"tests/storage/retained-references.test.ts",
				direct,
			],
			browser: [],
			packed: false,
		});
	});

	it("runs all suites if the tests for a shared module are missing", () => {
		expect(selectChecks("M\0src/storage/reference-snapshot.ts\0", ["tests/storage/active-uses.test.ts"])).toStrictEqual(
			{ tests: "all", browser: "all", packed: true },
		);
	});

	it.each(["copy-attachment", "binding-create", "reference-attachment", "publication"])(
		"checks the %s tests when the storage module has a plural filename",
		(module) => {
			const tests = [`tests/storage/${module}s.test.ts`, `tests/storage/${module}-recovery.test.ts`];
			const change = `M\0src/storage/${module}s.ts\0`;
			expect(selectChecks(change, [...tests, "tests/storage/other.test.ts"])).toStrictEqual({
				tests,
				browser: [],
				packed: false,
			});
		},
	);

	it("broadens the checks when the SQLite suite is missing", () => {
		expect(selectChecks("M\0src/storage/publication-worker.ts\0", [])).toStrictEqual({
			tests: "all",
			browser: "all",
			packed: true,
		});
	});
});
