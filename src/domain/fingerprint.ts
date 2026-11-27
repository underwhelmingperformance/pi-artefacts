import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import {
	arrayValues,
	dataFields,
	fixedDataFields,
	InputLimitError,
	InputValidationError,
	requireWellFormedText,
	validateInput,
} from "./input-errors.ts";
import { OwnedFiles } from "./owned-files.ts";
import type { CapturedFileInfo } from "./owned-files.ts";

export type CanonicalValue =
	| null
	| boolean
	| number
	| string
	| readonly CanonicalValue[]
	| { readonly [key: string]: CanonicalValue | undefined };

export interface CanonicalInputLimits {
	readonly canonicalBytes: number;
	readonly canonicalNodes: number;
	readonly canonicalDepth: number;
	readonly canonicalStringBytes: number;
}

// Budgets cover the entire envelope. Nodes count each visited value and inspected
// record key (including omitted keys); shared descendants are charged on every visit.
// String bytes count cumulative unescaped UTF-8 text, including omitted keys.
// Depth starts at one for the envelope. Overrides may only tighten these ceilings.
export const DEFAULT_CANONICAL_INPUT_LIMITS: CanonicalInputLimits = Object.freeze({
	canonicalBytes: 4 * 1024 * 1024,
	canonicalNodes: 100_000,
	canonicalDepth: 64,
	canonicalStringBytes: 1024 * 1024,
});

function parseLimits(value: unknown): CanonicalInputLimits {
	const names = ["canonicalBytes", "canonicalNodes", "canonicalDepth", "canonicalStringBytes"] as const;
	const fields = fixedDataFields(value, [names]);
	const result = { ...DEFAULT_CANONICAL_INPUT_LIMITS };
	for (const name of names) {
		const limit = fields.get(name);
		if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0 || limit > result[name]) {
			throw new InputValidationError("Canonical limits must be positive safe integers within the default ceilings.");
		}
		result[name] = limit;
	}
	return result;
}

function compareText(first: string, second: string): number {
	if (first < second) {
		return -1;
	}
	return Number(first > second);
}

class CanonicalHasher {
	readonly #hash = createHash("sha256");
	readonly #ancestors = new Set<object>();
	readonly #limits: CanonicalInputLimits;
	#bytes = 0;
	#nodes = 0;
	#stringBytes = 0;

	constructor(limits: CanonicalInputLimits) {
		this.#limits = limits;
	}

	#checkNodes(additional: number): void {
		const actual = this.#nodes + additional;
		if (actual > this.#limits.canonicalNodes) {
			throw new InputLimitError("canonicalNodes", this.#limits.canonicalNodes, actual);
		}
	}

	#reserveBytes(bytes: number): void {
		const actual = this.#bytes + bytes;
		if (actual > this.#limits.canonicalBytes) {
			throw new InputLimitError("canonicalBytes", this.#limits.canonicalBytes, actual);
		}
		this.#bytes = actual;
	}

	#emit(text: string): void {
		this.#reserveBytes(Buffer.byteLength(text, "utf8"));
		this.#hash.update(text, "utf8");
	}

	#inspectText(text: string): number {
		// UTF-16 length is a lower bound for well-formed UTF-8 bytes; check it
		// before either Unicode validation or JSON escaping scans caller text.
		if (this.#stringBytes + text.length > this.#limits.canonicalStringBytes) {
			throw new InputLimitError(
				"canonicalStringBytes",
				this.#limits.canonicalStringBytes,
				this.#stringBytes + text.length,
			);
		}
		requireWellFormedText(text);
		const bytes = Buffer.byteLength(text, "utf8");
		const actual = this.#stringBytes + bytes;
		if (actual > this.#limits.canonicalStringBytes) {
			throw new InputLimitError("canonicalStringBytes", this.#limits.canonicalStringBytes, actual);
		}
		this.#stringBytes = actual;
		return bytes;
	}

	#emitString(text: string, inspected = false): void {
		let bytes = (inspected ? Buffer.byteLength(text, "utf8") : this.#inspectText(text)) + 2;
		for (let index = 0; index < text.length; index += 1) {
			const code = text.codePointAt(index) ?? 0;
			if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
				bytes += 1;
			} else if (code < 32) {
				bytes += 5;
			}
		}
		// Reserve the exact escaped UTF-8 size before allocating the JSON string.
		this.#reserveBytes(bytes);
		this.#hash.update(JSON.stringify(text), "utf8");
	}

	write(value: unknown, depth = 1): void {
		if (depth > this.#limits.canonicalDepth) {
			throw new InputLimitError("canonicalDepth", this.#limits.canonicalDepth, depth);
		}
		this.#checkNodes(1);
		this.#nodes += 1;
		if (value === null) {
			this.#emit("null");
			return;
		}
		if (typeof value === "string") {
			this.#emitString(value);
			return;
		}
		if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
			this.#emit(JSON.stringify(value));
			return;
		}
		if (typeof value !== "object" || this.#ancestors.has(value)) {
			throw new InputValidationError("Unsupported or cyclic canonical semantic value.");
		}
		this.#ancestors.add(value);
		try {
			if (Array.isArray(value)) {
				const elements = arrayValues(value, Number.MAX_SAFE_INTEGER, (length) => {
					this.#checkNodes(length);
				});
				this.#emit("[");
				let first = true;
				for (const element of elements) {
					if (!first) {
						this.#emit(",");
					}
					first = false;
					this.write(element, depth + 1);
				}
				this.#emit("]");
				return;
			}
			const fields = dataFields(value, {
				inspectSize: (size) => {
					this.#checkNodes(size);
				},
				inspectKey: (key) => {
					this.#nodes += 1;
					this.#inspectText(key);
				},
			});
			this.#emit("{");
			let first = true;
			for (const key of [...fields.keys()].toSorted(compareText)) {
				const field = fields.get(key);
				if (field !== undefined) {
					if (!first) {
						this.#emit(",");
					}
					first = false;
					this.#emitString(key, true);
					this.#emit(":");
					this.write(field, depth + 1);
				}
			}
			this.#emit("}");
		} finally {
			this.#ancestors.delete(value);
		}
	}

	digest(): string {
		return this.#hash.digest("hex");
	}
}

export function fingerprintOperation(
	method: string,
	input: CanonicalValue,
	files?: OwnedFiles,
	limits: unknown = DEFAULT_CANONICAL_INPUT_LIMITS,
): string {
	return validateInput(() =>
		fingerprintOperationWithInventory(
			method,
			input,
			files === undefined ? undefined : OwnedFiles.inventoryOf(files),
			limits,
		),
	);
}

export function fingerprintOperationWithInventory(
	method: string,
	input: CanonicalValue,
	files: readonly CapturedFileInfo[] | undefined,
	limits: unknown = DEFAULT_CANONICAL_INPUT_LIMITS,
): string {
	return validateInput(() => {
		if (typeof method !== "string" || method.length === 0 || input === undefined) {
			throw new InputValidationError("Expected a method identity.");
		}
		const inventory = files?.toSorted((first, second) => compareText(first.path, second.path));
		const hasher = new CanonicalHasher(parseLimits(limits));
		hasher.write({ version: "pi-artefacts:operation:v1", method, input, files: inventory });
		return hasher.digest();
	});
}
