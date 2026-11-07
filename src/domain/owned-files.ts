import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { types } from "node:util";

import { normaliseFilePath } from "./file-path.ts";
import {
	arrayValues,
	fixedDataFields,
	InputLimitError,
	InputValidationError,
	requireFields,
	requireWellFormedText,
	validateInput,
} from "./input-errors.ts";

export interface FileInputLimits {
	readonly files: number;
	readonly versionBytes: number;
}

export interface CapturedFileInfo {
	readonly path: string;
	readonly bytes: number;
	readonly sha256: string;
}

export interface CapturedFile {
	readonly info: CapturedFileInfo;
	readonly data: Uint8Array;
}

export const DEFAULT_FILE_INPUT_LIMITS: FileInputLimits = Object.freeze({ files: 200, versionBytes: 16 * 1024 * 1024 });

const typedArrayPrototype: unknown = Object.getPrototypeOf(Uint8Array.prototype);
if (typeof typedArrayPrototype !== "object" || typedArrayPrototype === null) {
	throw new Error("Missing typed-array prototype.");
}
const bufferDescriptor = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer");
const byteLengthDescriptor = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength");

export function parseFileInputLimits(value: unknown): FileInputLimits {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["files", "versionBytes"]]);
		const files = fields.get("files");
		const versionBytes = fields.get("versionBytes");
		if (
			typeof files !== "number" ||
			!Number.isSafeInteger(files) ||
			files <= 0 ||
			typeof versionBytes !== "number" ||
			!Number.isSafeInteger(versionBytes) ||
			versionBytes <= 0
		) {
			throw new InputValidationError("File input limits must be positive safe integers.");
		}
		return { files, versionBytes };
	});
}

export function inspectByteView(value: unknown): { readonly data: Uint8Array; readonly bytes: number } {
	if (
		!types.isUint8Array(value) ||
		typeof bufferDescriptor?.get !== "function" ||
		typeof byteLengthDescriptor?.get !== "function"
	) {
		throw new InputValidationError("Expected Uint8Array or Buffer content.");
	}
	// Intrinsic getters bypass caller-shadowed metadata, including Buffer subclasses.
	const buffer: unknown = bufferDescriptor.get.call(value);
	if (types.isSharedArrayBuffer(buffer)) {
		throw new InputValidationError("Shared byte sources are not snapshots.");
	}
	const bytes: unknown = byteLengthDescriptor.get.call(value);
	if (typeof bytes !== "number") {
		throw new InputValidationError("Invalid byte view length.");
	}
	return { data: value, bytes };
}

function captureContent(value: unknown, remaining: number, maximum: number, previous: number): Uint8Array {
	const fields = fixedDataFields(value, [
		["kind", "text"],
		["kind", "data"],
	]);
	const kind = fields.get("kind");
	let bytes = 0;
	let source: string | Uint8Array = "";
	if (kind === "utf8") {
		requireFields(fields, ["kind", "text"]);
		const text = fields.get("text");
		if (typeof text !== "string") {
			throw new InputValidationError("Expected well-formed Unicode text.");
		}
		// UTF-16 length bounds well-formed UTF-8 bytes from below without scanning text.
		if (text.length > remaining) {
			throw new InputLimitError("versionBytes", maximum, previous + text.length);
		}
		source = requireWellFormedText(text);
		bytes = Buffer.byteLength(source, "utf8");
	} else if (kind === "bytes") {
		requireFields(fields, ["kind", "data"]);
		({ data: source, bytes } = inspectByteView(fields.get("data")));
	} else {
		throw new InputValidationError("Unsupported complete-file content kind.");
	}
	if (bytes > remaining) {
		throw new InputLimitError("versionBytes", maximum, previous + bytes);
	}
	// The typed-array constructor copies internal slots, not shadowable range properties or iterators.
	return typeof source === "string" ? new TextEncoder().encode(source) : new Uint8Array(source);
}

function capture(input: unknown, limitsInput: unknown): readonly CapturedFile[] {
	const limits = parseFileInputLimits(limitsInput);
	const entries = arrayValues(input, limits.files);
	if (entries.length === 0) {
		throw new InputValidationError("Expected at least one complete file.");
	}
	const paths = new Set<string>();
	const directories = new Set<string>();
	const files: CapturedFile[] = [];
	let totalBytes = 0;
	for (const entry of entries) {
		const fields = fixedDataFields(entry, [["path", "content"]]);
		const path = normaliseFilePath(fields.get("path"));
		const segments = path.split("/");
		segments.pop();
		let ancestor = "";
		for (const segment of segments) {
			ancestor = ancestor ? `${ancestor}/${segment}` : segment;
			if (paths.has(ancestor)) {
				throw new InputValidationError("A file path is also a directory.");
			}
			directories.add(ancestor);
		}
		if (paths.has(path) || directories.has(path)) {
			throw new InputValidationError("Duplicate or conflicting normalised file paths.");
		}
		paths.add(path);
		const data = captureContent(
			fields.get("content"),
			limits.versionBytes - totalBytes,
			limits.versionBytes,
			totalBytes,
		);
		totalBytes += data.byteLength;
		files.push({
			info: { path, bytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") },
			data,
		});
	}
	return files;
}

export class OwnedFiles {
	readonly #files: readonly CapturedFile[];

	constructor(input: unknown, limits: unknown = DEFAULT_FILE_INPUT_LIMITS) {
		this.#files = validateInput(() => capture(input, limits));
		Object.freeze(this);
	}

	get totalBytes(): number {
		return this.#files.reduce((total, file) => total + file.info.bytes, 0);
	}

	static inventoryOf(value: unknown): readonly CapturedFileInfo[] {
		if (typeof value !== "object" || value === null || !(#files in value)) {
			throw new InputValidationError("Expected owned files.");
		}
		// Read the private slot directly: subclasses can override public accessors.
		return value.#files.map(({ info }) => ({ ...info }));
	}

	static filesOf(value: unknown): readonly CapturedFile[] {
		if (typeof value !== "object" || value === null || !(#files in value)) {
			throw new InputValidationError("Expected owned files.");
		}
		return value.#files.map(({ info, data }) => ({ info: { ...info }, data: new Uint8Array(data) }));
	}

	get inventory(): readonly CapturedFileInfo[] {
		return OwnedFiles.inventoryOf(this);
	}

	readFiles(): readonly CapturedFile[] {
		return this.#files.map(({ info, data }) => ({ info: { ...info }, data: new Uint8Array(data) }));
	}
}
