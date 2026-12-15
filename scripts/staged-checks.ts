type Suite = "all" | readonly string[];

interface Checks {
	readonly tests: Suite;
	readonly browser: Suite;
	readonly packed: boolean;
}

// Playwright forks the Pi terminals, so Vitest cannot trace imports from the specs to these modules.
export const terminalSpecs: ReadonlyMap<string, string> = new Map([
	["tests/browser/private-review-form-terminal.ts", "tests/browser/private-review-form.spec.ts"],
	["tests/browser/private-review-command-terminal.ts", "tests/browser/private-review-command.spec.ts"],
]);

const complete: Checks = { tests: "all", browser: "all", packed: true };

export function selectChecks(diff: string): Checks {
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
			const terminalSpec = terminalSpecs.get(path);
			if (terminalSpec !== undefined) {
				browser.add(terminalSpec);
			} else if (path.endsWith(".spec.ts")) {
				browser.add(path);
			} else {
				allBrowser = true;
			}
			continue;
		}
		if (/^src\/browser\/.*\.ts$/u.test(path)) {
			packed = true;
			tests.add(path);
			tests.add("tests/server/inert-preview.test.ts");
			if (/^src\/browser\/viewer-(?:add-submission|pairing|earlier-pins.*)\.ts$/u.test(path)) {
				browser.add("private-review-form.spec.ts");
				browser.add("private-review-command.spec.ts");
				browser.add("inert-preview.spec.ts");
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
			browser.add("gallery.spec.ts");
			if (path.endsWith(".css")) {
				packed = true;
				tests.add("src/server/local-approval-view.ts");
				browser.add("app-data-grant.spec.ts");
				browser.add("removal-approval.spec.ts");
				browser.add("standalone-removal.spec.ts");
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
		if (/^src\/storage\/.*\.ts$/u.test(path)) {
			tests.add(path);
			if (/^src\/storage\/(?:publication-(?:worker|thread|connection)|sqlite-publications)\.ts$/u.test(path)) {
				tests.add("tests/storage/sqlite-publications.test.ts");
				packed = true;
			}
			if (
				/\/(?:app-data-backup-rename|fs-native-extensions\.d|filesystem|kernel-lock.*|native-integer|darwin-filesystem.*|capture-cleanup-birth-time|runtime-lease)\.ts$/u.test(
					path,
				)
			) {
				packed = true;
			}
			tests.add("tests/storage/kernel-lock.test.ts");
			tests.add("tests/storage/filesystem-native.test.ts");
			tests.add("tests/harness/native-abi.test.ts");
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
			if (/review|catalogue|configuration|native-authoring|authoring-runtime/u.test(path)) {
				allBrowser = true;
			}
			continue;
		}
		if (/^src\/(?:domain|service|config)\/.*\.ts$/u.test(path)) {
			tests.add(path);
			continue;
		}
		return complete;
	}
	return { tests: [...tests], browser: allBrowser ? "all" : [...browser], packed };
}
