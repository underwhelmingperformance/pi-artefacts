import { Buffer } from "node:buffer";

import { InputLimitError, InputValidationError, requireWellFormedText, validateInput } from "./input-errors.ts";

// Apply these ceilings before splitting: 1023 UTF-16
// code units / UTF-8 bytes, 64 components (even discarded ones), 255 bytes per
// component. The byte ceilings leave room for macOS's path terminator and fit
// Linux's component limit; the depth ceiling bounds accumulated ancestor prefixes.
export const FILE_PATH_LIMITS = Object.freeze({
	characters: 1023,
	bytes: 1023,
	components: 64,
	componentBytes: 255,
});

function checkPathBounds(path: string): void {
	if (path.length > FILE_PATH_LIMITS.characters) {
		throw new InputLimitError("pathCharacters", FILE_PATH_LIMITS.characters, path.length);
	}
	const bytes = Buffer.byteLength(path, "utf8");
	if (bytes > FILE_PATH_LIMITS.bytes) {
		throw new InputLimitError("pathBytes", FILE_PATH_LIMITS.bytes, bytes);
	}
	let components = 1;
	let start = 0;
	for (let index = 0; index <= path.length; index += 1) {
		if (index === path.length || path[index] === "/") {
			const componentBytes = Buffer.byteLength(path.slice(start, index), "utf8");
			if (componentBytes > FILE_PATH_LIMITS.componentBytes) {
				throw new InputLimitError("pathComponentBytes", FILE_PATH_LIMITS.componentBytes, componentBytes);
			}
			if (index < path.length) {
				components += 1;
			}
			start = index + 1;
		}
	}
	if (components > FILE_PATH_LIMITS.components) {
		throw new InputLimitError("pathComponents", FILE_PATH_LIMITS.components, components);
	}
}

export function normaliseFilePath(value: unknown): string {
	return validateInput(() => {
		if (typeof value !== "string") {
			throw new InputValidationError("Expected a file path.");
		}
		checkPathBounds(value);
		const path = requireWellFormedText(value);
		if (
			!path ||
			path.startsWith("/") ||
			path.endsWith("/") ||
			path.includes("\\") ||
			/^[a-z]:\//iu.test(path) ||
			Array.from(path, (character) => character.codePointAt(0) ?? 0).some((code) => code < 32)
		) {
			throw new InputValidationError("Expected a safe relative file path.");
		}
		const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
		if (segments.length === 0 || segments.includes("..")) {
			throw new InputValidationError("Expected non-traversing path segments.");
		}
		return segments.join("/");
	});
}
