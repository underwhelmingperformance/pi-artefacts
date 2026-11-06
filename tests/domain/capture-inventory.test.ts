import { describe, expect, it } from "vitest";

import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";

const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const files = [
	{ path: "café", bytes: 0, sha256: emptyHash },
	{ path: "Assets/file", bytes: 0, sha256: emptyHash },
];

describe(parseCaptureInventory, () => {
	it("uses a deterministic domain-separated inventory digest", () => {
		const expected = {
			files: [files[1], files[0]],
			totalBytes: 0,
			digest: "0550f64b8804dd09684ac7a044f6b2da2883b061cd202353ae2ec4bb5108fca9",
		};
		expect(parseCaptureInventory(files)).toStrictEqual(expected);
		expect(parseCaptureInventory(files.toReversed())).toStrictEqual(expected);
	});

	it.each(
		[
			[],
			[{ path: "./file", bytes: 0, sha256: emptyHash }],
			[{ path: "file", bytes: -1, sha256: emptyHash }],
			[{ path: "file", bytes: 0, sha256: "bad" }],
			[files[0], files[0]],
			[
				{ path: "dir", bytes: 0, sha256: emptyHash },
				{ path: "dir/file", bytes: 0, sha256: emptyHash },
			],
			[
				{ path: "dir/file", bytes: 0, sha256: emptyHash },
				{ path: "dir", bytes: 0, sha256: emptyHash },
			],
		].map((value) => ({ value })),
	)("rejects malformed inventory $value", ({ value }) => {
		expect(() => parseCaptureInventory(value)).toThrow(InputValidationError);
	});

	it("bounds aggregate sizes and file counts", () => {
		expect(() => parseCaptureInventory(files, { files: 1, versionBytes: 1 })).toThrow(InputLimitError);
		expect(() =>
			parseCaptureInventory([{ path: "file", bytes: 2, sha256: emptyHash }], { files: 1, versionBytes: 1 }),
		).toThrow(InputLimitError);
	});

	it("does not conflate case or Unicode form", () => {
		const digests = ["café", "cafe\u0301", "CAFÉ"].map(
			(path) => parseCaptureInventory([{ path, bytes: 0, sha256: emptyHash }]).digest,
		);
		expect({ distinct: new Set(digests).size }).toStrictEqual({ distinct: 3 });
	});
});
