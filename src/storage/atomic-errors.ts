/// <reference lib="esnext.error" />

export type AtomicFileErrorKind = "invalid-name" | "limit" | "unsafe-source" | "cancelled" | "io" | "invalid-utf8";

export class AtomicFileError extends Error {
	readonly kind: AtomicFileErrorKind;
	readonly path: string;

	constructor(kind: AtomicFileErrorKind, path: string, options?: Readonly<ErrorOptions>) {
		super(`Atomic metadata file ${kind}: ${path}`, options);
		this.name = "AtomicFileError";
		this.kind = kind;
		this.path = path;
	}
}

export function hasFileErrorCode(error: unknown, code: string): boolean {
	if (!Error.isError(error)) {
		return false;
	}
	try {
		return "code" in error && error.code === code;
	} catch {
		return false;
	}
}
