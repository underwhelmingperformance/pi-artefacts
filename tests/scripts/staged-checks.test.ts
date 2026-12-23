import { describe, expect, it } from "vitest";

import { browserRuns, selectChecks } from "../../scripts/staged-checks.ts";

const sqliteTests = ["tests/storage/sqlite-publications.test.ts", "tests/storage/sqlite-references.test.ts"];
const commandSpec = "tests/browser/private-review-command.spec.ts";
const sessionSpecs = ["tests/browser/private-review-lifecycle.spec.ts", commandSpec];
const formSpec = "tests/browser/private-review-form.spec.ts";
const earlierSpec = "tests/browser/private-review-earlier.spec.ts";
const editingSpecs = [formSpec, earlierSpec];
const focusSpec = "tests/browser/private-review-focus.spec.ts";
const geometrySpec = "tests/browser/private-review-geometry.spec.ts";
const formSpecs = [...editingSpecs, focusSpec, geometrySpec];
const reviewSpecs = [...formSpecs, ...sessionSpecs];
const following = "tests/browser/following.spec.ts";
const installed = "tests/browser/installed-package.spec.ts";
const interactiveExport = "tests/browser/interactive-export.spec.ts";
const exportTest = "tests/export/interactive-html.test.ts";
const interactivePreview = "tests/browser/interactive-preview.spec.ts";
const pageData = "tests/browser/page-data.spec.ts";
const interactiveView = "tests/browser/interactive-view.spec.ts";
const interactiveTest = "tests/server/interactive-preview.test.ts";
const managedCheck = "tests/browser/managed-check.spec.ts";
const captureSpecs = ["tests/browser/capture-preview.spec.ts", managedCheck];
const renderedExport = "tests/server/node-render-export.test.ts";
const managedExport = "tests/browser/managed-export.spec.ts";
const checkPreview = "tests/server/check-preview.test.ts";
const checkImages = "tests/server/node-check-images.test.ts";
const previewChecks = "tests/service/preview-checks.test.ts";
const previewSpecs = [
	...reviewSpecs,
	"tests/browser/inert-preview.spec.ts",
	"tests/browser/static-export.spec.ts",
	interactiveExport,
	"tests/browser/inert-rendition.spec.ts",
	"tests/browser/locked-inert-preview.spec.ts",
	"tests/browser/previous-source.spec.ts",
	"tests/browser/source-highlighting.spec.ts",
	"tests/browser/source-position.spec.ts",
	"tests/browser/source-position-relocation.spec.ts",
	interactivePreview,
	pageData,
	following,
];
const viewerSpecs = [...previewSpecs, interactiveView];
const configurationSpecs = [
	"tests/browser/gallery.spec.ts",
	"tests/browser/app-data-grant.spec.ts",
	"tests/browser/standalone-removal.spec.ts",
];
const renditionChecks = {
	tests: [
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
		"tests/browser/static-export.spec.ts",
		"tests/browser/inert-rendition.spec.ts",
		"tests/browser/locked-inert-preview.spec.ts",
		"tests/browser/previous-source.spec.ts",
		...reviewSpecs,
	],
	packed: false,
};
const staticChecks = { ...renditionChecks, browser: [managedExport, ...renditionChecks.browser] };
const recoveryTests = [
	"tests/pi/authoring-runtime-recovery-cancellation.test.ts",
	"tests/pi/authoring-runtime-recovery-pages.test.ts",
];
const nativeDataTests = [
	"tests/pi/native-app-data-backup.test.ts",
	"tests/pi/native-app-data-grant.test.ts",
	"tests/pi/native-app-data-inspection.test.ts",
	"tests/pi/native-app-data-removal.test.ts",
];
const nativeTests = ["tests/pi/native-authoring.test.ts", ...nativeDataTests];
const authoringTests = [
	"tests/pi/authoring-runtime.test.ts",
	"tests/pi/authoring-runtime-page-data.test.ts",
	"tests/pi/authoring-runtime-private-draft.test.ts",
	...recoveryTests,
	"tests/pi/session-status.test.ts",
	"tests/pi/artefact-tool.test.ts",
	...nativeTests,
	"tests/pi/native-catalogue.test.ts",
	"tests/pi/capture-cleanup-command.test.ts",
	"tests/pi/artefact-data-tool.test.ts",
	"tests/pi/artefact-catalogue-command.test.ts",
	"tests/service/binding-operation-reads.test.ts",
	"tests/service/binding-operation-read-rebuild.test.ts",
];
const serviceTests = [...authoringTests, "tests/storage/capture-cleanup.test.ts"];
const sessionTests = [
	"tests/pi/authoring-runtime-private-draft.test.ts",
	"tests/pi/native-authoring.test.ts",
	"tests/server/viewer-comments.test.ts",
];
const toolTests = [
	"tests/pi/artefact-tool-anthropic.test.ts",
	"tests/pi/artefact-tool-schema.test.ts",
	"tests/pi/artefact-tool.test.ts",
	...nativeTests,
];
const configurationTests = [
	...nativeTests,
	"tests/pi/native-catalogue.test.ts",
	"tests/pi/artefact-catalogue-command.test.ts",
	"tests/pi/capture-cleanup-command.test.ts",
	"tests/pi/published-content-usage-command.test.ts",
];
const backupTests = [
	"tests/pi/native-app-data-backup.test.ts",
	"tests/service/app-data-service.test.ts",
	"tests/storage/sqlite-app-data.test.ts",
];
const appDataTests = [
	...nativeTests,
	"tests/service/app-data-service.test.ts",
	"tests/storage/sqlite-app-data.test.ts",
	"tests/pi/artefact-data-tool.test.ts",
	"tests/pi/authoring-runtime-app-data-removal.test.ts",
	"tests/pi/authoring-runtime-page-data.test.ts",
	"tests/pi/authoring-runtime-published-content-usage.test.ts",
	"tests/server/viewer-page-data.test.ts",
];
const pageDataTests = [
	"tests/server/viewer-page-data.test.ts",
	"tests/server/node-inert-preview.test.ts",
	"tests/pi/native-authoring.test.ts",
];
const viewerTests = [
	"tests/server/inert-preview.test.ts",
	"tests/server/rendition-messages.test.ts",
	"tests/server/viewer-add-submission.test.ts",
	"tests/server/viewer-comment-input.test.ts",
	"tests/server/viewer-comment-reply.test.ts",
	"tests/server/viewer-comments.test.ts",
	"tests/server/viewer-draft.test.ts",
	"tests/server/viewer-earlier-pins.test.ts",
	"tests/server/viewer-feedback.test.ts",
	"tests/server/viewer-frame-connection.test.ts",
	"tests/server/viewer-page-data.test.ts",
	"tests/server/viewer-pairing.test.ts",
	"tests/server/viewer-pick-session.test.ts",
];
const placementTests = [
	"tests/domain/annotation-resolution.test.ts",
	"tests/export/rendition-targets.test.ts",
	"tests/service/document-annotations.test.ts",
	"tests/storage/sqlite-reviews.test.ts",
];
const copyTests = [
	"tests/pi/active-branch-binding-projection.test.ts",
	"tests/pi/artefact-tool.test.ts",
	"tests/pi/authoring-runtime.test.ts",
	"tests/pi/authoring-runtime-copy.test.ts",
	"tests/pi/authoring-runtime-list.test.ts",
	"tests/pi/authoring-runtime-publication.test.ts",
	"tests/pi/authoring-runtime-published-content-usage.test.ts",
	"tests/pi/authoring-runtime-read.test.ts",
	"tests/pi/authoring-runtime-reference-refresh.test.ts",
	"tests/pi/authoring-runtime-reference.test.ts",
	"tests/pi/authoring-runtime-unpublished-inheritance.test.ts",
	"tests/pi/authoring-runtime-versions.test.ts",
	"tests/pi/capture-cleanup-command.test.ts",
	"tests/pi/native-catalogue.test.ts",
	"tests/service/binding-operation-reads.test.ts",
	"tests/storage/capture-cleanup.test.ts",
	"tests/storage/copy-attachment-recovery.test.ts",
	"tests/storage/copy-attachments.test.ts",
	"tests/storage/draft-copy-attachments.test.ts",
	"tests/storage/draft-copy-recovery.test.ts",
	"tests/storage/publication-lock-order.test.ts",
	"tests/storage/sqlite-publications.test.ts",
];
const referenceAttachmentTests = [
	...copyTests,
	"tests/pi/authoring-runtime-app-data-removal.test.ts",
	"tests/pi/authoring-runtime-checkout.test.ts",
	"tests/pi/authoring-runtime-page-data.test.ts",
	"tests/pi/authoring-runtime-private-draft.test.ts",
	"tests/pi/authoring-runtime-published-inheritance.test.ts",
	...nativeTests,
	"tests/storage/binding-checkout-reservations.test.ts",
	"tests/storage/binding-checkouts.test.ts",
	"tests/storage/binding-predecessor.test.ts",
	"tests/storage/draft-clone-admission.test.ts",
	"tests/storage/reference-attachment-recovery.test.ts",
	"tests/storage/reference-attachments.test.ts",
];
const inheritanceTests = [
	"tests/pi/authoring-runtime.test.ts",
	"tests/pi/authoring-runtime-private-draft.test.ts",
	"tests/pi/authoring-runtime-published-inheritance.test.ts",
	"tests/pi/authoring-runtime-unpublished-inheritance.test.ts",
	"tests/pi/capture-cleanup-command.test.ts",
	"tests/pi/native-app-data-removal.test.ts",
	"tests/pi/native-authoring.test.ts",
];
const inventory = [
	...serviceTests,
	"tests/server/viewer-comments.test.ts",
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
			change: "the recording script and a published demonstration",
			diff: "M\0scripts/demos/record.ts\0A\0docs/demos/export.mp4\0",
			expected: { tests: ["tests/package.test.ts"], browser: [], packed: true, demos: true },
		},
		{
			change: "a new dependency and a demonstration",
			diff: "M\0package.json\0M\0scripts/demos/session.ts\0",
			expected: { tests: "all", browser: "all", packed: true, demos: true },
		},
		{
			change: "a removed demonstration input",
			diff: "D\0scripts/demos/eclipse.html\0",
			expected: { tests: "all", browser: "all", packed: true, demos: true },
		},
		{
			change: "a demonstration page",
			diff: "M\0scripts/demos/eclipse.html\0",
			expected: { tests: [], browser: [], packed: false, demos: true },
		},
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
			change: "an unknown browser module",
			diff: "M\0src/browser/unknown.ts\0",
			expected: {
				tests: ["src/browser/unknown.ts", "tests/server/inert-preview.test.ts"],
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
			change: "the Git hook, flake and one of their tests",
			diff: "M\0.githooks/pre-commit\0M\0flake.nix\0A\0nix/check-staged.sh\0M\0tests/scripts/staged-files.test.ts\0",
			expected: {
				tests: ["tests/scripts/staged-checks.test.ts", "tests/scripts/staged-files.test.ts"],
				browser: [],
				packed: false,
			},
		},
		{
			change: "the Nix package check",
			diff: "M\0nix/checks.nix\0",
			expected: { tests: [], browser: [], packed: true },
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
		...["private-review-form", "node-private-review-form"].map((module) => ({
			change: module,
			diff: `M\0src/server/${module}.ts\0`,
			expected: { tests: [`src/server/${module}.ts`], browser: [commandSpec], packed: false },
		})),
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
				browser: [...formSpecs, "tests/browser/private-review-lifecycle.spec.ts", following],
				packed: false,
			},
		},
		{
			change: "the library fixture for Pi and the private review form",
			diff: "M\0tests/service/fixture-libraries.ts\0",
			expected: {
				tests: ["tests/service/fixture-libraries.ts"],
				browser: [...formSpecs, "tests/browser/private-review-lifecycle.spec.ts", following],
				packed: false,
			},
		},
		...[...formSpecs, interactivePreview, pageData, interactiveView].map((spec) => ({
			change: spec,
			diff: `A\0${spec}\0`,
			expected: { tests: [], browser: [spec], packed: false },
		})),
		{
			change: "the shared form helpers",
			diff: "M\0tests/browser/private-review-form-fixture.ts\0",
			expected: { tests: [], browser: [...formSpecs, following, installed], packed: false },
		},
		{
			change: "the shared review terminal",
			diff: "M\0tests/browser/private-review-fixture.ts\0",
			expected: { tests: [], browser: [...reviewSpecs, following, installed], packed: false },
		},
		...["pi-host.mts", "packed-consumer.ts", "consumer/pnpm-lock.yaml"].map((file) => ({
			change: `the installed workflow dependency ${file}`,
			diff: `M\0tests/package/${file}\0`,
			expected: { tests: [], browser: [installed], packed: true },
		})),
		...["pi-workflow.mts", "pi-workflow-extension.ts"].map((file) => ({
			change: `the installed browser driver ${file}`,
			diff: `M\0tests/package/${file}\0`,
			expected: { tests: [], browser: [installed], packed: false },
		})),
		{
			change: "the intercepted browser handoff",
			diff: "M\0tests/package/workflow-handoff.ts\0",
			expected: { tests: [], browser: [...reviewSpecs, following, installed], packed: false },
		},
		{
			change: "the private review command terminal",
			diff: "M\0tests/browser/private-review-command-terminal.ts\0",
			expected: { tests: [], browser: [commandSpec], packed: false },
		},
		...[
			{ module: "private-review-pairing", browser: [...reviewSpecs, following, installed] },
			{ module: "app-data-grant-approval", browser: ["tests/browser/app-data-grant.spec.ts"] },
			...["removal-approval", "removal-approval-view"].map((module) => ({
				module,
				browser: ["tests/browser/removal-approval.spec.ts", "tests/browser/standalone-removal.spec.ts"],
			})),
		].map(({ module, browser }) => ({
			change: module,
			diff: `M\0src/server/${module}.ts\0`,
			expected: { tests: [`src/server/${module}.ts`], browser, packed: false },
		})),
		{
			change: "a saved Pi library layout",
			diff: "M\0tests/pi/__snapshots__/artefact-catalogue-command.test.ts.snap\0",
			expected: { tests: ["tests/pi/artefact-catalogue-command.test.ts"], browser: [], packed: false },
		},
		{
			change: "a snapshot without a matching test",
			diff: "A\0tests/pi/__snapshots__/missing.test.ts.snap\0",
			expected: { tests: "all", browser: "all", packed: true },
		},
		{
			change: "a library layout and the browser gallery",
			diff: "M\0tests/pi/__snapshots__/artefact-catalogue-command.test.ts.snap\0M\0tests/browser/gallery.spec.ts\0",
			expected: {
				tests: ["tests/pi/artefact-catalogue-command.test.ts"],
				browser: ["tests/browser/gallery.spec.ts"],
				packed: false,
			},
		},
		{
			change: "the terminal catalogue",
			diff: "M\0src/pi/artefact-catalogue-command.ts\0",
			expected: {
				tests: ["tests/pi/native-catalogue.test.ts", "tests/pi/artefact-catalogue-command.test.ts"],
				browser: [],
				packed: false,
			},
		},
		...[
			{ module: "native-review-draft-command", browser: sessionSpecs },
			{ module: "native-viewer-review", browser: [...reviewSpecs, interactivePreview, pageData] },
			{ module: "artefact-viewer-command", browser: [commandSpec] },
			{ module: "unknown-review-bridge", browser: "all" },
		].map(({ module, browser }) => ({
			change: module,
			diff: `M\0src/pi/${module}.ts\0`,
			expected: { tests: [`src/pi/${module}.ts`, "tests/pi/native-authoring.test.ts"], browser, packed: false },
		})),
		{
			change: "the common native fixture",
			diff: "M\0tests/pi/native-authoring-fixture.ts\0",
			expected: { tests: nativeTests, browser: [], packed: false },
		},
		{
			change: "the native application data fixture",
			diff: "M\0tests/pi/native-app-data-fixture.ts\0",
			expected: { tests: nativeDataTests, browser: [], packed: false },
		},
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
				tests: ["src/extension.ts", "tests/package.test.ts", ...nativeTests],
				browser: ["tests/browser/standalone-removal.spec.ts", commandSpec],
				packed: true,
			},
		},
		{
			change: "the viewer lifetime",
			diff: "M\0src/service/static-previews.ts\0",
			expected: {
				tests: ["src/service/static-previews.ts"],
				browser: ["tests/browser/gallery.spec.ts", ...sessionSpecs, interactivePreview, pageData],
				packed: false,
			},
		},
		{
			change: "the review session and its viewer",
			diff: "M\0src/pi/exact-review-session.ts\0M\0tests/browser/private-review-form.spec.ts\0",
			expected: {
				tests: sessionTests,
				browser: [...sessionSpecs, "tests/browser/private-review-form.spec.ts"],
				packed: false,
			},
		},
		{
			change: "the shared private review terminal",
			diff: "M\0tests/browser/private-review-terminal.ts\0",
			expected: { tests: [], browser: [...reviewSpecs, following], packed: false },
		},
		...(
			[
				["png", renditionChecks],
				["rendition-targets", renditionChecks],
				["static-html", staticChecks],
				["static-html-types", renditionChecks],
				["static-presentation", staticChecks],
			] as const
		).map(([module, expected]) => ({
			change: `the ${module} rendition module`,
			diff: `M\0src/export/${module}.ts\0`,
			expected,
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
			expected: { ...staticChecks, browser: [...staticChecks.browser, following] },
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
			change: "Playwright global setup",
			diff: "M\0tests/harness/browser-setup.ts\0",
			expected: { tests: [], browser: "all", packed: false },
		},
		{
			change: "Playwright global setup and an authoring skill",
			diff: "M\0tests/harness/browser-setup.ts\0M\0resources/skills/artefacts-authoring/SKILL.md\0",
			expected: { tests: ["tests/package.test.ts"], browser: "all", packed: true },
		},
		{
			change: "the test profile shared by Playwright and Vitest",
			diff: "M\0tests/harness/test-profile.ts\0",
			expected: { tests: "all", browser: "all", packed: true },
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
			change: "the shared recovery cancellation fixture",
			diff: "M\0tests/pi/authoring-runtime-recovery-cancellation-fixture.ts\0",
			expected: { tests: recoveryTests, browser: [], packed: false },
		},
		{
			change: "the session footer status",
			diff: "M\0src/pi/session-status.ts\0",
			expected: {
				tests: ["tests/pi/session-status.test.ts", "tests/pi/native-authoring.test.ts"],
				browser: [],
				packed: false,
			},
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

	it.each([
		{
			change: "the artefact tool",
			diff: "M\0src/pi/artefact-tool.ts\0",
			expected: { tests: toolTests, browser: [], packed: false },
		},
		{
			change: "the tool schema shared by the data tool and catalogue",
			diff: "M\0src/pi/artefact-tool-schema.ts\0",
			expected: {
				tests: [
					...toolTests,
					"tests/pi/artefact-data-tool.test.ts",
					"tests/pi/artefact-catalogue-command.test.ts",
					"tests/pi/native-catalogue.test.ts",
				],
				browser: [],
				packed: false,
			},
		},
		{
			change: "native authoring",
			diff: "M\0src/pi/native-authoring.ts\0",
			expected: {
				tests: [
					...nativeTests,
					"tests/pi/native-catalogue.test.ts",
					"tests/pi/capture-cleanup-command.test.ts",
					"tests/pi/authoring-runtime-open.test.ts",
					"tests/pi/authoring-runtime-private-draft.test.ts",
				],
				browser: [...configurationSpecs, commandSpec],
				packed: false,
			},
		},
		{
			change: "private review commands",
			diff: "M\0src/pi/private-review-commands.ts\0",
			expected: { tests: sessionTests, browser: sessionSpecs, packed: false },
		},
		{
			change: "review replies shared through the publication store",
			diff: "A\0src/domain/review-reply.ts\0",
			expected: {
				tests: ["tests/storage/sqlite-reviews.test.ts", "tests/pi/native-authoring.test.ts"],
				browser: [],
				packed: false,
			},
		},
		{
			change: "the title in viewer and cleanup menus",
			diff: "M\0src/pi/artefact-title.ts\0",
			expected: {
				tests: ["tests/pi/native-authoring.test.ts", "tests/pi/capture-cleanup-command.test.ts"],
				browser: [commandSpec],
				packed: false,
			},
		},
		...[
			{ module: "capture-cleanup", browser: [] },
			{ module: "capture-cleanup-command", browser: [installed] },
			{ module: "capture-cleanup-confirmation", browser: [installed] },
		].map(({ module, browser }) => ({
			change: module,
			diff: `M\0src/pi/${module}.ts\0`,
			expected: {
				tests: ["tests/pi/capture-cleanup-command.test.ts"],
				browser,
				packed: false,
			},
		})),
		{
			change: "the Pi configuration command",
			diff: "M\0src/pi/artefact-configuration-command.ts\0",
			expected: { tests: configurationTests, browser: [...configurationSpecs, commandSpec], packed: false },
		},
		{
			change: "the application data backup and its storage",
			diff: "M\0src/domain/app-data-backup.ts\0M\0src/storage/app-data-backup.ts\0",
			expected: { tests: backupTests, browser: [], packed: false },
		},
		{
			change: "shared application data",
			diff: "M\0src/domain/app-data.ts\0M\0src/storage/app-data-store.ts\0M\0src/service/app-data-service.ts\0",
			expected: { tests: appDataTests, browser: [], packed: false },
		},
		{
			change: "application data values in the host and the page",
			diff: "M\0src/domain/app-data-value.ts\0",
			expected: { tests: appDataTests, browser: [pageData], packed: false },
		},
		{
			change: "the Pi application data workflows",
			diff: "M\0src/pi/app-data.ts\0",
			expected: { tests: appDataTests, browser: configurationSpecs.slice(1), packed: false },
		},
		{
			change: "the exact review session",
			diff: "M\0src/pi/exact-review-session.ts\0",
			expected: { tests: sessionTests, browser: sessionSpecs, packed: false },
		},
		{
			change: "pin placement",
			diff: "M\0src/domain/pin-placement.ts\0",
			expected: { tests: placementTests, browser: [], packed: false },
		},
		{
			change: "the annotation service",
			diff: "M\0src/service/document-annotations.ts\0",
			expected: {
				tests: [
					...sessionTests,
					"tests/server/private-review-form.test.ts",
					"tests/service/document-annotations.test.ts",
				],
				browser: sessionSpecs,
				packed: false,
			},
		},
		{
			change: "private review draft decisions",
			diff: "M\0src/domain/exact-review-draft.ts\0",
			expected: {
				tests: [
					...sessionTests,
					"tests/domain/review-journal.test.ts",
					"tests/server/private-review-form.test.ts",
					"tests/server/node-private-review-form.test.ts",
					"tests/server/viewer-comment-input.test.ts",
					"tests/server/viewer-draft.test.ts",
					"tests/service/document-annotations.test.ts",
					"tests/storage/exact-review-drafts.test.ts",
					"tests/storage/sqlite-reviews.test.ts",
				],
				browser: [],
				packed: false,
			},
		},
		{
			change: "annotation journal decisions",
			diff: "M\0src/domain/review-change.ts\0",
			expected: {
				tests: [
					"tests/domain/review-journal.test.ts",
					"tests/service/document-annotations.test.ts",
					"tests/storage/exact-review-drafts.test.ts",
					"tests/storage/sqlite-reviews.test.ts",
				],
				browser: [],
				packed: false,
			},
		},
		{
			change: "annotation journals",
			diff: "M\0src/storage/review-journals.ts\0",
			expected: {
				tests: [
					"tests/service/document-annotations.test.ts",
					"tests/storage/exact-review-drafts.test.ts",
					"tests/storage/sqlite-reviews.test.ts",
				],
				browser: [],
				packed: false,
			},
		},
		{
			change: "review queries",
			diff: "M\0tests/storage/review-queries.ts\0",
			expected: {
				tests: [
					"tests/pi/native-authoring.test.ts",
					"tests/server/viewer-comments.test.ts",
					"tests/service/document-annotations.test.ts",
				],
				browser: [],
				packed: false,
			},
		},
		...[
			"src/browser/viewer-comments.ts",
			"src/browser/viewer-comment-revision.ts",
			"src/browser/viewer-feedback.ts",
			"src/browser/viewer-feedback-controls.ts",
			"src/browser/viewer-replies.ts",
			"src/browser/viewer-quote.ts",
			"src/protocol/viewer-comments.ts",
		].map((path) => ({
			change: path,
			diff: `A\0${path}\0`,
			expected: {
				tests: viewerTests,
				browser: [...reviewSpecs, "tests/browser/inert-preview.spec.ts"],
				packed: true,
			},
		})),
		...[
			{ module: "source-view", browser: viewerSpecs },
			{ module: "viewer-export", browser: ["tests/browser/static-export.spec.ts"] },
			{ module: "following-view", browser: [following] },
			{ module: "interactive-view", browser: [interactivePreview, pageData, interactiveView] },
		].map(({ module, browser }) => ({
			change: module,
			diff: `M\0src/browser/${module}.ts\0`,
			expected: { tests: ["tests/server/inert-preview.test.ts"], browser, packed: true },
		})),
		...[
			{ path: "src/browser/interactive-export.ts", tests: [exportTest], packed: true },
			{ path: "src/export/interactive-html.ts", tests: [exportTest], packed: false },
			{ path: "src/export/interactive-modules.ts", tests: [exportTest], packed: false },
		].map(({ path, tests, packed }) => ({
			change: path,
			diff: `A\0${path}\0`,
			expected: { tests, browser: [interactiveExport], packed },
		})),
		{
			change: "the interactive bootstrap",
			diff: "M\0src/browser/interactive-bootstrap.ts\0",
			expected: { tests: [interactiveTest], browser: [interactivePreview, pageData], packed: true },
		},
		...[
			{ path: "src/server/interactive-preview.ts", tests: [interactiveTest], packed: false },
			{
				path: "src/render/publication.ts",
				tests: [interactiveTest, exportTest, "tests/render/publication.test.ts"],
				packed: false,
			},
		].map(({ path, tests, packed }) => ({
			change: path,
			diff: `A\0${path}\0`,
			expected: { tests, browser: [interactivePreview, pageData, interactiveExport], packed },
		})),
		...[
			{ path: "src/browser/page-data-api.ts", tests: [interactiveTest], packed: true },
			{ path: "src/browser/page-data-view.ts", tests: pageDataTests, packed: true },
			{ path: "src/protocol/page-data-operation.ts", tests: [...pageDataTests, interactiveTest], packed: false },
			{ path: "src/protocol/page-data.ts", tests: [...pageDataTests, interactiveTest], packed: false },
			{ path: "src/server/viewer-page-data.ts", tests: pageDataTests, packed: false },
		].map(({ path, tests, packed }) => ({
			change: path,
			diff: `A\0${path}\0`,
			expected: { tests, browser: [pageData], packed },
		})),
		...[
			{
				path: "server/managed-chromium",
				tests: [checkPreview, renderedExport],
				browser: [managedCheck, managedExport],
			},
			{ path: "server/node-render-export", tests: [renderedExport], browser: [managedExport] },
			{ path: "server/render-export", tests: [renderedExport], browser: [managedExport] },
			{
				path: "server/viewer-export",
				tests: ["tests/server/node-inert-preview.test.ts"],
				browser: ["tests/browser/static-export.spec.ts"],
			},
			{
				path: "server/followed-version-opener",
				tests: ["tests/server/node-inert-preview.test.ts"],
				browser: [following],
			},
			{ path: "server/capture-preview", tests: [checkPreview], browser: captureSpecs },
			{ path: "server/check-preview", tests: [checkPreview, checkImages], browser: captureSpecs },
			{ path: "server/node-check-images", tests: [checkPreview, checkImages], browser: [managedCheck] },
			{ path: "server/node-preview-checks", tests: [checkPreview], browser: [managedCheck] },
			{
				path: "service/preview-checks",
				tests: [previewChecks, checkPreview, "tests/pi/authoring-runtime-open.test.ts"],
				browser: [managedCheck],
			},
		].map(({ path, tests, browser }) => ({
			change: path,
			diff: `M\0src/${path}.ts\0`,
			expected: { tests, browser, packed: false },
		})),
		{
			change: "shared viewer DOM controls",
			diff: "M\0src/browser/viewer-dom.ts\0",
			expected: { tests: viewerTests, browser: viewerSpecs, packed: true },
		},
		{
			change: "the rendition bridge before text selection",
			diff: "M\0src/server/rendition-review-bridge.ts\0",
			expected: {
				tests: ["tests/server/inert-preview.test.ts", "tests/server/rendition-messages.test.ts"],
				browser: reviewSpecs,
				packed: false,
			},
		},
		{
			change: "preserving the reading position",
			diff: "M\0src/browser/reading-position.ts\0",
			expected: { tests: ["tests/browser/reading-position.test.ts"], browser: [following], packed: true },
		},
		{
			change: "text selection in the rendition",
			diff: "A\0src/browser/rendition-text.ts\0A\0src/domain/review-text.ts\0",
			expected: {
				tests: [
					"tests/server/inert-preview.test.ts",
					"tests/server/rendition-messages.test.ts",
					"tests/export/static-html.test.ts",
					"tests/server/viewer-comments.test.ts",
					"tests/domain/review-text.test.ts",
				],
				browser: ["tests/browser/rendition-text.spec.ts", ...reviewSpecs, "tests/browser/inert-preview.spec.ts"],
				packed: true,
			},
		},
		...["viewer-autosave", "viewer-draft"].map((module) => ({
			change: module,
			diff: `M\0src/browser/${module}.ts\0`,
			expected: {
				tests: ["tests/server/inert-preview.test.ts", "tests/server/viewer-draft.test.ts"],
				browser: [...editingSpecs, ...sessionSpecs, "tests/browser/inert-preview.spec.ts"],
				packed: true,
			},
		})),
		{
			change: "reply decoding for comments, drafts and pins",
			diff: "M\0src/browser/viewer-comment-reply.ts\0",
			expected: {
				tests: [
					"tests/server/inert-preview.test.ts",
					"tests/server/viewer-comment-reply.test.ts",
					"tests/server/viewer-earlier-pins.test.ts",
				],
				browser: [...reviewSpecs, "tests/browser/inert-preview.spec.ts"],
				packed: true,
			},
		},
		{
			change: "drafts and a geometry spec",
			diff: `M\0src/browser/viewer-draft.ts\0M\0${geometrySpec}\0`,
			expected: {
				tests: ["tests/server/inert-preview.test.ts", "tests/server/viewer-draft.test.ts"],
				browser: [...editingSpecs, ...sessionSpecs, "tests/browser/inert-preview.spec.ts", geometrySpec],
				packed: true,
			},
		},
		{
			change: "viewer comment controls",
			diff: "M\0src/server/viewer-comments-view.ts\0",
			expected: {
				tests: ["tests/server/inert-preview.test.ts", "tests/server/viewer-comments.test.ts"],
				browser: reviewSpecs,
				packed: false,
			},
		},
		...["viewer-add-submission", "viewer-pairing", "viewer-earlier-pins"].map((module) => ({
			change: module,
			diff: `M\0src/browser/${module}.ts\0`,
			expected: {
				tests: ["tests/server/inert-preview.test.ts", `tests/server/${module}.test.ts`],
				browser: [...reviewSpecs, "tests/browser/inert-preview.spec.ts"],
				packed: true,
			},
		})),
		...[
			"rendition-messages",
			"viewer-element-picker",
			"viewer-pin-chooser",
			"viewer-quote-chooser",
			"viewer-pin-pages",
		].map((module) => ({
			change: module,
			diff: `A\0src/browser/${module}.ts\0`,
			expected: {
				tests: [
					"tests/server/inert-preview.test.ts",
					"tests/server/rendition-messages.test.ts",
					"tests/server/viewer-frame-connection.test.ts",
					"tests/server/viewer-pick-session.test.ts",
				],
				browser: [...reviewSpecs, "tests/browser/inert-preview.spec.ts"],
				packed: true,
			},
		})),
		...[
			{ sheet: "viewer-view", browser: viewerSpecs },
			{ sheet: "viewer-theme", browser: viewerSpecs },
			{ sheet: "review-view", browser: reviewSpecs },
		].map(({ sheet, browser }) => ({
			change: sheet,
			diff: `A\0src/server/${sheet}.css\0`,
			expected: {
				tests: ["tests/server/inert-preview.test.ts"],
				browser,
				packed: true,
			},
		})),
		{
			change: "highlighting earlier quotations",
			diff: "A\0src/export/original-quote-highlight.ts\0",
			expected: {
				tests: ["tests/export/static-html.test.ts", "tests/server/viewer-comments.test.ts"],
				browser: ["tests/browser/private-review-lifecycle.spec.ts"],
				packed: false,
			},
		},
		{
			change: "rendering limits and HTML construction",
			diff: "M\0src/render/bounds.ts\0M\0src/render/html.ts\0M\0src/render/document.ts\0",
			expected: {
				tests: ["tests/render/document.test.ts", "tests/render/publication.test.ts", interactiveTest],
				browser: ["tests/browser/render-document.spec.ts", interactivePreview, pageData],
				packed: true,
			},
		},
		{
			change: "the original pin viewer and route",
			diff: "A\0src/browser/viewer-original-pin.ts\0A\0src/server/original-pin.ts\0",
			expected: {
				tests: [
					"tests/server/inert-preview.test.ts",
					"tests/server/viewer-earlier-pins.test.ts",
					"tests/server/viewer-comments.test.ts",
					"tests/export/static-html.test.ts",
				],
				browser: [...reviewSpecs, "tests/browser/inert-preview.spec.ts"],
				packed: true,
			},
		},
		...[
			"src/protocol/unrecognised.ts",
			"src/server/unrecognised.css",
			"package.json",
			"scripts/build-shell-stylesheet.ts",
		].map((path) => ({
			change: path,
			diff: `M\0${path}\0`,
			expected: { tests: "all", browser: "all", packed: true },
		})),
	])("checks the affected workflows for $change", ({ diff, expected }) => {
		const available = [
			...new Set([
				...configurationTests,
				...toolTests,
				"tests/pi/authoring-runtime-open.test.ts",
				...appDataTests,
				...pageDataTests,
				...sessionTests,
				...placementTests,
				...viewerTests,
				"tests/browser/reading-position.test.ts",
				interactiveTest,
				exportTest,
				checkPreview,
				checkImages,
				renderedExport,
				previewChecks,
				"tests/render/document.test.ts",
				"tests/render/publication.test.ts",
				"tests/domain/review-text.test.ts",
				"tests/domain/review-journal.test.ts",
				"tests/server/node-private-review-form.test.ts",
				"tests/export/static-html.test.ts",
				"tests/server/private-review-form.test.ts",
				"tests/storage/exact-review-drafts.test.ts",
				"tests/storage/unrelated.test.ts",
			]),
		].toSorted();
		expect(selectChecks(diff, available)).toStrictEqual(expected);
	});

	it.each(["domain", "storage"])("checks capture removal across the %s boundary", (layer) => {
		const tests = [
			"tests/pi/capture-cleanup-command.test.ts",
			"tests/service/library-removal.test.ts",
			"tests/storage/capture-cleanup.test.ts",
			"tests/storage/publication-terminal-results.test.ts",
			"tests/storage/sqlite-publications.test.ts",
		];
		expect(
			selectChecks(`M\0src/${layer}/capture-cleanup.ts\0`, [...tests, "tests/storage/unrelated.test.ts"]),
		).toStrictEqual({
			tests,
			browser: [installed],
			packed: false,
		});
	});

	it("checks browsing, search and usage when the library service changes", () => {
		const tests = [
			"tests/pi/authoring-runtime-list.test.ts",
			"tests/pi/authoring-runtime-published-content-usage.test.ts",
			"tests/pi/artefact-tool.test.ts",
			"tests/pi/native-catalogue.test.ts",
			"tests/pi/artefact-catalogue-command.test.ts",
			"tests/pi/published-content-usage-command.test.ts",
			"tests/storage/artefact-catalogue.test.ts",
			"tests/storage/capture-cleanup.test.ts",
			"tests/server/gallery.test.ts",
			"tests/service/library-service.test.ts",
		];
		expect(selectChecks("A\0src/service/library-service.ts\0", tests)).toStrictEqual({
			tests,
			browser: ["tests/browser/gallery.spec.ts"],
			packed: false,
		});
	});

	const previewTests = [
		"tests/server/inert-preview.test.ts",
		interactiveTest,
		"tests/server/locked-inert-preview.test.ts",
		"tests/server/node-inert-preview.test.ts",
		"tests/server/published-inert-preview.test.ts",
		"tests/server/node-locked-preview-proxy.test.ts",
		"tests/server/node-locked-chromium-unavailable.test.ts",
		"tests/server/gallery.test.ts",
		"tests/server/viewer-comments.test.ts",
		"tests/service/static-previews.test.ts",
		"tests/pi/authoring-runtime-open.test.ts",
		"tests/pi/native-authoring.test.ts",
		"tests/pi/artefact-tool.test.ts",
	];

	it.each(["inert-preview", "node-inert-preview"])("checks all preview modes when %s changes", (module) => {
		expect(selectChecks(`M\0src/server/${module}.ts\0`, previewTests)).toStrictEqual({
			tests: previewTests,
			browser: [...previewSpecs, "tests/browser/gallery.spec.ts"],
			packed: false,
		});
	});

	it("checks the shell build against every browser workflow and the installed package", () => {
		const tests = [
			"tests/browser/position.test.ts",
			"tests/pi/native-app-data-grant.test.ts",
			"tests/render/document.test.ts",
			"tests/server/private-review-form.test.ts",
			...previewTests,
		].toSorted();
		expect(selectChecks("M\0scripts/build-shell-assets.ts\0", [...tests, ...sqliteTests])).toStrictEqual({
			tests,
			browser: "all",
			packed: true,
		});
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

	it.each([
		{ module: "domain/copy-attachment", tests: copyTests },
		{ module: "storage/copy-attachments", tests: copyTests },
		{ module: "domain/reference-attachment", tests: referenceAttachmentTests },
		{ module: "pi/binding-inheritance", tests: inheritanceTests },
	])("checks the callers of $module", ({ module, tests }) => {
		const diff = `M\0src/${module}.ts\0`;
		const available = [
			...referenceAttachmentTests,
			"tests/pi/authoring-runtime-open.test.ts",
			"tests/storage/sqlite-references.test.ts",
		];
		expect(selectChecks(diff, available.toSorted())).toStrictEqual({ tests, browser: [], packed: false });
	});

	it.each(["binding-create", "reference-attachment", "publication"])(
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

describe("staged browser runs", () => {
	it.each([
		{ fixture: "private-review-geometry", full: [geometrySpec] },
		{ fixture: "private-review-history", full: [earlierSpec, focusSpec, sessionSpecs[0]] },
		{ fixture: "private-review-submissions", full: [earlierSpec, sessionSpecs[0]] },
		{ fixture: "earlier-pin-notes", full: [earlierSpec, sessionSpecs[0]] },
	])("runs all consumers of $fixture", ({ fixture, full }) => {
		const diff = `M\0tests/browser/${fixture}.ts\0`;
		const checks = selectChecks(diff, []);
		expect(checks).toStrictEqual({ tests: [], browser: full, packed: false });
		expect(browserRuns(checks.browser, diff)).toStrictEqual({ smoke: [], full });
	});

	it("keeps shared viewer coverage when a history fixture also changes", () => {
		const diff = "M\0src/server/review-view.css\0M\0tests/browser/private-review-history.ts\0";
		const checks = selectChecks(diff, []);
		expect(browserRuns(checks.browser, diff)).toStrictEqual({
			smoke: [formSpec, geometrySpec],
			full: [earlierSpec, focusSpec, ...sessionSpecs],
		});
	});

	it.each([
		{
			change: "a shared viewer style",
			diff: "M\0src/server/review-view.css\0",
			expected: { smoke: formSpecs, full: sessionSpecs },
		},
		{
			change: "a shared style and the form tests",
			diff: `M\0src/server/review-view.css\0M\0${formSpec}\0`,
			expected: { smoke: formSpecs.slice(1), full: [formSpec, ...sessionSpecs] },
		},
		{
			change: "a form test alone",
			diff: `A\0${formSpec}\0`,
			expected: { smoke: [], full: [formSpec] },
		},
		{
			change: "a shared style and the Pi terminal fixture",
			diff: "M\0src/server/review-view.css\0M\0tests/browser/private-review-terminal.ts\0",
			expected: { smoke: [], full: [...reviewSpecs, following] },
		},
		...["tests/browser/private-review-form-terminal.ts", "tests/service/fixture-libraries.ts"].map((change) => ({
			change,
			diff: `M\0${change}\0`,
			expected: { smoke: [], full: [...formSpecs, sessionSpecs[0], following] },
		})),
		{
			change: "the browser harness",
			diff: "M\0tests/harness/browser-setup.ts\0",
			expected: { smoke: [], full: "all" },
		},
		{ change: "documentation", diff: "M\0README.md\0", expected: { smoke: [], full: [] } },
	])("selects browser cases for $change", ({ diff, expected }) => {
		const checks = selectChecks(diff, []);
		expect(browserRuns(checks.browser, diff)).toStrictEqual(expected);
	});
});
