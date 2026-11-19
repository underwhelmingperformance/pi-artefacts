import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import { InputValidationError } from "../../src/domain/input-errors.ts";
import { recoveryPageInput, RecoveryPageScan } from "../../src/service/recovery-page.ts";

const defaultScope = { storageId: "store", kind: "bindings" };

function scan(
	input: unknown = {},
	clientId = "client",
	scope: unknown = defaultScope,
	items = Array.from({ length: 120 }, (_, id) => ({ id })),
) {
	const result = new RecoveryPageScan<{ readonly id: number }>(recoveryPageInput(input), clientId, scope);
	for (const item of items) {
		result.add(item);
	}
	return result.finish();
}

describe("checked recovery page scans", () => {
	it("defaults to 50, allows 100 and terminates without an empty trailing page", () => {
		const first = scan();
		expect(first).toStrictEqual({
			items: Array.from({ length: 50 }, (_, id) => ({ id })),
			nextCursor: first.nextCursor,
		});
		const second = scan({ cursor: first.nextCursor });
		expect(second).toStrictEqual({
			items: Array.from({ length: 50 }, (_, index) => ({ id: index + 50 })),
			nextCursor: second.nextCursor,
		});
		expect(scan({ cursor: second.nextCursor })).toStrictEqual({
			items: Array.from({ length: 20 }, (_, index) => ({ id: index + 100 })),
		});
		const max = scan({ limit: 100 });
		expect(max).toStrictEqual({ items: Array.from({ length: 100 }, (_, id) => ({ id })), nextCursor: max.nextCursor });
		expect(scan({ limit: 100, cursor: max.nextCursor })).toStrictEqual({
			items: Array.from({ length: 20 }, (_, index) => ({ id: index + 100 })),
		});
	});

	it("returns empty pages without a cursor", () => {
		expect(scan({}, "client", {}, [])).toStrictEqual({ items: [] });
	});

	it.each([
		["another client", "other", { storageId: "store", kind: "bindings" }],
		["another store", "client", { storageId: "other", kind: "bindings" }],
		["another query", "client", { storageId: "store", kind: "operations" }],
	])("rejects cursors from %s", (_label, client, scope) => {
		const first = scan();
		expect(() => scan({ cursor: first.nextCursor }, client, scope)).toThrow(InputValidationError);
	});

	it("rejects tampering, malformed payloads and stale item generations", () => {
		const first = scan();
		for (const cursor of [
			"bad",
			Buffer.from("null").toString("base64url"),
			`${first.nextCursor?.slice(0, -8)}AAAAAAAA`,
		]) {
			expect(() => scan({ cursor })).toThrow(InputValidationError);
		}
		expect(() =>
			scan({ cursor: first.nextCursor }, "client", { storageId: "store", kind: "bindings" }, [{ id: 99 }]),
		).toThrow(InputValidationError);
	});

	it("rejects accessors and explicit undefined without evaluating getters", () => {
		let accessed = false;
		const input = Object.defineProperty({}, "limit", {
			enumerable: true,
			get() {
				accessed = true;
				return 1;
			},
		});
		expect(() => recoveryPageInput(input)).toThrow(InputValidationError);
		expect(accessed).toBe(false);
		for (const value of [{ limit: undefined }, { cursor: undefined }, { status: undefined }]) {
			expect(() => recoveryPageInput(value, true)).toThrow(InputValidationError);
		}
	});
});
