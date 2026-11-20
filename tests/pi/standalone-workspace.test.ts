import { normalize } from "node:path";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { standaloneWorkspaceId } from "../../src/pi/standalone-workspace.ts";

describe("standalone workspace provenance", () => {
	it("uses the lexically normalised absolute session directory as deterministic scope", () => {
		expect([
			standaloneWorkspaceId({ cwd: "/work/project/../project/./" }),
			standaloneWorkspaceId({ cwd: "/work/project" }),
			standaloneWorkspaceId({ cwd: "/work/other" }),
		]).toStrictEqual([normalize("/work/project"), normalize("/work/project"), normalize("/work/other")]);
	});

	it.each([
		"",
		"relative/work",
		"/work/line\nbreak",
		"/work/\0bad",
		`/work/${"a".repeat(1024)}`,
		`/work/${String.fromCodePoint(0xd8_00)}`,
	])("rejects invalid or non-absolute session scope %j without ambient fallback", (cwd) => {
		expect(() => standaloneWorkspaceId({ cwd })).toThrow(InputValidationError);
	});
});
