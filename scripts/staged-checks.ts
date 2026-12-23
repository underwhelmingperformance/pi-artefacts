type Suite = "all" | readonly string[];

interface Checks {
	readonly tests: Suite;
	readonly browser: Suite;
	readonly packed: boolean;
	readonly demos?: true;
}

// Playwright forks the Pi terminals, so Vitest cannot trace imports from the specs to these modules.
const reviewCommand = "tests/browser/private-review-command.spec.ts";
const reviewLifecycle = "tests/browser/private-review-lifecycle.spec.ts";
const reviewEarlier = "tests/browser/private-review-earlier.spec.ts";
const reviewGeometry = "tests/browser/private-review-geometry.spec.ts";
const editingSpecs = ["tests/browser/private-review-form.spec.ts", reviewEarlier];
const reviewFocus = "tests/browser/private-review-focus.spec.ts";
const formSpecs = [...editingSpecs, reviewFocus, reviewGeometry];
const reviewForm = [...formSpecs, reviewLifecycle];
const reviewSpecs = [...reviewForm, reviewCommand];
const reviewSessions = [reviewLifecycle, reviewCommand];
const installed = "tests/browser/installed-package.spec.ts";
const following = "tests/browser/following.spec.ts";
const pageData = "tests/browser/page-data.spec.ts";
const interactiveSpecs = ["tests/browser/interactive-preview.spec.ts", pageData];
const interactiveView = "tests/browser/interactive-view.spec.ts";
const interactiveExport = "tests/browser/interactive-export.spec.ts";
const managedExport = "tests/browser/managed-export.spec.ts";
const managedCheck = "tests/browser/managed-check.spec.ts";
const captureSpecs = ["tests/browser/capture-preview.spec.ts", managedCheck];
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
	...interactiveSpecs,
	following,
];
const viewerSpecs = [...previewSpecs, interactiveView];
const appDataSpecs = ["tests/browser/app-data-grant.spec.ts", "tests/browser/standalone-removal.spec.ts"];
const removalSpecs = ["tests/browser/removal-approval.spec.ts", "tests/browser/standalone-removal.spec.ts"];
const nativeAuthoringSpecs = ["tests/browser/gallery.spec.ts", ...appDataSpecs, reviewCommand];

const browserSpecs: ReadonlyMap<string, readonly string[]> = new Map([
	["src/extension.ts", ["tests/browser/standalone-removal.spec.ts", reviewCommand]],
	["src/service/library-service.ts", ["tests/browser/gallery.spec.ts"]],
	["src/service/static-previews.ts", ["tests/browser/gallery.spec.ts", ...reviewSessions, ...interactiveSpecs]],
	["src/service/document-annotations.ts", reviewSessions],
	["src/server/private-review-pairing.ts", [...reviewSpecs, following, installed]],
	["src/server/app-data-grant-approval.ts", ["tests/browser/app-data-grant.spec.ts"]],
	["src/server/removal-approval.ts", removalSpecs],
	["src/server/removal-approval-view.ts", removalSpecs],
	["src/server/private-review-form.ts", [reviewCommand]],
	["src/server/node-private-review-form.ts", [reviewCommand]],
	["src/server/private-review-form-view.ts", reviewSpecs],
	["src/server/rendition-review-bridge.ts", reviewSpecs],
	["src/browser/following-view.ts", [following]],
	["src/browser/reading-position.ts", [following]],
	["src/browser/following-bridge.ts", [following]],
	["src/server/following.ts", [following]],
	["src/server/following-preview.ts", [following]],
	["src/server/followed-version-opener.ts", [following]],
	["src/browser/rendition-text.ts", ["tests/browser/rendition-text.spec.ts"]],
	["src/browser/viewer-dom.ts", viewerSpecs],
	["src/browser/source-view.ts", viewerSpecs],
	["src/browser/viewer-export.ts", ["tests/browser/static-export.spec.ts"]],
	["src/server/viewer-export.ts", ["tests/browser/static-export.spec.ts"]],
	["src/browser/interactive-view.ts", [...interactiveSpecs, interactiveView]],
	["src/browser/interactive-bootstrap.ts", interactiveSpecs],
	["src/browser/page-data-api.ts", [pageData]],
	["src/browser/page-data-view.ts", [pageData]],
	["src/domain/app-data-value.ts", [pageData]],
	["src/protocol/page-data-operation.ts", [pageData]],
	["src/protocol/page-data.ts", [pageData]],
	["src/server/viewer-page-data.ts", [pageData]],
	["src/server/interactive-preview.ts", [...interactiveSpecs, interactiveExport]],
	["src/browser/interactive-export.ts", [interactiveExport]],
	["src/export/static-html.ts", [managedExport]],
	["src/export/static-presentation.ts", [managedExport]],
	["src/export/interactive-html.ts", [interactiveExport]],
	["src/export/interactive-modules.ts", [interactiveExport]],
	["src/server/capture-preview.ts", captureSpecs],
	["src/server/check-preview.ts", captureSpecs],
	["src/server/node-check-images.ts", [managedCheck]],
	["src/server/node-preview-checks.ts", [managedCheck]],
	["src/server/managed-chromium.ts", [managedCheck, managedExport]],
	["src/server/node-render-export.ts", [managedExport]],
	["src/server/render-export.ts", [managedExport]],
	["src/service/preview-checks.ts", [managedCheck]],
	["src/render/publication.ts", [...interactiveSpecs, interactiveExport]],
	["src/domain/review-text.ts", ["tests/browser/rendition-text.spec.ts"]],
	["src/server/viewer-comments.ts", reviewSpecs],
	["src/server/viewer-comments-view.ts", reviewSpecs],
	["src/server/viewer-comment-input.ts", reviewSpecs],
	["src/server/original-pin.ts", reviewForm],
	["src/export/original-quote-highlight.ts", [reviewLifecycle]],
	["src/server/inert-preview.ts", [...previewSpecs, "tests/browser/gallery.spec.ts"]],
	["src/server/node-inert-preview.ts", [...previewSpecs, "tests/browser/gallery.spec.ts"]],
	["src/pi/app-data.ts", appDataSpecs],
	["src/pi/artefact-gallery-command.ts", ["tests/browser/gallery.spec.ts"]],
	["src/pi/artefact-configuration-command.ts", nativeAuthoringSpecs],
	["src/pi/artefact-viewer-command.ts", [reviewCommand]],
	["src/pi/artefact-title.ts", [reviewCommand]],
	["src/domain/capture-cleanup.ts", [installed]],
	["src/storage/capture-cleanup.ts", [installed]],
	["src/pi/capture-cleanup-command.ts", [installed]],
	["src/pi/capture-cleanup-confirmation.ts", [installed]],
	["src/pi/native-authoring.ts", nativeAuthoringSpecs],
	["src/pi/native-review-draft-command.ts", reviewSessions],
	["src/pi/native-viewer-review.ts", [...reviewSpecs, ...interactiveSpecs]],
	["src/pi/exact-review-session.ts", reviewSessions],
	["src/pi/private-review-commands.ts", reviewSessions],
	["src/pi/review-saved-points.ts", reviewSessions],
	["tests/browser/private-review-geometry.ts", [reviewGeometry]],
	["tests/browser/private-review-history.ts", [reviewEarlier, reviewFocus, reviewLifecycle]],
	["tests/browser/private-review-submissions.ts", [reviewEarlier, reviewLifecycle]],
	["tests/browser/earlier-pin-notes.ts", [reviewEarlier, reviewLifecycle]],
	["tests/browser/private-review-terminal.ts", [...reviewSpecs, following]],
	["tests/browser/private-review-fixture.ts", [...reviewSpecs, following, installed]],
	["tests/browser/private-review-form-terminal.ts", [...reviewForm, following]],
	["tests/browser/private-review-form-fixture.ts", [...formSpecs, following, installed]],
	["tests/browser/private-review-command-terminal.ts", [reviewCommand]],
	["tests/service/fixture-libraries.ts", [...reviewForm, following]],
]);

const draftSpecs = [...editingSpecs, ...reviewSessions];
const reviewScriptSpecs: ReadonlyMap<string, readonly string[]> = new Map([
	["src/browser/viewer-autosave.ts", draftSpecs],
	["src/browser/viewer-draft.ts", draftSpecs],
]);

const pickingTests = [
	"tests/server/rendition-messages",
	"tests/server/viewer-frame-connection",
	"tests/server/viewer-pick-session",
];
const earlierPinTests = ["tests/server/viewer-earlier-pins"];
const reviewScriptTests = ["tests/server/rendition-messages", "tests/server/viewer"];
const reviewScripts: ReadonlyMap<string, readonly string[]> = new Map([
	["src/protocol/viewer-comments.ts", reviewScriptTests],
	["src/browser/rendition-messages.ts", pickingTests],
	["src/browser/rendition-text.ts", ["tests/server/rendition-messages"]],
	["src/domain/review-text.ts", ["tests/export/static-html", "tests/server/viewer-comments.test.ts"]],
	["src/browser/viewer-quote.ts", reviewScriptTests],
	["src/browser/viewer-dom.ts", reviewScriptTests],
	["src/browser/rendition-review-bridge.ts", pickingTests],
	["src/browser/rendition-spotlight.ts", pickingTests],
	["src/browser/review-pin-geometry.ts", pickingTests],
	["src/browser/viewer-actions.ts", ["tests/server/viewer-actions"]],
	["src/browser/viewer-add-submission.ts", ["tests/server/viewer-add-submission"]],
	["src/browser/viewer-autosave.ts", ["tests/server/viewer-draft"]],
	["src/browser/viewer-draft.ts", ["tests/server/viewer-draft"]],
	["src/browser/viewer-comment-reply.ts", ["tests/server/viewer-comment-reply", ...earlierPinTests]],
	["src/browser/viewer-comments.ts", reviewScriptTests],
	["src/browser/viewer-comment-revision.ts", reviewScriptTests],
	["src/browser/viewer-feedback.ts", reviewScriptTests],
	["src/browser/viewer-feedback-controls.ts", reviewScriptTests],
	["src/browser/viewer-replies.ts", reviewScriptTests],
	["src/browser/viewer-earlier-pins.ts", earlierPinTests],
	["src/browser/viewer-earlier-pins-input.ts", earlierPinTests],
	["src/browser/viewer-earlier-pins-state.ts", earlierPinTests],
	["src/browser/viewer-element-picker.ts", pickingTests],
	["src/browser/viewer-frame-connection.ts", pickingTests],
	["src/browser/viewer-original-pin.ts", earlierPinTests],
	["src/browser/viewer-pairing.ts", ["tests/server/viewer-pairing"]],
	["src/browser/viewer-pick-session.ts", pickingTests],
	["src/browser/viewer-pin-chooser.ts", pickingTests],
	["src/browser/viewer-quote-chooser.ts", pickingTests],
	["src/browser/viewer-pin-pages.ts", pickingTests],
]);
const reviewSessionTests = [
	"tests/pi/authoring-runtime-private-draft",
	"tests/pi/native-authoring",
	"tests/server/viewer-comments.test.ts",
];
const exportTest = "tests/export/interactive-html";
const interactiveTests = ["tests/server/interactive-preview"];
const renderedExport = "tests/server/node-render-export";
const checkPreview = "tests/server/check-preview";
const imageTests = [checkPreview, "tests/server/node-check-images"];
const pageDataTests = ["tests/server/viewer-page-data", "tests/server/node-inert-preview", "tests/pi/native-authoring"];
const previewTests = [
	"tests/server/inert-preview",
	...interactiveTests,
	"tests/server/locked-inert-preview",
	"tests/server/node-inert-preview",
	"tests/server/published-inert-preview",
	"tests/server/node-locked-preview-proxy",
	"tests/server/node-locked-chromium-unavailable",
	"tests/server/gallery",
	"tests/server/viewer-comments.test.ts",
	"tests/service/static-previews",
	"tests/pi/authoring-runtime-open",
	"tests/pi/native-authoring",
	"tests/pi/artefact-tool",
];
const nativeDataTests = [
	"tests/pi/native-app-data-backup.test.ts",
	"tests/pi/native-app-data-grant.test.ts",
	"tests/pi/native-app-data-inspection.test.ts",
	"tests/pi/native-app-data-removal.test.ts",
];
const nativeTests = ["tests/pi/native-authoring.test.ts", ...nativeDataTests];
const dataStoreTests = ["tests/service/app-data-service", "tests/storage/sqlite-app-data"];
const backupTests = ["tests/pi/native-app-data-backup.test.ts", ...dataStoreTests];
const appDataTests = [
	...nativeTests,
	...dataStoreTests,
	"tests/pi/artefact-data-tool",
	"tests/pi/authoring-runtime-app-data-removal",
	"tests/pi/authoring-runtime-page-data",
	"tests/pi/authoring-runtime-published-content-usage",
	"tests/server/viewer-page-data",
];
const protectionTests = ["tests/storage/active-use", "tests/storage/retained-reference"];
const toolTests = ["tests/pi/artefact-tool", ...nativeTests];
const authoringTests = [
	"tests/pi/authoring-runtime",
	"tests/pi/session-status",
	"tests/pi/artefact-tool",
	...nativeTests,
	"tests/pi/native-catalogue",
	"tests/pi/capture-cleanup-command",
	"tests/pi/artefact-data-tool",
	"tests/pi/artefact-catalogue-command",
	"tests/service/binding-operation-read",
];
const shellBuild = "scripts/build-shell-assets.ts";
const journalTests = [
	"tests/service/document-annotations",
	"tests/storage/exact-review-drafts",
	"tests/storage/sqlite-reviews",
];
const cleanupTests = [
	"tests/pi/capture-cleanup-command",
	"tests/service/library-removal",
	"tests/storage/capture-cleanup",
	"tests/storage/publication-terminal-results",
	"tests/storage/sqlite-publications",
];
const copyTests = [
	"tests/pi/active-branch-binding-projection",
	"tests/pi/artefact-tool.test.ts",
	"tests/pi/authoring-runtime.test.ts",
	"tests/pi/authoring-runtime-copy",
	"tests/pi/authoring-runtime-list",
	"tests/pi/authoring-runtime-publication",
	"tests/pi/authoring-runtime-published-content-usage",
	"tests/pi/authoring-runtime-read",
	"tests/pi/authoring-runtime-reference",
	"tests/pi/authoring-runtime-unpublished-inheritance",
	"tests/pi/authoring-runtime-versions",
	"tests/pi/capture-cleanup-command",
	"tests/pi/native-catalogue",
	"tests/service/binding-operation-reads.test.ts",
	"tests/storage/capture-cleanup",
	"tests/storage/copy-attachment",
	"tests/storage/draft-copy",
	"tests/storage/publication-lock-order",
	"tests/storage/sqlite-publications",
];
const referenceAttachmentTests = [
	...copyTests,
	"tests/pi/authoring-runtime-app-data-removal",
	"tests/pi/authoring-runtime-checkout",
	"tests/pi/authoring-runtime-page-data",
	"tests/pi/authoring-runtime-private-draft",
	"tests/pi/authoring-runtime-published-inheritance",
	...nativeTests,
	"tests/storage/binding-checkout",
	"tests/storage/binding-predecessor",
	"tests/storage/draft-clone-admission",
	"tests/storage/reference-attachment",
];
const inheritanceTests = [
	"tests/pi/authoring-runtime.test.ts",
	"tests/pi/authoring-runtime-private-draft",
	"tests/pi/authoring-runtime-published-inheritance",
	"tests/pi/authoring-runtime-unpublished-inheritance",
	"tests/pi/capture-cleanup-command",
	"tests/pi/native-app-data-removal.test.ts",
	"tests/pi/native-authoring.test.ts",
];
const sharedModules: ReadonlyMap<string, readonly string[]> = new Map([
	[shellBuild, previewTests],
	["tests/pi/native-authoring-fixture.ts", nativeTests],
	["tests/pi/native-app-data-fixture.ts", nativeDataTests],
	["src/domain/app-data.ts", appDataTests],
	["src/domain/app-data-value.ts", appDataTests],
	["src/domain/app-data-backup.ts", backupTests],
	["src/storage/app-data-backup.ts", backupTests],
	["src/storage/app-data-store.ts", appDataTests],
	["src/service/app-data-service.ts", appDataTests],
	["src/pi/app-data.ts", appDataTests],
	["src/pi/artefact-catalogue-command.ts", ["tests/pi/native-catalogue", "tests/pi/artefact-catalogue-command"]],
	["src/pi/artefact-title.ts", ["tests/pi/native-authoring", "tests/pi/capture-cleanup-command"]],
	["src/domain/capture-cleanup.ts", cleanupTests],
	["src/storage/capture-cleanup.ts", cleanupTests],
	["src/domain/copy-attachment.ts", copyTests],
	["src/storage/copy-attachments.ts", copyTests],
	["src/domain/reference-attachment.ts", referenceAttachmentTests],
	["src/pi/binding-inheritance.ts", inheritanceTests],
	["src/service/library-removal.ts", cleanupTests],
	["src/pi/capture-cleanup.ts", ["tests/pi/capture-cleanup-command"]],
	["src/pi/capture-cleanup-command.ts", ["tests/pi/capture-cleanup-command"]],
	["src/pi/capture-cleanup-confirmation.ts", ["tests/pi/capture-cleanup-command"]],
	[
		"src/pi/artefact-configuration-command.ts",
		[
			...nativeTests,
			"tests/pi/native-catalogue",
			"tests/pi/artefact-catalogue-command",
			"tests/pi/capture-cleanup-command",
			"tests/pi/published-content-usage-command",
		],
	],
	[
		"src/domain/pin-placement.ts",
		[
			"tests/domain/annotation-resolution",
			"tests/export/rendition-targets",
			"tests/service/document-annotations",
			"tests/storage/sqlite-reviews",
		],
	],
	[
		"src/domain/exact-review-draft.ts",
		[
			...reviewSessionTests,
			"tests/domain/review-journal",
			"tests/server/private-review-form",
			"tests/server/node-private-review-form",
			"tests/server/viewer-comment-input",
			"tests/server/viewer-draft",
			"tests/service/document-annotations",
			"tests/storage/exact-review-drafts",
			"tests/storage/sqlite-reviews",
		],
	],
	["src/domain/review-reply.ts", ["tests/storage/sqlite-reviews", "tests/pi/native-authoring"]],
	["src/pi/exact-review-session.ts", reviewSessionTests],
	["src/pi/private-review-commands.ts", reviewSessionTests],
	[
		"src/service/document-annotations.ts",
		[...reviewSessionTests, "tests/server/private-review-form", "tests/service/document-annotations"],
	],
	[
		"src/server/private-review-form-view.ts",
		[
			"tests/server/private-review-form",
			"tests/server/node-private-review-form",
			"tests/server/viewer-comment-input",
			...reviewSessionTests,
		],
	],
	["src/server/viewer-comments.ts", ["tests/server/viewer-comments.test.ts", "tests/server/node-inert-preview"]],
	[
		"src/server/viewer-comments-view.ts",
		["tests/server/inert-preview.test.ts", "tests/server/viewer-comments.test.ts"],
	],
	["src/server/viewer-comment-input.ts", ["tests/server/viewer-comment-input", "tests/server/viewer-comments.test.ts"]],
	["src/server/original-pin.ts", ["tests/server/viewer-comments.test.ts", "tests/export/static-html"]],
	["src/export/original-quote-highlight.ts", ["tests/export/static-html", "tests/server/viewer-comments.test.ts"]],
	["src/server/rendition-review-bridge.ts", ["tests/server/inert-preview", "tests/server/rendition-messages"]],
	["src/browser/source-view.ts", ["tests/server/inert-preview"]],
	["src/browser/viewer-export.ts", ["tests/server/inert-preview"]],
	["src/server/viewer-export.ts", ["tests/server/node-inert-preview"]],
	["src/server/followed-version-opener.ts", ["tests/server/node-inert-preview"]],
	["src/browser/following-view.ts", ["tests/server/inert-preview"]],
	["src/browser/reading-position.ts", ["tests/browser/reading-position"]],
	["src/browser/following-bridge.ts", ["tests/browser/reading-position"]],
	["src/server/following.ts", ["tests/server/inert-preview", "tests/pi/authoring-runtime-open"]],
	["src/server/following-preview.ts", ["tests/server/inert-preview"]],
	["src/browser/interactive-view.ts", ["tests/server/inert-preview"]],
	["src/browser/interactive-bootstrap.ts", interactiveTests],
	["src/browser/page-data-api.ts", interactiveTests],
	["src/browser/page-data-view.ts", pageDataTests],
	["src/protocol/page-data-operation.ts", [...pageDataTests, ...interactiveTests]],
	["src/protocol/page-data.ts", [...pageDataTests, ...interactiveTests]],
	["src/server/viewer-page-data.ts", pageDataTests],
	["src/server/interactive-preview.ts", interactiveTests],
	["src/server/capture-preview.ts", [checkPreview]],
	["src/server/check-preview.ts", imageTests],
	["src/server/node-check-images.ts", imageTests],
	["src/server/node-preview-checks.ts", [checkPreview]],
	["src/server/managed-chromium.ts", [checkPreview, renderedExport]],
	["src/server/node-render-export.ts", [renderedExport]],
	["src/server/render-export.ts", [renderedExport]],
	["src/service/preview-checks.ts", ["tests/service/preview-checks", checkPreview, "tests/pi/authoring-runtime-open"]],
	["src/render/publication.ts", [...interactiveTests, exportTest]],
	["src/browser/interactive-export.ts", [exportTest]],
	["src/export/interactive-html.ts", [exportTest]],
	["src/export/interactive-modules.ts", [exportTest]],
	["src/server/inert-preview.ts", previewTests],
	["src/server/node-inert-preview.ts", previewTests],
	["src/domain/review-change.ts", ["tests/domain/review-journal", ...journalTests]],
	["src/storage/review-journals.ts", journalTests],
	[
		"tests/storage/review-queries.ts",
		["tests/pi/native-authoring", "tests/server/viewer-comments.test.ts", "tests/service/document-annotations"],
	],
	["src/storage/active-use-records.ts", protectionTests],
	["src/storage/reference-snapshot.ts", protectionTests],
	["src/storage/reference-protection.ts", protectionTests],
	["src/pi/artefact-tool.ts", toolTests],
	[
		"src/pi/artefact-tool-schema.ts",
		[...toolTests, "tests/pi/artefact-data-tool", "tests/pi/artefact-catalogue-command", "tests/pi/native-catalogue"],
	],
	[
		"src/pi/native-authoring.ts",
		[
			...nativeTests,
			"tests/pi/native-catalogue",
			"tests/pi/capture-cleanup-command",
			"tests/pi/authoring-runtime-open",
			"tests/pi/authoring-runtime-private-draft",
		],
	],
	["src/pi/authoring-runtime.ts", authoringTests],
	["src/pi/session-status.ts", ["tests/pi/session-status", "tests/pi/native-authoring.test.ts"]],
	[
		"tests/pi/authoring-runtime-recovery-cancellation-fixture.ts",
		["tests/pi/authoring-runtime-recovery-cancellation.test.ts", "tests/pi/authoring-runtime-recovery-pages.test.ts"],
	],
	[
		"src/service/library-service.ts",
		[
			"tests/pi/authoring-runtime-list",
			"tests/pi/authoring-runtime-published-content-usage",
			"tests/pi/artefact-tool.test.ts",
			"tests/pi/native-catalogue",
			"tests/pi/artefact-catalogue-command",
			"tests/pi/published-content-usage-command",
			"tests/storage/artefact-catalogue",
			"tests/storage/capture-cleanup",
			"tests/server/gallery",
		],
	],
	["src/service/authoring-service.ts", [...authoringTests, "tests/storage/capture-cleanup"]],
]);

const demonstration = /^scripts\/demos\/[^/]+\.(?:ts|html)$/u;

interface BrowserRuns {
	readonly smoke: readonly string[];
	readonly full: Suite;
}

export function browserRuns(browser: Suite, diff: string): BrowserRuns {
	if (browser === "all") {
		return { smoke: [], full: browser };
	}
	const changedTests = new Set(
		diff
			.split("\0")
			.filter((path) => path.startsWith("tests/"))
			.flatMap((path) => browserSpecs.get(path) ?? [path]),
	);
	const smoke = browser.filter((spec) => formSpecs.includes(spec) && !changedTests.has(spec));
	return { smoke, full: browser.filter((spec) => !smoke.includes(spec)) };
}

function moduleTests(inventory: readonly string[], path: string): string[] {
	return matchingTests(inventory, path.replace(/^src\//u, "tests/").replace(/\.ts$/u, ""));
}

function matchingTests(inventory: readonly string[], target: string): string[] {
	if (target.endsWith(".test.ts")) {
		return inventory.filter((file) => file === target);
	}
	const singular = target.replace(/s$/u, "");
	const prefixes = [singular, `${singular}s`];
	return inventory.filter((file) =>
		prefixes.some((prefix) => file === `${prefix}.test.ts` || file.startsWith(`${prefix}-`)),
	);
}

export function selectChecks(diff: string, inventory: readonly string[]): Checks {
	const tests = new Set<string>();
	const browser = new Set<string>();
	let allBrowser = false;
	let packed = false;

	// With --no-renames Git reports both paths, even if only the old path affects a suite.
	const fields = diff.split("\0");
	const demos = fields.some((path, index) => index % 2 === 1 && demonstration.test(path))
		? { demos: true as const }
		: {};
	const complete: Checks = { tests: "all", browser: "all", packed: true, ...demos };
	for (let index = 0; index < fields.length - 1; index += 2) {
		const status = fields[index];
		const path = fields[index + 1];
		if (path === undefined || path === "") {
			throw new Error("Missing path in the staged diff");
		}
		if (status !== "M" && status !== "A") {
			return complete;
		}
		if (/^(?:[^/]+\.md|docs\/.*\.md)$/u.test(path)) {
			continue;
		}
		if (demonstration.test(path)) {
			continue;
		}
		if (/^docs\/demos\/[^/]+\.(?:mp4|webp)$/u.test(path)) {
			tests.add("tests/package.test.ts");
			packed = true;
			continue;
		}
		if (/^src\/render\/(?:document|html|bounds)\.ts$/u.test(path)) {
			const renderer = inventory.filter((file) => file.startsWith("tests/render/"));
			const interactive = matchingTests(inventory, "tests/server/interactive-preview");
			if (renderer.length === 0 || interactive.length === 0) {
				return complete;
			}
			for (const file of [...renderer, ...interactive]) {
				tests.add(file);
			}
			browser.add("tests/browser/render-document.spec.ts");
			for (const spec of interactiveSpecs) {
				browser.add(spec);
			}
			packed = true;
			continue;
		}
		if (path === shellBuild) {
			if (!inventory.some((file) => file.startsWith("tests/render/"))) {
				return complete;
			}
			for (const file of inventory) {
				if (/^tests\/(?:browser|pi|render|server)\//u.test(file)) {
					tests.add(file);
				}
			}
			allBrowser = true;
			packed = true;
		}
		const specs = browserSpecs.get(path);
		for (const spec of specs ?? []) {
			browser.add(spec);
		}
		if (/^src\/server\/(?:viewer-view|viewer-theme|review-view)\.css$/u.test(path)) {
			packed = true;
			tests.add("tests/server/inert-preview.test.ts");
			for (const spec of path === "src/server/review-view.css" ? reviewSpecs : viewerSpecs) {
				browser.add(spec);
			}
			continue;
		}
		const reviewScript = reviewScripts.get(path);
		if (reviewScript || path.startsWith("src/browser/")) {
			packed = true;
		}
		if (reviewScript) {
			tests.add("tests/server/inert-preview.test.ts");
			for (const spec of reviewScriptSpecs.get(path) ?? reviewSpecs) {
				browser.add(spec);
			}
			browser.add("tests/browser/inert-preview.spec.ts");
		}
		const groups = reviewScript ?? sharedModules.get(path);
		if (groups) {
			for (const group of groups) {
				const owners = matchingTests(inventory, group);
				if (owners.length === 0) {
					return complete;
				}
				for (const file of owners) {
					tests.add(file);
				}
			}
			for (const file of moduleTests(inventory, path)) {
				tests.add(file);
			}
			continue;
		}
		if (path === "nix/checks.nix") {
			packed = true;
			continue;
		}
		if (
			path === ".githooks/pre-commit" ||
			path === "flake.nix" ||
			path === "nix/check-staged.sh" ||
			path === "scripts/check-staged.ts" ||
			path === "scripts/staged-checks.ts"
		) {
			tests.add("tests/scripts/staged-checks.test.ts");
			tests.add("tests/scripts/staged-files.test.ts");
			continue;
		}
		if (path === "tests/package/pi-workflow.mts" || path === "tests/package/pi-workflow-extension.ts") {
			browser.add(installed);
			continue;
		}
		if (path === "tests/package/workflow-handoff.ts") {
			for (const spec of [...reviewSpecs, following, installed]) {
				browser.add(spec);
			}
			continue;
		}
		if (path.startsWith("tests/package/")) {
			if (
				path === "tests/package/pi-host.mts" ||
				path === "tests/package/packed-consumer.ts" ||
				path.startsWith("tests/package/consumer/")
			) {
				browser.add(installed);
			}
			packed = true;
			continue;
		}
		if (path.startsWith("resources/skills/")) {
			packed = true;
			tests.add("tests/package.test.ts");
			continue;
		}
		const owner = path.replace(/\/__snapshots__\/(?<suite>[^/]+\.test\.ts)\.snap$/u, "/$<suite>");
		if (owner !== path && inventory.includes(owner)) {
			tests.add(owner);
			continue;
		}
		if (/^tests\/.*\.test\.ts$/u.test(path)) {
			tests.add(path);
			continue;
		}
		if (path === "tests/harness/browser-setup.ts" || path.startsWith("tests/browser/")) {
			if (specs !== undefined) {
				continue;
			}
			if (path.endsWith(".spec.ts")) {
				browser.add(path);
			} else {
				allBrowser = true;
			}
			continue;
		}
		if (/^tests\/storage\/.*-owner\.ts$/u.test(path)) {
			const prefix = path.replace(/(?:-detached)?-owner\.ts$/u, "");
			const owners = matchingTests(inventory, prefix);
			if (owners.length === 0) {
				return complete;
			}
			for (const file of owners) {
				tests.add(file);
			}
			continue;
		}
		if (/^tests\/(?:storage|domain|service)\/.*\.ts$/u.test(path)) {
			tests.add(path);
			continue;
		}
		if (/^src\/export\/(?:png|rendition-targets|static-html(?:-types)?|static-presentation)\.ts$/u.test(path)) {
			tests.add("tests/export/rendition-targets.test.ts");
			tests.add("tests/export/static-html.test.ts");
			tests.add("tests/server/inert-preview.test.ts");
			tests.add("tests/server/locked-inert-preview.test.ts");
			tests.add("tests/server/node-inert-preview.test.ts");
			tests.add("tests/server/published-inert-preview.test.ts");
			tests.add("tests/server/viewer-comments.test.ts");
			tests.add("tests/service/static-previews.test.ts");
			tests.add("tests/pi/authoring-runtime-open.test.ts");
			tests.add("tests/pi/native-authoring.test.ts");
			browser.add("tests/browser/inert-preview.spec.ts");
			browser.add("tests/browser/static-export.spec.ts");
			browser.add("tests/browser/inert-rendition.spec.ts");
			browser.add("tests/browser/locked-inert-preview.spec.ts");
			browser.add("tests/browser/previous-source.spec.ts");
			for (const spec of reviewSpecs) {
				browser.add(spec);
			}
			continue;
		}
		if (/^src\/browser\/.*\.ts$/u.test(path)) {
			tests.add(path);
			tests.add("tests/server/inert-preview.test.ts");
			allBrowser = true;
			continue;
		}
		if (path.startsWith("src/server/gallery")) {
			if (path.endsWith(".ts")) {
				tests.add(path);
			}
			tests.add("tests/server/gallery.test.ts");
			browser.add("tests/browser/gallery.spec.ts");
			if (path.endsWith(".css")) {
				packed = true;
				tests.add("src/server/local-approval-view.ts");
				browser.add("tests/browser/app-data-grant.spec.ts");
				browser.add("tests/browser/removal-approval.spec.ts");
				browser.add("tests/browser/standalone-removal.spec.ts");
			}
			continue;
		}
		if (/^src\/(?:server|render)\/.*\.ts$/u.test(path)) {
			tests.add(path);
			if (path === "src/server/darwin-owned-chromium.ts" || path === "src/server/chromium-group-observation.ts") {
				packed = true;
			}
			if (specs === undefined) {
				allBrowser = true;
			}
			continue;
		}
		if (
			/^src\/(?:domain\/stored-operation|storage\/(?:publication-(?:worker|thread|connection)|sqlite-[^/]+))\.ts$/u.test(
				path,
			)
		) {
			const database = inventory.filter((file) => file.startsWith("tests/storage/sqlite-"));
			if (database.length === 0) {
				return complete;
			}
			for (const file of database) {
				tests.add(file);
			}
			continue;
		}
		if (/^src\/(?:storage|domain)\/.*\.ts$/u.test(path)) {
			const direct = moduleTests(inventory, path);
			for (const file of direct.length > 0 ? direct : [path]) {
				tests.add(file);
			}
			if (
				/^src\/storage\/(?:app-data-backup-rename|fs-native-extensions\.d|filesystem|kernel-lock.*|native-integer|darwin-filesystem.*|capture-cleanup-birth-time|runtime-lease)\.ts$/u.test(
					path,
				)
			) {
				tests.add("tests/storage/kernel-lock.test.ts");
				tests.add("tests/storage/filesystem-native.test.ts");
				tests.add("tests/harness/native-abi.test.ts");
				packed = true;
			}
			continue;
		}
		if (path === "src/extension.ts") {
			tests.add(path);
			tests.add("tests/package.test.ts");
			for (const test of nativeTests) {
				tests.add(test);
			}
			packed = true;
			continue;
		}
		if (/^src\/pi\/.*\.ts$/u.test(path)) {
			tests.add(path);
			tests.add("tests/pi/native-authoring.test.ts");
			if (path.includes("saved-point")) {
				tests.add("tests/pi/linux-saved-point-io.test.ts");
				packed = true;
			}
			if (path.startsWith("src/pi/desktop-url-")) {
				packed = true;
			}
			if (specs === undefined && /review|catalogue|configuration|native-authoring/u.test(path)) {
				allBrowser = true;
			}
			continue;
		}
		if (/^src\/(?:service|config)\/.*\.ts$/u.test(path)) {
			tests.add(path);
			continue;
		}
		return complete;
	}
	return {
		tests: [...tests],
		browser: allBrowser ? "all" : [...browser],
		packed,
		...demos,
	};
}
