import { describe, expect, it } from "vitest";

import { newOperationId, parseIdentifier, parseVersionRef } from "../../src/api/contract.ts";

const nullValue: unknown = JSON.parse("null");
const uuid = "8a752bc2-d945-4d23-a098-d4f000793cde";

describe(parseIdentifier, () => {
	it.each([
		["artefact", "artefact"],
		["binding", "binding"],
		["generation", "generation"],
		["draft", "draft"],
		["operation", "operation"],
		["annotation", "annotation"],
		["batch", "batch"],
		["reply", "reply"],
		["lease", "lease"],
		["attempt", "attempt"],
		["cleanupPlan", "cleanup-plan"],
	] as const)("checks %s identifiers", (kind, prefix) => {
		expect(parseIdentifier(kind, `${prefix}_${uuid}`)).toStrictEqual({ ok: true, value: `${prefix}_${uuid}` });
	});

	it.each([nullValue, 1, {}, "", uuid, `binding_${uuid}`, `operation_${uuid.toUpperCase()}`, `operation_${uuid}x`])(
		"rejects invalid operation identifier %j",
		(value) => {
			expect(parseIdentifier("operation", value)).toStrictEqual({
				ok: false,
				error: { code: "invalid_input", message: "Invalid operation identifier.", retryable: false },
			});
		},
	);

	it("creates distinct checked operation identifiers", () => {
		const first = newOperationId();
		const second = newOperationId();
		expect(parseIdentifier("operation", first)).toStrictEqual({ ok: true, value: first });
		expect(parseIdentifier("operation", second)).toStrictEqual({ ok: true, value: second });
		expect(first).not.toBe(second);
	});
});

describe(parseVersionRef, () => {
	it("returns a detached checked reference", () => {
		const input = { artefactId: `artefact_${uuid}`, version: 1 };
		const result = parseVersionRef(input);
		expect(result).toStrictEqual({ ok: true, value: input });
		input.version = 2;
		expect(result).toStrictEqual({ ok: true, value: { artefactId: `artefact_${uuid}`, version: 1 } });
	});

	it.each([
		nullValue,
		{},
		{ artefactId: uuid, version: 1 },
		...[0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"].map((version) => ({
			artefactId: `artefact_${uuid}`,
			version,
		})),
	])("rejects invalid version reference %j", (value) => {
		expect(parseVersionRef(value)).toStrictEqual({
			ok: false,
			error: { code: "invalid_input", message: "Invalid version reference.", retryable: false },
		});
	});

	it("does not evaluate untrusted accessors", () => {
		const value = {
			get artefactId(): never {
				throw new Error("Unexpected getter");
			},
			version: 1,
		};
		expect(parseVersionRef(value)).toStrictEqual({
			ok: false,
			error: { code: "invalid_input", message: "Invalid version reference.", retryable: false },
		});
	});

	it("rejects a revoked proxy without leaking its exception", () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		expect(parseVersionRef(proxy)).toStrictEqual({
			ok: false,
			error: { code: "invalid_input", message: "Invalid version reference.", retryable: false },
		});
	});
});
