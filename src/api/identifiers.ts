import type { IdentifierTypes, OperationId, Result, VersionRef } from "./types.ts";

const prefixes: { readonly [Kind in keyof IdentifierTypes]: string } = {
	artefact: "artefact",
	binding: "binding",
	generation: "generation",
	draft: "draft",
	operation: "operation",
	annotation: "annotation",
	batch: "batch",
	reply: "reply",
	lease: "lease",
	attempt: "attempt",
	cleanupPlan: "cleanup-plan",
};
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function isIdentifier<Kind extends keyof IdentifierTypes>(kind: Kind, value: unknown): value is IdentifierTypes[Kind] {
	if (typeof value !== "string") {
		return false;
	}
	const prefix = `${prefixes[kind]}_`;
	return value.startsWith(prefix) && uuidPattern.test(value.slice(prefix.length));
}

/** Identifiers use `kind_UUID`, with a canonical lower-case RFC 9562 UUID. */
export function parseIdentifier<Kind extends keyof IdentifierTypes>(
	kind: Kind,
	value: unknown,
): Result<IdentifierTypes[Kind]> {
	if (!isIdentifier(kind, value)) {
		return { ok: false, error: { code: "invalid_input", message: `Invalid ${kind} identifier.`, retryable: false } };
	}
	return { ok: true, value };
}

/** Generates a mutation identity. Reuse the identity when retrying that mutation. */
export function newOperationId(): OperationId {
	const value = `operation_${globalThis.crypto.randomUUID()}`;
	if (!isIdentifier("operation", value)) {
		throw new IdentifierGenerationError();
	}
	return value;
}

class IdentifierGenerationError extends Error {
	constructor() {
		super("The UUID generator produced an invalid identifier.");
		this.name = "IdentifierGenerationError";
	}
}

/** Returns a detached reference with a validated artefact ID and positive safe-integer version. */
export function parseVersionRef(value: unknown): Result<VersionRef> {
	try {
		if (typeof value === "object" && value !== null) {
			const artefactId: unknown = Object.getOwnPropertyDescriptor(value, "artefactId")?.value;
			const version: unknown = Object.getOwnPropertyDescriptor(value, "version")?.value;
			const parsed = parseIdentifier("artefact", artefactId);
			if (parsed.ok && typeof version === "number" && Number.isSafeInteger(version) && version > 0) {
				return { ok: true, value: { artefactId: parsed.value, version } };
			}
		}
	} catch {
		return invalidVersionRef();
	}
	return invalidVersionRef();
}

function invalidVersionRef(): Result<never> {
	return { ok: false, error: { code: "invalid_input", message: "Invalid version reference.", retryable: false } };
}
