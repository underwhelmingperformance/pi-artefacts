import { strict as assert } from "node:assert";
import { realpath } from "node:fs/promises";

import { nodePiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import { pinPiSavedPointFile } from "../../src/pi/saved-point.ts";
import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { UnsupportedFilesystemError } from "../../src/storage/errors.ts";

if (process.platform === "linux") {
	const path = await realpath(import.meta.filename);
	const unsupported = (error: unknown): boolean =>
		error instanceof UnsupportedFilesystemError &&
		error.path === path &&
		error.platform === "linux" &&
		error.filesystem === "unknown" &&
		hasFileErrorCode(error.cause, "ERR_DLOPEN_DISABLED");
	assert.throws(() => pinPiSavedPointFile(path, nodePiSavedPointIo), {
		name: "PiSavedPointError",
		kind: "unsupported-filesystem",
	});
	await assert.rejects(nodePiSavedPointIo.inspect(path), unsupported);
}
