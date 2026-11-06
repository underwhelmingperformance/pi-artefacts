import { describe, expect, it, vi } from "vitest";

import { DEFAULT_CANONICAL_INPUT_LIMITS, fingerprintOperation } from "../../src/domain/fingerprint.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";

const file = { path: "x", content: { kind: "utf8", text: "" } };
const fileLimits = { files: 1, versionBytes: 1 };
const boundaries = [
	{
		name: "file entry",
		keys: ["path", "content"],
		admit: (value: unknown): unknown => new OwnedFiles([value], fileLimits),
	},
	{
		name: "utf8 content",
		keys: ["kind", "text"],
		admit: (value: unknown): unknown => new OwnedFiles([{ path: "x", content: value }], fileLimits),
	},
	{
		name: "bytes content",
		keys: ["kind", "data"],
		admit: (value: unknown): unknown => new OwnedFiles([{ path: "x", content: value }], fileLimits),
	},
	{
		name: "file limits",
		keys: ["files", "versionBytes"],
		admit: (value: unknown): unknown => new OwnedFiles([file], value),
	},
	{
		name: "canonical limits",
		keys: Object.keys(DEFAULT_CANONICAL_INPUT_LIMITS),
		admit: (value: unknown): unknown => fingerprintOperation("m", 0, undefined, value),
	},
];

function observeRejection(
	record: Readonly<Record<string | symbol, unknown>>,
	admit: (value: unknown) => unknown,
): { readonly error: unknown; readonly descriptors: readonly PropertyKey[]; readonly unicode: readonly string[] } {
	const descriptors: PropertyKey[] = [];
	const unicode: string[] = [];
	const recordKeys = new Set(Object.keys(record));
	const inspection = vi.spyOn(String.prototype, "isWellFormed");
	const input = new Proxy(record, {
		getOwnPropertyDescriptor: (target, key) => {
			descriptors.push(key);
			return Reflect.getOwnPropertyDescriptor(target, key);
		},
	});
	let rejection: unknown = undefined;
	try {
		admit(input);
	} catch (error) {
		rejection = error;
	} finally {
		for (const key of inspection.mock.contexts) {
			if (typeof key === "string" && recordKeys.has(key)) {
				unicode.push(key);
			}
		}
		inspection.mockRestore();
	}
	return { error: rejection, descriptors, unicode };
}

describe.each(boundaries)("fixed-shape admission: $name", ({ keys, admit }) => {
	it.each(["xxxx", "canonicalOther", "unexpected", "x".repeat(4096), "\uD800", Symbol("unexpected")])(
		"rejects unexpected keys before descriptor or Unicode inspection (%#)",
		(key) => {
			const record = Object.fromEntries([key, ...keys.slice(1)].map((name) => [name, 0]));
			expect(observeRejection(record, admit)).toStrictEqual({
				error: new InputValidationError("Unexpected or missing input fields."),
				descriptors: [],
				unicode: [],
			});
		},
	);

	it.each([0, 32])("rejects invalid field counts before descriptor or Unicode inspection (%i)", (count) => {
		const record = Object.fromEntries(Array.from({ length: count }, (_, index) => [`field${index}`, 0]));
		expect(observeRejection(record, admit)).toStrictEqual({
			error: new InputValidationError("Unexpected or missing input fields."),
			descriptors: [],
			unicode: [],
		});
	});
});
