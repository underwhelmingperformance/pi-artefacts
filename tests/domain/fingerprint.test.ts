import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { CanonicalValue } from "../../src/domain/fingerprint.ts";
import { DEFAULT_CANONICAL_INPUT_LIMITS, fingerprintOperation } from "../../src/domain/fingerprint.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import type { CapturedFileInfo } from "../../src/domain/owned-files.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";

const parsedNull: unknown = JSON.parse("null");
if (parsedNull !== null) {
	throw new Error("Expected JSON null");
}
const nullValue = parsedNull;
const sparse: unknown[] = [];
sparse.length = 1;

const semantic = { bindingId: "binding", expectedBindingGeneration: "generation", base_version: 1, title: " Title " };

function files(reverse = false, bytes = false): OwnedFiles {
	const entries = [
		{
			path: "./a",
			content: bytes ? { kind: "bytes", data: new TextEncoder().encode("é") } : { kind: "utf8", text: "é" },
		},
		{ path: "b", content: { kind: "utf8", text: "second" } },
	];
	return new OwnedFiles(reverse ? entries.toReversed() : entries);
}

function unbrandedFiles(kind: "forged prototype" | "proxy", getInventory: () => readonly CapturedFileInfo[]): unknown {
	const unbranded: unknown =
		kind === "proxy"
			? new Proxy(files(), { get: getInventory })
			: Object.create(OwnedFiles.prototype, { inventory: { get: getInventory } });
	return unbranded;
}

function captureLimit(action: () => unknown): InputLimitError {
	try {
		action();
	} catch (error) {
		if (error instanceof InputLimitError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected limit rejection");
}

describe(fingerprintOperation, () => {
	it("bounds repeated shared descendants by actual emitted bytes", () => {
		let input: CanonicalValue = "x";
		for (let level = 0; level < 12; level += 1) {
			input = { a: input, b: input };
		}
		expect(() =>
			fingerprintOperation("m", input, undefined, {
				...DEFAULT_CANONICAL_INPUT_LIMITS,
				canonicalBytes: 1024,
			}),
		).toThrow(InputLimitError);
	});

	it("charges repeated descendants against the traversal budget", () => {
		const child = [1, 2];
		expect(
			captureLimit(() =>
				fingerprintOperation("m", [child, child, child], undefined, {
					...DEFAULT_CANONICAL_INPUT_LIMITS,
					canonicalNodes: 12,
				}),
			),
		).toStrictEqual(new InputLimitError("canonicalNodes", 12, 13));
	});

	it("rejects excessive nesting with a typed error rather than stack overflow", () => {
		let input: CanonicalValue = 0;
		for (let level = 0; level < 65; level += 1) {
			input = [input];
		}
		expect(captureLimit(() => fingerprintOperation("m", input))).toStrictEqual(
			new InputLimitError("canonicalDepth", 64, 65),
		);
	});

	it.each([
		["text", "m", "\u0000".repeat(26)],
		["key", "m", { ["\u0000".repeat(26)]: 1 }],
		["method", "\u0000".repeat(26), 1],
		["multibyte text", "m", "é".repeat(13)],
		["multibyte key", "m", { ["é".repeat(13)]: 1 }],
	] as const)("bounds %s before JSON escaping", (_location, method, input) => {
		expect(
			captureLimit(() =>
				fingerprintOperation(method, input, undefined, {
					...DEFAULT_CANONICAL_INPUT_LIMITS,
					canonicalStringBytes: 45,
				}),
			),
		).toStrictEqual(new InputLimitError("canonicalStringBytes", 45, 49));
	});

	it.each([
		["text", "\u0000".repeat(20)],
		["key", { ["\u0000".repeat(20)]: 1 }],
	] as const)("counts escaped %s bytes before encoding", (_location, input) => {
		expect(() =>
			fingerprintOperation("m", input, undefined, {
				...DEFAULT_CANONICAL_INPUT_LIMITS,
				canonicalBytes: 100,
			}),
		).toThrow(InputLimitError);
	});

	it("accepts exact encoding, traversal, depth and string budgets without changing canonical bytes", () => {
		const text = '\u0000\b\t\n\f\r"\\é😀';
		const input = { [text]: [nullValue, text], omitted: undefined };
		const encoded = JSON.stringify({
			input: { [text]: [nullValue, text] },
			method: "m",
			version: "pi-artefacts:operation:v1",
		});
		const limits = {
			canonicalBytes: Buffer.byteLength(encoded),
			canonicalNodes: 13,
			canonicalDepth: 4,
			canonicalStringBytes: Buffer.byteLength(`filesinputmethodversion${text}omitted${text}mpi-artefacts:operation:v1`),
		};
		expect(fingerprintOperation("m", input, undefined, limits)).toStrictEqual(
			createHash("sha256").update(encoded).digest("hex"),
		);
		for (const limit of ["canonicalBytes", "canonicalNodes", "canonicalDepth", "canonicalStringBytes"] as const) {
			expect(
				captureLimit(() => fingerprintOperation("m", input, undefined, { ...limits, [limit]: limits[limit] - 1 })),
			).toStrictEqual(new InputLimitError(limit, limits[limit] - 1, limits[limit]));
		}
	});

	it("charges repeated omitted keys against the semantic text traversal budget", () => {
		const child = { ["x".repeat(64)]: undefined };
		expect(
			captureLimit(() =>
				fingerprintOperation("m", [child, child], undefined, {
					...DEFAULT_CANONICAL_INPUT_LIMITS,
					canonicalStringBytes: 128,
				}),
			),
		).toStrictEqual(new InputLimitError("canonicalStringBytes", 128, 151));
	});

	it.each([
		["array", Array.from({ length: 20 }, () => 1)],
		["record", Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`key${index}`, undefined]))],
	] as const)("bounds shallow %s inspection, including omitted keys", (_location, input) => {
		expect(
			captureLimit(() =>
				fingerprintOperation("m", input, undefined, {
					...DEFAULT_CANONICAL_INPUT_LIMITS,
					canonicalNodes: 12,
				}),
			),
		).toStrictEqual(new InputLimitError("canonicalNodes", 12, 26));
	});

	it.each([
		{ ...DEFAULT_CANONICAL_INPUT_LIMITS, canonicalDepth: 0 },
		{ ...DEFAULT_CANONICAL_INPUT_LIMITS, canonicalBytes: 1.5 },
		{ ...DEFAULT_CANONICAL_INPUT_LIMITS, canonicalNodes: Infinity },
		{ ...DEFAULT_CANONICAL_INPUT_LIMITS, canonicalStringBytes: "1" },
		{ ...DEFAULT_CANONICAL_INPUT_LIMITS, canonicalDepth: 65 },
		{ ...DEFAULT_CANONICAL_INPUT_LIMITS, extra: 1 },
		{},
	])("rejects invalid or loosened canonical budgets %j", (limits) => {
		expect(() => fingerprintOperation("m", 1, undefined, limits)).toThrow(InputValidationError);
	});

	it("preserves shared graph equality and literal JSON null", () => {
		const shared = { value: nullValue };
		expect(fingerprintOperation("m", [shared, shared])).toStrictEqual(
			fingerprintOperation("m", [{ value: nullValue }, { value: nullValue }]),
		);
	});

	it("pins the version-tagged canonical encoding", () => {
		expect({ digest: fingerprintOperation("publish", { title: "x", base_version: undefined }) }).toStrictEqual({
			digest: "8edf087d52fac6d1384063fcc97059ee0c1f924071ff5c665d413e7c159c5ccb",
		});
	});

	it("sorts unordered inventories and object keys and omits undefined fields", () => {
		const first = fingerprintOperation(
			"publish",
			{ ...semantic, optional: undefined, nested: { omitted: undefined, value: 1 } },
			files(),
		);
		const second = fingerprintOperation(
			"publish",
			{
				nested: { value: 1 },
				title: " Title ",
				base_version: 1,
				expectedBindingGeneration: "generation",
				bindingId: "binding",
			},
			files(true, true),
		);
		expect(first).toStrictEqual(second);
	});

	it.each([
		["create", semantic],
		["publish", { ...semantic, base_version: 2 }],
		["publish", { ...semantic, base_version: undefined }],
		["publish", { ...semantic, expectedBindingGeneration: "other" }],
		["publish", { ...semantic, title: "Title" }],
		["publish", { ...semantic, signal: "semantic field" }],
	] as const)("distinguishes method/semantic changes %s %j", (method, input) => {
		expect(fingerprintOperation(method, input, files())).not.toBe(fingerprintOperation("publish", semantic, files()));
	});

	it("distinguishes bytes, paths, file presence and meaningful array order", () => {
		const original = fingerprintOperation("publish", semantic, files());
		expect(
			fingerprintOperation(
				"publish",
				semantic,
				new OwnedFiles([
					{ path: "a", content: { kind: "utf8", text: "è" } },
					{ path: "b", content: { kind: "utf8", text: "second" } },
				]),
			),
		).not.toBe(original);
		expect(
			fingerprintOperation(
				"publish",
				semantic,
				new OwnedFiles([
					{ path: "c", content: { kind: "utf8", text: "é" } },
					{ path: "b", content: { kind: "utf8", text: "second" } },
				]),
			),
		).not.toBe(original);
		expect(fingerprintOperation("publish", semantic)).not.toBe(original);
		expect(fingerprintOperation("method", { list: [1, 2] })).not.toBe(fingerprintOperation("method", { list: [2, 1] }));
		expect(fingerprintOperation("method", { value: nullValue })).not.toBe(fingerprintOperation("method", {}));
	});

	it("fingerprints captured bytes without invoking overridden inventory getters", () => {
		let inventoryReads = 0;
		class HiddenInventory extends OwnedFiles {
			override get inventory(): readonly CapturedFileInfo[] {
				inventoryReads += 1;
				return [];
			}
		}
		const firstInput = [{ path: "a", content: { kind: "bytes", data: new Uint8Array([1]) } }];
		const secondInput = [{ path: "a", content: { kind: "bytes", data: new Uint8Array([2]) } }];
		const first = new HiddenInventory(firstInput);
		const second = new HiddenInventory(secondInput);
		const firstDigest = fingerprintOperation("publish", semantic, first);
		const secondDigest = fingerprintOperation("publish", semantic, second);
		expect({
			firstDigest,
			secondDigest,
			differ: firstDigest !== secondDigest,
			inventoryReads,
		}).toStrictEqual({
			firstDigest: fingerprintOperation("publish", semantic, new OwnedFiles(firstInput)),
			secondDigest: fingerprintOperation("publish", semantic, new OwnedFiles(secondInput)),
			differ: true,
			inventoryReads: 0,
		});
	});

	it.each(["forged prototype", "proxy"] as const)("rejects owned files without the private brand (%s)", (kind) => {
		let inventoryReads = 0;
		const getInventory = (): readonly CapturedFileInfo[] => {
			inventoryReads += 1;
			return [];
		};
		const unbranded = unbrandedFiles(kind, getInventory);
		expect(() => {
			Reflect.apply(fingerprintOperation, undefined, ["publish", semantic, unbranded]);
		}).toThrow(InputValidationError);
		expect({ inventoryReads }).toStrictEqual({ inventoryReads: 0 });
	});

	it("retains arbitrary semantic keys rather than stripping adapter concerns", () => {
		expect(fingerprintOperation("method", { signal: "a" })).not.toBe(fingerprintOperation("method", { signal: "b" }));
		expect(fingerprintOperation("method", { ["__proto__"]: { value: 1 } })).not.toBe(
			fingerprintOperation("method", {}),
		);
	});

	it.each([
		new Date(),
		new Map(),
		new Set(),
		new Uint8Array([1]),
		() => {},
		new AbortController().signal,
		Infinity,
		NaN,
		1n,
		Symbol("x"),
		undefined,
		[undefined],
		sparse,
		{
			get title(): never {
				throw new Error("Unexpected getter");
			},
		},
	])("rejects unsupported runtime semantic values %#", (input) => {
		// The boundary also validates values supplied by untyped callers.
		expect(() => {
			Reflect.apply(fingerprintOperation, undefined, ["publish", input]);
		}).toThrow(InputValidationError);
	});

	it("rejects unsupported array prototypes", () => {
		const array = [1];
		Object.setPrototypeOf(array, { live: new AbortController().signal });
		expect(() => fingerprintOperation("publish", { array })).toThrow(InputValidationError);
	});

	it("rejects symbol fields, live nested fields and accessors even when undefined", () => {
		expect(() => fingerprintOperation("publish", { [Symbol("field")]: 1 })).toThrow(InputValidationError);
		expect(() => {
			Reflect.apply(fingerprintOperation, undefined, ["publish", { signal: new AbortController().signal }]);
		}).toThrow(InputValidationError);
		const input = {
			get omitted(): undefined {
				throw new Error("Unexpected getter");
			},
		};
		expect(() => fingerprintOperation("publish", input)).toThrow(InputValidationError);
	});

	it("rejects cycles and malformed Unicode", () => {
		const cyclic: { self?: CanonicalValue } = {};
		cyclic.self = cyclic;
		expect(() => fingerprintOperation("publish", cyclic)).toThrow(InputValidationError);
		expect(() => fingerprintOperation("publish", { text: "\uD800" })).toThrow(InputValidationError);
		expect(() => fingerprintOperation("", {})).toThrow(InputValidationError);
	});

	it("does not invoke accessors on arrays or serialise extra properties", () => {
		const array = [1];
		Object.defineProperty(array, "0", {
			get: () => {
				throw new Error("Unexpected getter");
			},
		});
		expect(() => fingerprintOperation("publish", { array })).toThrow(InputValidationError);
		const extra = [1];
		Object.defineProperty(extra, "extra", { value: 2 });
		expect(() => fingerprintOperation("publish", { extra })).toThrow(InputValidationError);
	});
});
