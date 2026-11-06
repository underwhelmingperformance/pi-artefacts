import { InputValidationError } from "./input-errors.ts";

declare const libraryBundleId: unique symbol;
export type LibraryBundleId = string & { readonly [libraryBundleId]: true };

function isLibraryBundleId(value: unknown): value is LibraryBundleId {
	return typeof value === "string" && /^[\da-f]{64}$/u.test(value);
}

/** Files-only capture inventory digest, not a request fingerprint or rendered-document digest. */
export function parseLibraryBundleId(value: unknown): LibraryBundleId {
	if (!isLibraryBundleId(value)) {
		throw new InputValidationError("Expected a lower-case SHA-256 library bundle identifier.");
	}
	return value;
}
