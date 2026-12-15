import { createHash } from "node:crypto";

import { normaliseFilePath } from "./file-path.ts";
import { arrayValues, fixedDataFields, InputLimitError, InputValidationError, validateInput } from "./input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS, parseFileInputLimits } from "./owned-files.ts";
import type { CapturedFileInfo } from "./owned-files.ts";

export interface CaptureInventory {
	readonly files: readonly CapturedFileInfo[];
	readonly totalBytes: number;
	readonly digest: string;
}

export function compareCapturePaths(
	first: Pick<CapturedFileInfo, "path">,
	second: Pick<CapturedFileInfo, "path">,
): number {
	return first.path < second.path ? -1 : Number(first.path > second.path);
}

export function parseCaptureInventory(
	value: unknown,
	limitsInput: unknown = DEFAULT_FILE_INPUT_LIMITS,
): CaptureInventory {
	return validateInput(() => {
		const limits = parseFileInputLimits(limitsInput);
		const entries = arrayValues(value, limits.files);
		if (entries.length === 0) {
			throw new InputValidationError("Expected at least one captured file.");
		}
		const paths = new Set<string>();
		const directories = new Set<string>();
		let totalBytes = 0;
		const files = entries
			.map((entry) => {
				const fields = fixedDataFields(entry, [["path", "bytes", "sha256"]]);
				const path = normaliseFilePath(fields.get("path"));
				if (path !== fields.get("path") || paths.has(path) || directories.has(path)) {
					throw new InputValidationError("Expected distinct canonical capture paths.");
				}
				const segments = path.split("/");
				segments.pop();
				let ancestor = "";
				for (const segment of segments) {
					ancestor = ancestor ? `${ancestor}/${segment}` : segment;
					if (paths.has(ancestor)) {
						throw new InputValidationError("A captured file is also a directory.");
					}
					directories.add(ancestor);
				}
				paths.add(path);
				const bytes = fields.get("bytes");
				const sha256 = fields.get("sha256");
				if (
					typeof bytes !== "number" ||
					!Number.isSafeInteger(bytes) ||
					bytes < 0 ||
					typeof sha256 !== "string" ||
					!/^[\da-f]{64}$/u.test(sha256)
				) {
					throw new InputValidationError("Invalid captured file size or digest.");
				}
				if (bytes > limits.versionBytes - totalBytes) {
					throw new InputLimitError("versionBytes", limits.versionBytes, totalBytes + bytes);
				}
				totalBytes += bytes;
				return { path, bytes, sha256 };
			})
			.toSorted(compareCapturePaths);
		// UTF-16 path order and JSON tuples preserve logical case and Unicode form without delimiter ambiguity.
		const canonical = JSON.stringify(files.map(({ path, bytes, sha256 }) => [path, bytes, sha256]));
		const digest = createHash("sha256").update("pi-artefacts:capture-inventory:v1\0").update(canonical).digest("hex");
		return { files, totalBytes, digest };
	});
}
