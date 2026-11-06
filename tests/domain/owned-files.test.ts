import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { normaliseFilePath } from "../../src/domain/file-path.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";

function digest(data: string | Readonly<Uint8Array>): string {
	return createHash("sha256").update(data).digest("hex");
}

const nullValue: unknown = JSON.parse("null");

function sparseArray(): unknown[] {
	const sparse: unknown[] = [];
	sparse.length = 1;
	return sparse;
}

function captureError(action: () => unknown): InputValidationError | InputLimitError {
	try {
		action();
	} catch (error) {
		if (error instanceof InputValidationError || error instanceof InputLimitError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected input rejection");
}

function sharedSources(shadow: boolean): readonly Uint8Array[] {
	const sources = [new Uint8Array(new SharedArrayBuffer(3)), Buffer.from(new SharedArrayBuffer(3))];
	if (shadow) {
		for (const source of sources) {
			Object.defineProperty(source, "buffer", { value: new ArrayBuffer(3) });
		}
	}
	return sources;
}

function textFile(path = "index.md", text = "hello"): unknown {
	return { path, content: { kind: "utf8", text } };
}

describe(normaliseFilePath, () => {
	it.each([
		["x".repeat(1024), "pathCharacters", 1023, 1024],
		[`é/${"é/".repeat(340)}x`, "pathBytes", 1023, 1024],
		[`${"a/".repeat(64)}x`, "pathComponents", 64, 65],
		["x".repeat(256), "pathComponentBytes", 255, 256],
		["é".repeat(128), "pathComponentBytes", 255, 256],
	] as const)("rejects bounded paths before ancestor expansion (%s)", (path, limit, maximum, actual) => {
		const error = captureError(() => new OwnedFiles([textFile(path, "")]));
		expect(error).toStrictEqual(new InputLimitError(limit, maximum, actual));
	});

	it("accepts modest exact portable path boundaries", () => {
		const paths = [
			"x".repeat(255),
			`${"é".repeat(127)}x`,
			`${"a/".repeat(63)}x`,
			["x".repeat(255), "x".repeat(255), "x".repeat(255), "x".repeat(255)].join("/"),
		];
		expect(paths.map((path) => normaliseFilePath(path))).toStrictEqual(paths);
		expect({ path: normaliseFilePath(`${"./".repeat(63)}x`) }).toStrictEqual({ path: "x" });
	});

	it("checks raw paths before dropping components", () => {
		expect(() => normaliseFilePath(`${"./".repeat(65)}x`)).toThrow(InputLimitError);
		expect(() => normaliseFilePath("e\u0301".repeat(512))).toThrow(InputLimitError);
	});

	it("normalises relative path syntax without changing case or Unicode form", () => {
		expect({ path: normaliseFilePath("./Assets//cafe\u0301/./File.txt") }).toStrictEqual({
			path: "Assets/cafe\u0301/File.txt",
		});
	});

	it.each(["café", "cafe\u0301", "ß", "ẞ", "a\u200Db", "Ⴀ", "ა", "\u0344".repeat(64)])(
		"preserves filename spelling %s",
		(path) => {
			expect(normaliseFilePath(path)).toStrictEqual(path);
		},
	);

	it.each(["con.txt", "a/NUL", "x.", "x ", "x:y", "a?b", "a*b", "a|b", "a<b>"])(
		"preserves filename characters supported by the destination: %s",
		(path) => {
			expect(normaliseFilePath(path)).toStrictEqual(path);
		},
	);

	it.each([
		"",
		".",
		"./",
		"../x",
		"x/../y",
		"/x",
		"//host/x",
		"C:/x",
		String.raw`x\y`,
		"x\0y",
		"x/",
		"\uD800",
		1,
		nullValue,
	])("rejects unsafe path %j", (value) => {
		expect(() => normaliseFilePath(value)).toThrow(InputValidationError);
	});
});

describe(OwnedFiles, () => {
	it("returns privately branded detached byte snapshots without virtual dispatch", () => {
		class HostileFiles extends OwnedFiles {
			override readFiles(): never {
				throw new Error("Untrusted read");
			}
		}
		const owned = new HostileFiles([textFile("index", "safe")]);
		const files = OwnedFiles.filesOf(owned);
		for (const file of files) {
			file.data.fill(0);
			Object.defineProperty(file.info, "path", { value: "changed" });
		}
		expect(OwnedFiles.filesOf(owned)).toStrictEqual([
			{ info: { path: "index", bytes: 4, sha256: digest("safe") }, data: new TextEncoder().encode("safe") },
		]);
		expect(() => OwnedFiles.filesOf(new Proxy(owned, {}))).toThrow(InputValidationError);
		expect(() => OwnedFiles.filesOf({ readFiles: () => files })).toThrow(InputValidationError);
	});

	it("captures document bytes and metadata synchronously, preserving subarray offsets", async () => {
		const backing = new Uint8Array([99, 0, 255, 10, 88]);
		const input = [{ path: "./Asset.bin", content: { kind: "bytes", data: backing.subarray(1, 4) } }];
		const captured = new OwnedFiles(input);
		backing.fill(42);
		Object.defineProperty(input[0], "path", { value: "changed" });
		await Promise.resolve();
		const info = { path: "Asset.bin", bytes: 3, sha256: digest(new Uint8Array([0, 255, 10])) };
		expect({
			totalBytes: captured.totalBytes,
			inventory: captured.inventory,
			files: captured.readFiles(),
		}).toStrictEqual({
			totalBytes: 3,
			inventory: [info],
			files: [{ info, data: new Uint8Array([0, 255, 10]) }],
		});
	});

	it("returns detached bytes and metadata on every read", () => {
		const captured = new OwnedFiles([textFile()]);
		const files = captured.readFiles();
		for (const file of files) {
			file.data.fill(0);
			Object.defineProperty(file.info, "path", { value: "changed" });
		}
		const { inventory } = captured;
		Object.defineProperty(inventory[0], "bytes", { value: 0 });
		Object.defineProperty(files, "length", { value: 0 });
		Object.defineProperty(inventory, "length", { value: 0 });
		expect(captured.readFiles()).toStrictEqual([
			{ info: { path: "index.md", bytes: 5, sha256: digest("hello") }, data: new TextEncoder().encode("hello") },
		]);
	});

	it("preserves text, BOM, whitespace and line endings exactly", () => {
		const text = "\uFEFF HéLLo\r\n \t";
		const captured = new OwnedFiles([textFile("index.md", text)]);
		expect(captured.readFiles()).toStrictEqual([
			{
				info: { path: "index.md", bytes: Buffer.byteLength(text), sha256: digest(text) },
				data: new TextEncoder().encode(text),
			},
		]);
	});

	it("copies Buffer ranges and ignores shadowed typed-array metadata", () => {
		const source = Buffer.from([99, 1, 2, 88]).subarray(1, 3);
		Object.defineProperties(source, {
			buffer: {
				get: () => {
					throw new Error("Shadowed buffer");
				},
			},
			byteOffset: { value: 0 },
			byteLength: { value: 99 },
			length: { value: 99 },
		});
		const captured = new OwnedFiles([{ path: "file", content: { kind: "bytes", data: source } }]);
		source[0] = 0;
		source[1] = 0;
		expect(captured.readFiles()).toStrictEqual([
			{ info: { path: "file", bytes: 2, sha256: digest(new Uint8Array([1, 2])) }, data: new Uint8Array([1, 2]) },
		]);
	});

	it.each([false, true])("rejects shared bytes even with shadowed metadata (%s)", (shadow) => {
		for (const data of sharedSources(shadow)) {
			expect(() => new OwnedFiles([{ path: "file", content: { kind: "bytes", data } }])).toThrow(InputValidationError);
		}
	});

	it.each([
		["./x", "x"],
		["a//b", "a/b"],
		["a", "a/b"],
		["a/b", "a"],
	])("rejects duplicate or conflicting paths %s and %s", (first, second) => {
		expect(() => new OwnedFiles([textFile(first), textFile(second)])).toThrow(InputValidationError);
	});

	it.each([
		["Logo.svg", "logo.svg"],
		["cafe\u0301", "café"],
		["ß", "ẞ"],
		["Assets/x", "assets/y"],
		["A/b", "a"],
	])("leaves destination-dependent equality of %s and %s to materialisation", (first, second) => {
		expect(new OwnedFiles([textFile(first), textFile(second)]).readFiles()).toStrictEqual([
			{ info: { path: first, bytes: 5, sha256: digest("hello") }, data: new TextEncoder().encode("hello") },
			{ info: { path: second, bytes: 5, sha256: digest("hello") }, data: new TextEncoder().encode("hello") },
		]);
	});

	it.each([
		nullValue,
		{},
		"files",
		[],
		[nullValue],
		[{}],
		[{ path: "x", content: "text" }],
		[{ path: "x", content: { kind: "bytes", data: [1] } }],
		[{ path: "x", content: { kind: "bytes", data: new Uint16Array(1) } }],
		[{ path: "x", content: { kind: "utf8", text: 1 } }],
		[{ path: "x", content: { kind: "base64", data: "AA==" } }],
		[{ path: "x", content: { kind: "utf8", text: "ok", extra: true } }],
		[textFile("x", "\uD800")],
		[textFile("x", "\uDC00")],
		[textFile("x", "a\uD800b")],
		[{ path: "x", content: { kind: "utf8", text: "ok" }, extra: true }],
	])("rejects malformed complete-file inputs %j", (input) => {
		expect(() => new OwnedFiles(input)).toThrow(InputValidationError);
	});

	it("rejects accessors and sparse arrays without evaluating getters", () => {
		const file = {
			get path(): never {
				throw new Error("Unexpected getter");
			},
			content: { kind: "utf8", text: "" },
		};
		expect(() => new OwnedFiles([file])).toThrow(InputValidationError);
		expect(() => new OwnedFiles(Array.from({ length: 1 }))).toThrow(InputValidationError);
		expect(() => new OwnedFiles(sparseArray())).toThrow(InputValidationError);
	});

	it("accepts exact explicit bounds and does not impose the later published-version cap", () => {
		const captured = new OwnedFiles(
			Array.from({ length: 21 }, (_, index) => textFile(`${index}`, "é")),
			{ files: 21, versionBytes: 42 },
		);
		expect({ count: captured.inventory.length, bytes: captured.totalBytes }).toStrictEqual({ count: 21, bytes: 42 });
	});

	it.each([
		{ files: 0, versionBytes: 1 },
		{ files: 1.5, versionBytes: 1 },
		{ files: 1, versionBytes: -1 },
		{ files: 1, versionBytes: Infinity },
		{ files: 1, versionBytes: Number.MAX_SAFE_INTEGER + 1 },
		{ files: "1", versionBytes: 1 },
		{},
		nullValue,
		{ files: 1, versionBytes: 1, versions: 20 },
	])("validates explicit limits %j", (limits) => {
		expect(() => new OwnedFiles([textFile()], limits)).toThrow(InputValidationError);
	});

	it.each([
		{ files: 1, versionBytes: 10 },
		{ files: 2, versionBytes: 9 },
	])("rejects explicit aggregate limits %j", (limits) => {
		expect(() => new OwnedFiles([textFile("a"), textFile("b")], limits)).toThrow(InputLimitError);
	});

	it("preserves typed limit details", () => {
		expect(
			captureError(() => new OwnedFiles([textFile("a"), textFile("b")], { files: 2, versionBytes: 9 })),
		).toStrictEqual(new InputLimitError("versionBytes", 9, 10));
	});

	it.each([
		["Unicode validation", "", "\uD800x", 1, 2],
		["UTF-8 sizing", "", "éé", 1, 2],
		["Unicode validation with exhausted aggregate bytes", "a", "\uD800", 1, 2],
		["UTF-8 sizing with exhausted aggregate bytes", "a", "é", 1, 2],
	] as const)("checks the text length lower bound before %s", (_inspection, previous, text, maximum, actual) => {
		expect(
			captureError(
				() => new OwnedFiles([textFile("a", previous), textFile("b", text)], { files: 2, versionBytes: maximum }),
			),
		).toStrictEqual(new InputLimitError("versionBytes", maximum, actual));
	});

	it("validates the text type even when aggregate bytes are exhausted", () => {
		expect(
			() =>
				new OwnedFiles([textFile("a", "a"), { path: "b", content: { kind: "utf8", text: 1 } }], {
					files: 2,
					versionBytes: 1,
				}),
		).toThrow(InputValidationError);
	});

	it("checks exact UTF-8 bytes after the text length fits and accepts empty text at the aggregate bound", () => {
		expect(captureError(() => new OwnedFiles([textFile("a", "é")], { files: 1, versionBytes: 1 }))).toStrictEqual(
			new InputLimitError("versionBytes", 1, 2),
		);
		const captured = new OwnedFiles([textFile("a", "é"), textFile("b", "")], { files: 2, versionBytes: 2 });
		expect(captured.readFiles()).toStrictEqual([
			{ info: { path: "a", bytes: 2, sha256: digest("é") }, data: new TextEncoder().encode("é") },
			{ info: { path: "b", bytes: 0, sha256: digest("") }, data: new Uint8Array() },
		]);
	});

	it("accepts the exact default bounds and empty document bytes", () => {
		const entries = Array.from({ length: 199 }, (_, index) => textFile(`${index}`, ""));
		const data = new Uint8Array(16 * 1024 * 1024);
		const captured = new OwnedFiles([...entries, { path: "last", content: { kind: "bytes", data } }]);
		expect({ files: captured.inventory.length, totalBytes: captured.totalBytes }).toStrictEqual({
			files: 200,
			totalBytes: data.byteLength,
		});
	});

	it("rejects detached bytes and preserves unexpected inspection errors as causes", () => {
		const data = new Uint8Array(3);
		structuredClone(data.buffer, { transfer: [data.buffer] });
		expect(() => new OwnedFiles([{ path: "x", content: { kind: "bytes", data } }])).toThrow(InputValidationError);
		const cause = new Error("Inspection failed");
		const input = new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw cause;
				},
			},
		);
		const error = captureError(() => new OwnedFiles([input]));
		expect({ type: error.name, cause: error.cause }).toStrictEqual({ type: "InputValidationError", cause });
	});

	it("rejects content and inventory accessors without evaluating them", () => {
		const content = {
			kind: "bytes",
			get data(): never {
				throw new Error("Unexpected getter");
			},
		};
		expect(() => new OwnedFiles([{ path: "x", content }])).toThrow(InputValidationError);
		const input = [textFile()];
		Object.defineProperty(input, "0", {
			get: () => {
				throw new Error("Unexpected getter");
			},
		});
		expect(() => new OwnedFiles(input)).toThrow(InputValidationError);
	});

	it("enforces default file and aggregate byte limits", () => {
		expect(() => new OwnedFiles(Array.from({ length: 201 }, (_, index) => textFile(`${index}`, "")))).toThrow(
			InputLimitError,
		);
		expect(
			() => new OwnedFiles([{ path: "x", content: { kind: "bytes", data: new Uint8Array(16 * 1024 * 1024 + 1) } }]),
		).toThrow(InputLimitError);
	});
});
