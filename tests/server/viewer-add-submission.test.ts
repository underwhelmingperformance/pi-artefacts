import { describe, expect, it } from "vitest";

import { createViewerAddSubmission } from "../../src/browser/viewer-add-submission.ts";

const pin = { nodeId: "figure", position: { x: 0.25, y: 0.5 } };
const attempt = { operation: "first_add", revision: 1, comment: "Keep this text", pin };
const fields = {
	operation: attempt.operation,
	revision: attempt.revision,
	comment: attempt.comment,
	pin: JSON.stringify(pin),
};
const replacement = { operation: "next_add", revision: 2, comment: "Different input" };
const key = "pi-artefacts:pending-comment";
const recovery = "review-key";

function fixture(initial?: string) {
	const records = new Map(initial === undefined ? [] : [[key, initial]]);
	const storage = {
		read: (name: string) => records.get(name),
		write: (name: string, value: string) => {
			records.set(name, value);
		},
		remove: (name: string) => {
			records.delete(name);
		},
	};
	const create = (tabStorage = storage) =>
		createViewerAddSubmission({
			storage: tabStorage,
			recovery,
			commentLimit: 128,
			isPin: (value: unknown): value is typeof pin => JSON.stringify(value) === JSON.stringify(pin),
		});
	return { records, create };
}

function denyStorage(): never {
	throw new Error("Tab storage is unavailable");
}

function savedRecord(): string {
	return JSON.stringify({ recovery, ...attempt });
}

describe("viewer Add submission", () => {
	it("retries the original saved draft revision and target in memory and after reload", () => {
		const { create } = fixture();
		const submission = create();
		const draft = { ...attempt, pin: structuredClone(pin), draftRevision: 7 };
		const first = submission.begin(draft);
		submission.finish();
		draft.draftRevision = 8;
		draft.pin.position.x = 1;
		const retry = submission.begin(draft);
		const reopened = create();
		const restored = reopened.begin(replacement);
		const original = { ...fields, draftRevision: 7 };
		expect({ first, retry, restored, pending: reopened.attempt }).toStrictEqual({
			first: original,
			retry: original,
			restored: original,
			pending: { ...attempt, draftRevision: 7 },
		});
	});

	it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
		"rejects an invalid draft revision before storing and on recovery (%#)",
		(draftRevision) => {
			const { records, create } = fixture();
			const submission = create();
			expect(submission.begin({ ...attempt, draftRevision })).toBeUndefined();
			expect({ state: submission.state, stored: [...records] }).toStrictEqual({
				state: { kind: "editable" },
				stored: [],
			});
			const record = JSON.stringify({ recovery, ...attempt, draftRevision });
			expect(fixture(record).create().state).toStrictEqual({ kind: "editable" });
		},
	);

	it("retains the exact Add after a page conflict so a reload can recover the receipt", () => {
		const { create, records } = fixture();
		const submission = create();
		const draft = { ...attempt, draftRevision: 3 };
		submission.begin(draft);
		const outcome = submission.finish({ kind: "error", reason: "conflict" });
		expect({ outcome, state: submission.state, stored: [...records] }).toStrictEqual({
			outcome: { kind: "uncertain" },
			state: { kind: "retry", attempt: draft, reload: true },
			stored: [[key, JSON.stringify({ recovery, ...draft })]],
		});
		const reopened = create();
		expect(reopened.begin(replacement)).toStrictEqual({ ...fields, draftRevision: 3 });
		expect(reopened.finish({ kind: "page", saved: true })).toStrictEqual({ kind: "saved" });
		expect({ state: reopened.state, stored: [...records] }).toStrictEqual({ state: { kind: "editable" }, stored: [] });
	});

	it("retains the selected text locally and retries the original quotation", () => {
		const { create } = fixture();
		const quote = { start: 2, end: 6, exact: "café" };
		const draft = { ...replacement, quote };
		const first = create().begin(draft);
		const restored = create();
		const quoteFields = { ...replacement, quote };
		expect([first, restored.attempt, restored.begin(attempt)]).toStrictEqual([quoteFields, draft, quoteFields]);
	});

	it.each([
		{ start: 3, end: 2, exact: "a" },
		{ start: 0, end: 1, exact: "ab" },
		{ start: 0, end: 1, exact: "a", pin },
	])("rejects invalid saved text targets", ({ start, end, exact, ...rest }) => {
		const saved = JSON.stringify({ recovery, ...replacement, quote: { start, end, exact }, ...rest });
		expect(fixture(saved).create().state).toStrictEqual({ kind: "editable" });
	});

	it("keeps the exact fields after an uncertain reply, review reset and reload", () => {
		const { records, create } = fixture();
		const submission = create();
		const first = submission.begin(attempt);
		const stored = [...records];
		const lost = submission.finish();
		submission.resetReview();
		const afterClose = submission.begin(replacement);
		const reopened = create();
		const restored = reopened.state;
		const afterReload = reopened.begin(replacement);
		const saved = reopened.finish({ kind: "page", saved: true });
		expect({
			first,
			stored,
			lost,
			afterClose,
			restored,
			afterReload,
			saved,
			final: reopened.state,
			records: [...records],
		}).toStrictEqual({
			first: fields,
			stored: [[key, savedRecord()]],
			lost: { kind: "uncertain" },
			afterClose: fields,
			restored: { kind: "retry", attempt, reload: true },
			afterReload: fields,
			saved: { kind: "saved" },
			final: { kind: "editable" },
			records: [],
		});
	});

	it("allows reading after an unavailable attempt and requires refresh before a new submission", () => {
		const { records, create } = fixture(savedRecord());
		const submission = create();
		const refused = submission.finish({ kind: "error", reason: "attempt-unavailable" });
		const unverifiable = submission.state;
		const cannotRetry = submission.begin(replacement);
		const startNew = submission.startNew();
		const awaitingRefresh = submission.state;
		const beforeRefresh = submission.begin(replacement);
		const cleared = [...records];
		const refreshed = submission.refreshed();
		const newFields = submission.begin(replacement);
		expect({
			refused,
			unverifiable,
			cannotRetry,
			startNew,
			awaitingRefresh,
			beforeRefresh,
			cleared,
			refreshed,
			newFields,
		}).toStrictEqual({
			refused: { kind: "unverifiable" },
			unverifiable: { kind: "unverifiable", attempt, reload: true },
			cannotRetry: undefined,
			startNew: { hadTarget: true },
			awaitingRefresh: { kind: "refresh" },
			beforeRefresh: undefined,
			cleared: [],
			refreshed: true,
			newFields: replacement,
		});
	});

	it.each([
		["stale", "refresh"],
		["invalid", "editable"],
	] as const)("clears a definite %s reply and lets the shell restore pin selection", (reason, kind) => {
		const { records, create } = fixture(savedRecord());
		const submission = create();
		expect(submission.finish({ kind: "error", reason })).toStrictEqual({ kind: reason, hadTarget: true });
		expect(submission.state).toStrictEqual({ kind });
		expect([...records]).toStrictEqual([]);
	});

	it("requires a fresh verification after review reset without discarding the attempt", () => {
		const { records, create } = fixture(savedRecord());
		const submission = create();
		expect(submission.finish({ kind: "error", reason: "unavailable" })).toStrictEqual({ kind: "expired" });
		submission.finish({ kind: "error", reason: "attempt-unavailable" });
		submission.resetReview();
		expect(submission.state).toStrictEqual({ kind: "retry", attempt, reload: true });
		expect([...records]).toStrictEqual([[key, savedRecord()]]);
	});

	it.each([
		"{",
		JSON.stringify({ recovery: "other", ...attempt }),
		JSON.stringify({ recovery, ...attempt, operation: "invalid operation" }),
		JSON.stringify({ recovery, ...attempt, revision: -1 }),
		JSON.stringify({ recovery, ...attempt, draftRevision: "1" }),
		JSON.stringify({ recovery, ...attempt, comment: "x".repeat(129) }),
		JSON.stringify({ recovery, ...attempt, pin: { nodeId: "retired" } }),
	])("does not restore an unchecked record %s", (record) => {
		expect(fixture(record).create().state).toStrictEqual({ kind: "editable" });
	});

	it("keeps a memory-only attempt when tab storage is unavailable", () => {
		const submission = fixture().create({ read: denyStorage, write: denyStorage, remove: denyStorage });
		expect(submission.begin(attempt)).toStrictEqual(fields);
		expect(submission.state).toStrictEqual({ kind: "retry", attempt, reload: false });
		expect(submission.begin(replacement)).toStrictEqual(fields);
		expect(submission.finish({ kind: "error", reason: "invalid" })).toStrictEqual({ kind: "invalid", hadTarget: true });
		expect(submission.state).toStrictEqual({ kind: "editable" });
	});
});
