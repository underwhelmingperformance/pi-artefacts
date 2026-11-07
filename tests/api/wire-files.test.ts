import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { WireFileInput } from "../../src/api/types.ts";
import { decodeWireFiles } from "../../src/api/wire-files.ts";
import { fingerprintOperation } from "../../src/domain/fingerprint.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";

function textFile(path = "index.md", text = "hello"): WireFileInput {
	return { path, content: { kind: "utf8", text } };
}

function binaryFile(data: unknown, path = "asset.bin"): unknown {
	return { path, content: { kind: "base64", data } };
}

function rejection(action: () => unknown): InputValidationError | InputLimitError {
	try {
		action();
	} catch (error) {
		if (error instanceof InputValidationError || error instanceof InputLimitError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected wire file rejection");
}

function digest(data: Readonly<Uint8Array>): string {
	return createHash("sha256").update(data).digest("hex");
}

const sparse: unknown[] = [];
sparse.length = 1;
function revokedProxy(): object {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

function inspectionCause(value: unknown): unknown {
	if (!(value instanceof Error)) {
		throw new Error("Missing inspection error");
	}
	return value.cause;
}
const nullValue: unknown = JSON.parse("null");

describe(decodeWireFiles, () => {
	it.each(["", "f", "fo", "foo", "\uFEFF HéLLo\r\n \t", "😀\0é"])(
		"owns equivalent utf8/base64 content and canonical semantics: %j",
		(text) => {
			const data = new TextEncoder().encode(text);
			const path = "Assets/cafe\u0301/File.txt";
			const info = { path, bytes: data.byteLength, sha256: digest(data) };
			const input = [textFile("./Assets//cafe\u0301/./File.txt", text)];
			const utf8 = decodeWireFiles(input);
			const base64 = decodeWireFiles([binaryFile(Buffer.from(data).toString("base64"), path)]);
			input[0] = textFile("changed", "changed");
			for (const owned of [utf8, base64]) {
				const detached = owned.readFiles();
				for (const file of detached) {
					file.data.fill(42);
					Object.defineProperty(file.info, "path", { value: "changed" });
				}
				expect({
					totalBytes: owned.totalBytes,
					inventory: owned.inventory,
					files: OwnedFiles.filesOf(owned),
				}).toStrictEqual({ totalBytes: data.byteLength, inventory: [info], files: [{ info, data }] });
			}
			const expected = fingerprintOperation("publish", { title: "Title" }, new OwnedFiles([textFile(path, text)]));
			expect({
				utf8: fingerprintOperation("publish", { title: "Title" }, utf8),
				base64: fingerprintOperation("publish", { title: "Title" }, base64),
			}).toStrictEqual({ utf8: expected, base64: expected });
		},
	);

	it.each([
		["AA==", [0]],
		["AAA=", [0, 0]],
		["AAAA", [0, 0, 0]],
		["AP8K", [0, 255, 10]],
		["+/8=", [251, 255]],
		["////", [255, 255, 255]],
	] as const)("decodes standard base64 %s", (encoded, bytes) => {
		const data = new Uint8Array(bytes);
		expect(decodeWireFiles([binaryFile(encoded)]).readFiles()).toStrictEqual([
			{ info: { path: "asset.bin", bytes: data.byteLength, sha256: digest(data) }, data },
		]);
	});

	it.each([
		"A",
		"AA",
		"AAA",
		"AAAA=",
		"AAAA====",
		"=AAA",
		"AA=A",
		"AA===",
		"AA==x",
		"AA==\n",
		"AAA\n",
		"AAA\r",
		"AA=\n",
		" AA==",
		"AA\t==",
		"AA\r\n==",
		"-_8=",
		"éAAA",
		"AA\0=",
		"AB==",
		"A/==",
		"AAB=",
		"AA/=",
		"====",
	])("rejects malformed or non-canonical base64 %j", (data) => {
		expect(() => decodeWireFiles([binaryFile(data)])).toThrow(InputValidationError);
	});

	it.each([
		nullValue,
		{},
		"files",
		[],
		sparse,
		[undefined],
		[nullValue],
		[{}],
		[{ path: "x", content: { kind: "bytes", data: new Uint8Array([1]) } }],
		[binaryFile(new Uint8Array([1]))],
		[binaryFile(1)],
		[{ path: "x", content: { kind: "utf8", text: 1 } }],
		[{ path: "x", content: { kind: "utf8", text: "x", data: "eA==" } }],
		[{ path: "x", content: { kind: "base64", data: "eA==", text: "x" } }],
		[{ ...textFile(), signal: new AbortController().signal }],
		[{ ...textFile(), callback: () => {} }],
		[textFile("x", "\uD800")],
		[textFile("x", "\uDC00")],
		[textFile("../x")],
		[textFile("/x")],
		[textFile("C:/x")],
		[textFile(String.raw`x\y`)],
		[textFile("\uD800")],
		[textFile("x\0y")],
		Object.assign([textFile()], { extra: true }),
		[Object.create(textFile())],
	])("rejects unsupported wire records and unsafe paths (%j)", (input) => {
		expect(() => decodeWireFiles(input)).toThrow(InputValidationError);
	});

	it.each([
		["./x", "x"],
		["a//b", "a/b"],
		["a", "a/b"],
		["a/b", "a"],
	])("rejects duplicate/conflicting normalised paths %s and %s", (first, second) => {
		expect(() => decodeWireFiles([textFile(first), textFile(second)])).toThrow(InputValidationError);
	});

	it("preserves distinct case and Unicode spelling", () => {
		const paths = ["Logo", "logo", "café", "cafe\u0301"];
		expect(decodeWireFiles(paths.map((path) => textFile(path, ""))).inventory).toStrictEqual(
			paths.map((path) => ({ path, bytes: 0, sha256: digest(new Uint8Array()) })),
		);
	});

	it.each([
		["path", (get: () => string) => [Object.defineProperty(textFile(), "path", { enumerable: true, get })]],
		["content", (get: () => string) => [Object.defineProperty(textFile(), "content", { enumerable: true, get })]],
		[
			"text",
			(get: () => string) => [
				{ path: "x", content: Object.defineProperty({ kind: "utf8" }, "text", { enumerable: true, get }) },
			],
		],
		[
			"data",
			(get: () => string) => [
				{ path: "x", content: Object.defineProperty({ kind: "base64" }, "data", { enumerable: true, get }) },
			],
		],
		["element", (get: () => string) => Object.defineProperty([textFile()], "0", { enumerable: true, get })],
	] as const)("rejects %s accessors without invoking them", (_field, makeInput) => {
		let calls = 0;
		const input = makeInput(() => {
			calls += 1;
			return "unexpected";
		});
		expect(() => decodeWireFiles(input)).toThrow(InputValidationError);
		expect(calls).toBe(0);
	});

	it.each([
		["Error", (): unknown => new Error("descriptor failure")],
		["string", (): unknown => "thrown string"],
		["null", (): unknown => nullValue],
		["revoked proxy", revokedProxy],
	] as const)("preserves arbitrary descriptor-thrown causes without inspecting them (%s)", (_label, makeCause) => {
		const cause: unknown = makeCause();
		const input = new Proxy(textFile(), {
			getOwnPropertyDescriptor: () => {
				throw cause;
			},
		});
		const error = rejection(() => decodeWireFiles([input]));
		expect(error).toBeInstanceOf(InputValidationError);
		expect(inspectionCause(error.cause)).toBe(cause);
	});

	it("rejects revoked proxy inputs", () => {
		for (const input of [revokedProxy(), [revokedProxy()], [{ path: "x", content: revokedProxy() }]]) {
			expect(() => decodeWireFiles(input)).toThrow(InputValidationError);
		}
	});

	it("checks the file count before inspecting entries or enumerating array keys", () => {
		const input = new Proxy([textFile(), textFile()], {
			ownKeys: () => {
				throw new Error("Unexpected enumeration");
			},
		});
		expect(rejection(() => decodeWireFiles(input, { files: 1, versionBytes: 1 }))).toStrictEqual(
			new InputLimitError("files", 1, 2),
		);
	});

	it.each([
		[[binaryFile("!".repeat(20))], 3, 5],
		[[textFile("a", "aaaa"), binaryFile("!".repeat(12))], 3, 4],
		[[textFile("a", "é"), binaryFile("AAAA", "b")], 4, 5],
		[[binaryFile("AAAA", "a"), binaryFile("AAA=", "b")], 4, 5],
		[[textFile("a", "aaaa"), textFile("b", "\uD800")], 4, 5],
	] as const)("enforces encoded and decoded aggregate bounds before decoding (%#)", (input, maximum, actual) => {
		expect(rejection(() => decodeWireFiles(input, { files: 2, versionBytes: maximum }))).toStrictEqual(
			new InputLimitError("versionBytes", maximum, actual),
		);
	});

	it("accepts exact aggregate limits and zero-length content", () => {
		const owned = decodeWireFiles([textFile("a", "é"), binaryFile("AP8K", "b"), binaryFile("", "c")], {
			files: 3,
			versionBytes: 5,
		});
		const expected = new OwnedFiles([
			textFile("a", "é"),
			{ path: "b", content: { kind: "bytes", data: new Uint8Array([0, 255, 10]) } },
			textFile("c", ""),
		]);
		expect({ bytes: owned.totalBytes, files: owned.readFiles() }).toStrictEqual({
			bytes: 5,
			files: expected.readFiles(),
		});
	});

	it.each([
		{ files: 0, versionBytes: 1 },
		{ files: 1, versionBytes: Infinity },
		{ files: 1, versionBytes: 1, extra: true },
		nullValue,
	])("validates explicit limits (%j)", (limits) => {
		expect(() => decodeWireFiles([textFile()], limits)).toThrow(InputValidationError);
	});
});
