import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { staticOpenInput } from "../../src/service/static-previews.ts";

const bindingId = "binding_11800000-0000-8000-8000-000000000001";
const ref = { artefactId: "artefact_11800000-0000-8000-8000-000000000001", version: 1 };
const target = { kind: "binding", bindingId };

describe("static preview entry validation", () => {
	it.each([
		{},
		{ target },
		{ target, viewer: "locked" },
		{ target, viewer: "browser" },
		{ target: { kind: "gallery", scope: "invalid" }, viewer: "static" },
		{ target: { kind: "gallery", scope: "session", ref }, viewer: "static" },
		{ target: { kind: "version", ref: { ...ref, version: 0 } }, viewer: "static" },
		{ target: { ...target, path: "/tmp/source.html" }, viewer: "static" },
		{ target, viewer: "static", operationId: "unused" },
		{ target, viewer: "static", launch: undefined },
		{ target, viewer: "static", launch: "true" },
		{ target, viewer: "static", path: "/tmp/source.html" },
	])("rejects unsupported input before admission %#", (input) => {
		expect(() => staticOpenInput(input)).toThrow(InputValidationError);
	});

	it.each([
		{ input: { target, viewer: "static" }, launch: false },
		{ input: { target, viewer: "static", launch: false }, launch: false },
		{ input: { target, viewer: "static", launch: true }, launch: true },
	])("checks binding targets and launch %#", ({ input, launch }) => {
		expect(staticOpenInput(input)).toStrictEqual({ target, launch });
	});

	it.each(["session", "workspace", "global"])("checks a static gallery target with %s provenance", (scope) => {
		const gallery = { kind: "gallery", scope };
		expect(staticOpenInput({ target: gallery, viewer: "static" })).toStrictEqual({ target: gallery, launch: false });
	});

	it("detaches an exact version before any asynchronous work", () => {
		const input = { target: { kind: "version", ref: { ...ref } }, viewer: "static" };
		const parsed = staticOpenInput(input);
		input.target.ref.version = 2;
		expect(parsed).toStrictEqual({ target: { kind: "version", ref }, launch: false });
	});
});
