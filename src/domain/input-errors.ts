/// <reference lib="esnext.error" />

export class InputValidationError extends Error {
	override readonly name = "InputValidationError";
}

export type InputLimit =
	| "files"
	| "versionBytes"
	| "pathCharacters"
	| "pathBytes"
	| "pathComponents"
	| "pathComponentBytes"
	| "canonicalBytes"
	| "canonicalNodes"
	| "canonicalDepth"
	| "canonicalStringBytes";

export class InputLimitError extends Error {
	override readonly name = "InputLimitError";
	readonly limit: InputLimit;
	readonly maximum: number;
	readonly actual: number;

	constructor(limit: InputLimit, maximum: number, actual: number) {
		super(`Input exceeds the ${limit} limit.`);
		this.limit = limit;
		this.maximum = maximum;
		this.actual = actual;
	}
}

export function validateInput<Result>(validate: () => Result): Result {
	try {
		return validate();
	} catch (error) {
		const nativeError = Error.isError(error);
		if (nativeError) {
			let isInputError = false;
			try {
				isInputError = error instanceof InputValidationError || error instanceof InputLimitError;
			} catch {
				// Native Errors can have prototype traps; retain the original failure.
			}
			if (isInputError) {
				throw error;
			}
		}
		throw new InputValidationError("Unable to validate input.", {
			cause: nativeError ? error : new Error("Input inspection threw a non-Error value.", { cause: error }),
		});
	}
}

export function requireWellFormedText(value: unknown): string {
	if (typeof value !== "string" || !value.isWellFormed()) {
		throw new InputValidationError("Expected well-formed Unicode text.");
	}
	return value;
}

export interface FieldInspectionBudget {
	readonly inspectSize: (size: number) => void;
	readonly inspectKey: (key: string) => void;
}

function recordKeys(value: unknown): { readonly record: object; readonly keys: readonly PropertyKey[] } {
	if (typeof value !== "object" || value === null) {
		throw new InputValidationError("Expected a plain record.");
	}
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) {
		throw new InputValidationError("Expected a plain record.");
	}
	return { record: value, keys: Reflect.ownKeys(value) };
}

function readDataFields(
	record: object,
	keys: readonly PropertyKey[],
	budget?: FieldInspectionBudget,
): ReadonlyMap<string, unknown> {
	const fields = new Map<string, unknown>();
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(record, key);
		if (typeof key !== "string" || !descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
			throw new InputValidationError("Expected enumerable string-keyed data fields.");
		}
		budget?.inspectKey(key);
		const field: unknown = descriptor.value;
		fields.set(requireWellFormedText(key), field);
	}
	return fields;
}

export function dataFields(value: unknown, budget?: FieldInspectionBudget): ReadonlyMap<string, unknown> {
	const { record, keys } = recordKeys(value);
	budget?.inspectSize(keys.length);
	return readDataFields(record, keys, budget);
}

export function fixedDataFields(value: unknown, shapes: readonly (readonly string[])[]): ReadonlyMap<string, unknown> {
	const { record, keys } = recordKeys(value);
	// Bound counts and key lengths before descriptor inspection, hashing or Unicode scans.
	if (
		!shapes.some(
			(names) =>
				keys.length === names.length &&
				keys.every(
					(key) => typeof key === "string" && names.some((name) => key.length === name.length && key === name),
				),
		)
	) {
		throw new InputValidationError("Unexpected or missing input fields.");
	}
	return readDataFields(record, keys);
}

export function requireFields(fields: ReadonlyMap<string, unknown>, names: readonly string[]): void {
	if (fields.size !== names.length || names.some((name) => !fields.has(name))) {
		throw new InputValidationError("Unexpected or missing input fields.");
	}
}

export function arrayValues(
	value: unknown,
	maximum = Number.MAX_SAFE_INTEGER,
	inspectLength?: (length: number) => void,
): readonly unknown[] {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
		throw new InputValidationError("Expected a plain array.");
	}
	const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number") {
		throw new InputValidationError("Invalid array length.");
	}
	inspectLength?.(length);
	if (length > maximum) {
		throw new InputLimitError("files", maximum, length);
	}
	if (Reflect.ownKeys(value).length !== length + 1) {
		throw new InputValidationError("Expected a dense array.");
	}
	const values: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
			throw new InputValidationError("Expected array data elements.");
		}
		const element: unknown = descriptor.value;
		values.push(element);
	}
	return values;
}
