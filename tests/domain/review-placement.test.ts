import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { ReviewConflictError } from "../../src/domain/review-journal.ts";
import { placementChange, preparePlacement } from "../../src/domain/review-placement.ts";
import { allocation } from "./storage-model-fixtures.ts";

const { ref } = allocation;
const target = { ...ref, version: ref.version + 1 };
const quote = { kind: "quote", source: "manual", range: { start: 3, end: 8 } } as const;
const pin = {
	kind: "confirmed",
	source: "candidate",
	point: { nodeId: "a".repeat(64), position: { x: 0.75, y: 0.25 } },
} as const;

describe("placing a review on a revision", () => {
	it.each([
		{ anchor: "quote", match: quote },
		{ anchor: "pin", match: pin },
	] as const)("replays the same $anchor choice only at its own revision", ({ anchor, match }) => {
		const first = preparePlacement({ ref, anchor }, { target, expectedRevision: 0, match });
		expect(first).toStrictEqual({ revision: 1, match });
		expect(placementChange(undefined, first)).toBe("replace");
		expect(placementChange(first, first)).toBe("replay");
		const next = preparePlacement({ ref, anchor }, { target, expectedRevision: 1, match });
		expect(placementChange(first, next)).toBe("replace");
		expect(() => placementChange(next, first)).toThrow(new ReviewConflictError("revision"));
	});

	it("rejects a different choice based on the same revision", () => {
		const next = preparePlacement({ ref, anchor: "quote" }, { target, expectedRevision: 0, match: quote });
		const current = { ...next, match: { ...quote, range: { start: 1, end: 3 } } };
		expect(() => placementChange(current, next)).toThrow(new ReviewConflictError("revision"));
	});

	it.each([
		{ anchor: "document", match: pin, target },
		{ anchor: "pin", match: quote, target },
		{ anchor: "quote", match: pin, target },
		{ anchor: "quote", match: quote, target: ref },
	] as const)("rejects an incompatible source or target %#", ({ anchor, match, target: destination }) => {
		expect(() => preparePlacement({ ref, anchor }, { target: destination, expectedRevision: 0, match })).toThrow(
			InputValidationError,
		);
	});

	it("rejects a deleted original even on retry", () => {
		expect(() => preparePlacement(undefined, { target, expectedRevision: 0, match: quote })).toThrow(
			new ReviewConflictError("revision"),
		);
	});
});
