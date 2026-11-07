import assert from "node:assert/strict";
import { join } from "node:path";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { loadOfflineLibraries, OfflineLibraryAssetError } from "../../src/offline-libraries/catalogue.ts";

async function rejectedCatalogue(directory: string): Promise<OfflineLibraryAssetError> {
	try {
		await loadOfflineLibraries({ directory });
	} catch (error) {
		assert.ok(error instanceof OfflineLibraryAssetError);
		assert.ok(error.cause instanceof InputValidationError);
		return error;
	}
	throw new Error("Expected a FIFO asset to be rejected");
}

const [directory, relative] = process.argv.slice(2);
assert.ok(directory !== undefined && relative !== undefined);
const failure = await rejectedCatalogue(directory);
assert.equal(failure.path, join(directory, relative));
assert.equal(failure.cause.message, "Expected a nonempty regular packaged asset.");
console.log(JSON.stringify({ name: failure.name, path: failure.path, cause: failure.cause.name }));
