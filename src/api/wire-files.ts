import { Buffer } from "node:buffer";

import {
	arrayValues,
	fixedDataFields,
	InputLimitError,
	InputValidationError,
	requireFields,
	requireWellFormedText,
} from "../domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles, parseFileInputLimits } from "../domain/owned-files.ts";
import type { WireFileInput } from "./types.ts";

function inspectWire<Result>(inspect: () => Result): Result {
	try {
		return inspect();
	} catch (error) {
		// Never classify a caller-thrown value: even instanceof can traverse a revoked proxy.
		throw new InputValidationError("Unable to inspect wire files.", {
			cause: new Error("Input inspection failed", { cause: error }),
		});
	}
}

function wireEntries(input: unknown, maximum: number): readonly unknown[] {
	const length: unknown = inspectWire(() => {
		if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) {
			throw new InputValidationError("Expected a plain file array.");
		}
		const arrayLength: unknown = Object.getOwnPropertyDescriptor(input, "length")?.value;
		return arrayLength;
	});
	if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
		throw new InputValidationError("Invalid file array length.");
	}
	if (length > maximum) {
		throw new InputLimitError("files", maximum, length);
	}
	return inspectWire(() => arrayValues(input, maximum));
}

function wireFile(value: unknown): WireFileInput {
	const fields = inspectWire(() => fixedDataFields(value, [["path", "content"]]));
	const path = fields.get("path");
	if (typeof path !== "string") {
		throw new InputValidationError("Expected a file path.");
	}
	const content = inspectWire(() =>
		fixedDataFields(fields.get("content"), [
			["kind", "text"],
			["kind", "data"],
		]),
	);
	if (content.get("kind") === "utf8") {
		requireFields(content, ["kind", "text"]);
		const text = content.get("text");
		if (typeof text !== "string") {
			throw new InputValidationError("Expected wire UTF-8 text.");
		}
		return { path, content: { kind: "utf8", text } };
	}
	if (content.get("kind") === "base64") {
		requireFields(content, ["kind", "data"]);
		const data = content.get("data");
		if (typeof data !== "string") {
			throw new InputValidationError("Expected wire base64 text.");
		}
		return { path, content: { kind: "base64", data } };
	}
	throw new InputValidationError("Unsupported wire file content kind.");
}

function base64Bytes(data: string, previous: number, maximum: number): number {
	const padding = Number(data.endsWith("=")) + Number(data.endsWith("=="));
	const bytes = Math.floor(data.length / 4) * 3 - padding;
	if (previous + bytes > maximum) {
		throw new InputLimitError("versionBytes", maximum, previous + bytes);
	}
	if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data)) {
		throw new InputValidationError("Expected padded RFC 4648 base64.");
	}
	if (padding > 0) {
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
		const last = alphabet.indexOf(data.charAt(data.length - padding - 1));
		if (last === -1 || (last & (padding === 2 ? 15 : 3)) !== 0) {
			throw new InputValidationError("Expected zero unused base64 bits.");
		}
	}
	return bytes;
}

/** Captures JSON wire files synchronously, applying the existing complete-file limits before decoding. */
export function decodeWireFiles(input: unknown, limitsInput: unknown = DEFAULT_FILE_INPUT_LIMITS): OwnedFiles {
	const limitFields = inspectWire(() => fixedDataFields(limitsInput, [["files", "versionBytes"]]));
	const limits = parseFileInputLimits({
		files: limitFields.get("files"),
		versionBytes: limitFields.get("versionBytes"),
	});
	const entries = wireEntries(input, limits.files);
	if (entries.length === 0) {
		throw new InputValidationError("Expected at least one wire file.");
	}
	const files: WireFileInput[] = [];
	let encodedCharacters = 0;
	for (const entry of entries) {
		const file = wireFile(entry);
		encodedCharacters += file.content.kind === "utf8" ? file.content.text.length : file.content.data.length;
		// A decoded byte needs at most four base64 characters, including per-file padding.
		// UTF-16 length also bounds UTF-8 bytes from below. Check this aggregate before scanning text.
		if (encodedCharacters / 4 > limits.versionBytes) {
			throw new InputLimitError("versionBytes", limits.versionBytes, Math.ceil(encodedCharacters / 4));
		}
		files.push(file);
	}
	let decodedBytes = 0;
	for (const { content } of files) {
		if (content.kind === "base64") {
			decodedBytes += base64Bytes(content.data, decodedBytes, limits.versionBytes);
			continue;
		}
		if (decodedBytes + content.text.length > limits.versionBytes) {
			throw new InputLimitError("versionBytes", limits.versionBytes, decodedBytes + content.text.length);
		}
		decodedBytes += Buffer.byteLength(requireWellFormedText(content.text), "utf8");
		if (decodedBytes > limits.versionBytes) {
			throw new InputLimitError("versionBytes", limits.versionBytes, decodedBytes);
		}
	}
	return new OwnedFiles(
		files.map(({ path, content }) => ({
			path,
			content: content.kind === "utf8" ? content : { kind: "bytes", data: Buffer.from(content.data, "base64") },
		})),
		limits,
	);
}
