import {
	arrayValues,
	fixedDataFields,
	dataFields,
	InputLimitError,
	InputValidationError,
	requireWellFormedText,
} from "./input-errors.ts";

const encoder = new TextEncoder();

export type AppDataJson =
	| null
	| boolean
	| number
	| string
	| readonly AppDataJson[]
	| { readonly [key: string]: AppDataJson };

export const APP_DATA_LIMITS = Object.freeze({
	keyLength: 64,
	inputBytes: 16 * 1024,
	depth: 12,
	nodes: 1024,
	stringBytes: 8 * 1024,
	pageItems: 16,
	pageBytes: 32 * 1024,
	cursorBytes: 256,
});

function bounded(actual: number, maximum: number, kind: ConstructorParameters<typeof InputLimitError>[0]): void {
	if (actual > maximum) {
		throw new InputLimitError(kind, maximum, actual);
	}
}

export function detachedJson(value: unknown): AppDataJson {
	let nodes = 0;
	let bytes = 0;
	const ancestors = new Set<object>();
	const inspectText = (text: string): void => {
		bounded(bytes + text.length, APP_DATA_LIMITS.stringBytes, "canonicalStringBytes");
		bytes += encoder.encode(requireWellFormedText(text)).byteLength;
		bounded(bytes, APP_DATA_LIMITS.stringBytes, "canonicalStringBytes");
	};
	const visit = (current: unknown, depth: number): AppDataJson => {
		bounded(depth, APP_DATA_LIMITS.depth, "canonicalDepth");
		nodes += 1;
		bounded(nodes, APP_DATA_LIMITS.nodes, "canonicalNodes");
		if (typeof current === "string") {
			inspectText(current);
			return current;
		}
		if (current === null || typeof current === "boolean") {
			return current;
		}
		if (typeof current === "number" && Number.isFinite(current)) {
			return current === 0 ? 0 : current;
		}
		if (typeof current !== "object" || ancestors.has(current)) {
			throw new InputValidationError("Application data must be acyclic JSON");
		}
		ancestors.add(current);
		try {
			if (Array.isArray(current)) {
				return arrayValues(current, Number.MAX_SAFE_INTEGER, (length) => {
					bounded(nodes + length, APP_DATA_LIMITS.nodes, "canonicalNodes");
				}).map((item) => visit(item, depth + 1));
			}
			const fields = dataFields(current, {
				inspectSize: (size) => {
					nodes += size;
					bounded(nodes, APP_DATA_LIMITS.nodes, "canonicalNodes");
				},
				inspectKey: inspectText,
			});
			return Object.fromEntries([...fields.keys()].toSorted().map((key) => [key, visit(fields.get(key), depth + 1)]));
		} finally {
			ancestors.delete(current);
		}
	};
	const owned = visit(value, 1);
	bounded(encoder.encode(JSON.stringify(owned)).byteLength, APP_DATA_LIMITS.inputBytes, "canonicalBytes");
	return owned;
}

export interface AppDataDocument {
	readonly key: string;
	readonly revision: number;
	readonly value: AppDataJson;
}

export type AppDataAction = "create" | "update" | "delete";

export interface AppDataGet {
	readonly incarnation?: string;
	readonly document?: AppDataDocument;
}

export interface AppDataPage {
	readonly incarnation?: string;
	readonly revision: number;
	readonly items: readonly AppDataDocument[];
	readonly nextCursor?: string;
}

export interface AppDataReceipt {
	readonly action: AppDataAction;
	readonly key: string;
	readonly incarnation: string;
	readonly revision: number;
}

export function documentKey(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length > APP_DATA_LIMITS.keyLength ||
		!/^[a-zA-Z0-9]/u.test(value) ||
		/[^a-zA-Z0-9_-]/u.test(value)
	) {
		throw new InputValidationError("Invalid application data document key");
	}
	return value;
}

export function positiveRevision(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new InputValidationError("Invalid application data revision");
	}
	return value;
}

export function appDataIncarnation(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length !== 36 ||
		!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(value)
	) {
		throw new InputValidationError("Invalid application data incarnation");
	}
	return value;
}

export function parseAppDataDocument(value: unknown): AppDataDocument {
	const fields = fixedDataFields(value, [["key", "revision", "value"]]);
	return {
		key: documentKey(fields.get("key")),
		revision: positiveRevision(fields.get("revision")),
		value: detachedJson(fields.get("value")),
	};
}
