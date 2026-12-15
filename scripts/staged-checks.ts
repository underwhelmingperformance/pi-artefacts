type Suite = "all" | readonly string[];

interface Checks {
	readonly tests: Suite;
	readonly browser: Suite;
	readonly packed: boolean;
}

// Playwright forks the Pi terminals, so Vitest cannot trace imports from the specs to these modules.
const reviewCommand = "tests/browser/private-review-command.spec.ts";
const reviewLifecycle = "tests/browser/private-review-lifecycle.spec.ts";
const reviewForm = ["tests/browser/private-review-form.spec.ts", reviewLifecycle];
const reviewSpecs = [...reviewForm, reviewCommand];
const reviewSessions = [reviewLifecycle, reviewCommand];
const configurationSpecs = [
	"tests/browser/gallery.spec.ts",
	"tests/browser/app-data-grant.spec.ts",
	"tests/browser/standalone-removal.spec.ts",
];
const nativeAuthoringSpecs = [...configurationSpecs, reviewCommand];

const browserSpecs: ReadonlyMap<string, readonly string[]> = new Map([
	["src/extension.ts", ["tests/browser/standalone-removal.spec.ts", reviewCommand]],
	["src/service/static-previews.ts", ["tests/browser/gallery.spec.ts", ...reviewSessions]],
	["src/pi/artefact-gallery-command.ts", ["tests/browser/gallery.spec.ts"]],
	["src/pi/artefact-configuration-command.ts", configurationSpecs],
	["src/pi/native-authoring.ts", nativeAuthoringSpecs],
	["src/pi/native-review-draft-command.ts", reviewSessions],
	["src/pi/native-viewer-review.ts", reviewSpecs],
	["src/pi/exact-review-session.ts", reviewSessions],
	["src/pi/private-review-commands.ts", reviewSessions],
	["src/pi/review-saved-points.ts", reviewSessions],
	["tests/browser/private-review-terminal.ts", reviewSpecs],
	["tests/browser/private-review-fixture.ts", reviewSpecs],
	["tests/browser/private-review-form-terminal.ts", reviewForm],
	["tests/browser/private-review-command-terminal.ts", [reviewCommand]],
]);

const protectionTests = ["tests/storage/active-use", "tests/storage/retained-reference"];
const authoringTests = [
	"tests/pi/authoring-runtime",
	"tests/pi/artefact-tool",
	"tests/pi/native-authoring",
	"tests/pi/native-catalogue",
	"tests/pi/capture-cleanup-command",
	"tests/pi/artefact-data-tool",
	"tests/pi/artefact-catalogue-command",
	"tests/service/binding-operation-read",
];
const sharedModules: ReadonlyMap<string, readonly string[]> = new Map([
	["src/storage/active-use-records.ts", protectionTests],
	["src/storage/reference-snapshot.ts", protectionTests],
	["src/storage/reference-protection.ts", protectionTests],
	["src/pi/authoring-runtime.ts", authoringTests],
	["src/service/authoring-service.ts", [...authoringTests, "tests/storage/capture-cleanup"]],
]);

const complete: Checks = { tests: "all", browser: "all", packed: true };

function moduleTests(inventory: readonly string[], path: string): string[] {
	return matchingTests(inventory, path.replace(/^src\//u, "tests/").replace(/\.ts$/u, ""));
}

function matchingTests(inventory: readonly string[], target: string): string[] {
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
		const specs = browserSpecs.get(path);
		for (const spec of specs ?? []) {
			browser.add(spec);
		}
		const groups = sharedModules.get(path);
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
		if (path === "scripts/check-staged.ts" || path === "scripts/staged-checks.ts") {
			tests.add("tests/scripts/staged-checks.test.ts");
			tests.add("tests/scripts/staged-files.test.ts");
			continue;
		}
		if (path.startsWith("tests/package/")) {
			packed = true;
			continue;
		}
		if (path.startsWith("resources/skills/")) {
			packed = true;
			tests.add("tests/package.test.ts");
			continue;
		}
		if (/^tests\/.*\.test\.ts$/u.test(path)) {
			tests.add(path);
			continue;
		}
		if (path.startsWith("tests/browser/")) {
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
		if (/^src\/export\/(?:inline-style|png|rendition-targets|static-html(?:-types)?)\.ts$/u.test(path)) {
			tests.add("tests/export/inline-style.test.ts");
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
			browser.add("tests/browser/inert-rendition.spec.ts");
			browser.add("tests/browser/locked-inert-preview.spec.ts");
			browser.add("tests/browser/previous-source.spec.ts");
			for (const spec of reviewSpecs) {
				browser.add(spec);
			}
			continue;
		}
		if (/^src\/browser\/.*\.ts$/u.test(path)) {
			packed = true;
			tests.add(path);
			tests.add("tests/server/inert-preview.test.ts");
			if (/^src\/browser\/viewer-(?:add-submission|pairing|earlier-pins.*)\.ts$/u.test(path)) {
				for (const spec of reviewSpecs) {
					browser.add(spec);
				}
				browser.add("tests/browser/inert-preview.spec.ts");
				continue;
			}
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
			allBrowser = true;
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
			tests.add("tests/pi/native-authoring.test.ts");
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
	return { tests: [...tests], browser: allBrowser ? "all" : [...browser], packed };
}
