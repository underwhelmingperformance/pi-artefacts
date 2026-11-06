import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import type { CaptureInventory } from "../domain/capture-inventory.ts";
import { fixedDataFields } from "../domain/input-errors.ts";
import type { LibraryBundleId } from "../domain/library-bundle.ts";
import type { FileInputLimits } from "../domain/owned-files.ts";
import { errorCause } from "./errors.ts";

export class LibraryBundleEvidenceError extends Error {
	override readonly name = "LibraryBundleEvidenceError";
	readonly kind: "missing" | "unsealed" | "corrupt" | "mismatch";
	readonly path: string;
	constructor(kind: LibraryBundleEvidenceError["kind"], path: string, cause?: Readonly<Error>) {
		super("Library bundle evidence is missing, invalid or conflicting", cause ? { cause } : undefined);
		this.kind = kind;
		this.path = path;
	}
}

export function decodeLibraryBundleDescriptor(
	value: unknown,
	id: LibraryBundleId,
	path: string,
	limits: FileInputLimits,
): CaptureInventory {
	try {
		const fields = fixedDataFields(value, [["schemaVersion", "files", "totalBytes", "digest"]]);
		const inventory = parseCaptureInventory(fields.get("files"), limits);
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("totalBytes") !== inventory.totalBytes ||
			fields.get("digest") !== inventory.digest
		) {
			throw new LibraryBundleEvidenceError("corrupt", path);
		}
		if (inventory.digest !== id) {
			throw new LibraryBundleEvidenceError("mismatch", path);
		}
		return inventory;
	} catch (error) {
		if (error instanceof LibraryBundleEvidenceError) {
			throw error;
		}
		throw new LibraryBundleEvidenceError("corrupt", path, errorCause(error));
	}
}
