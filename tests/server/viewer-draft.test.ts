import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { ViewerAutosave } from "../../src/browser/viewer-autosave.ts";
import type { DraftContent } from "../../src/browser/viewer-draft.ts";
import { DraftEditor } from "../../src/browser/viewer-draft.ts";
import type { ViewerDraftReply } from "../../src/protocol/viewer-comments.ts";

const blank = { userComment: "", target: { kind: "document" } } as const;
const passage = { userComment: "Check this", target: { kind: "quote", start: 0, end: 3, exact: "Cat" } } as const;
const pin = {
	userComment: "Keep the pin",
	target: { kind: "pin", point: { nodeId: "a".repeat(64), position: { x: 0.5, y: 0.5 } } },
} as const;
const initial = { owner: "a".repeat(64), operation: "op1", draft: { status: "empty", revision: 0 } } as const;
const saved = { ...initial, operation: "op2", draft: { status: "saved", revision: 1, ...passage } } as const;

describe(DraftEditor, () => {
	it.each([pin, passage])("retains a $target.kind without an edit until there is text", (comment) => {
		const editor = new DraftEditor(initial);
		const empty = { ...comment, userComment: "" };
		editor.edit(empty);
		const selected = { content: editor.content, state: editor.state, save: editor.begin() };
		editor.edit(comment);
		const edited = editor.state;
		editor.edit(empty);
		const cleared = { content: editor.content, state: editor.state, save: editor.begin() };
		const idle = { content: empty, state: { kind: "clean", revision: 0 }, save: undefined };
		expect({ selected, edited, cleared }).toStrictEqual({ selected: idle, edited: { kind: "dirty" }, cleared: idle });
	});

	it("saves only one revision at a time and preserves edits made during the save", () => {
		const editor = new DraftEditor(initial);
		editor.edit(passage);
		const change = editor.begin()!;
		editor.edit(pin);
		expect(editor.begin()).toBeUndefined();
		editor.receive(change, saved);
		const next = editor.begin();
		expect({ change, next, content: editor.content }).toStrictEqual({
			change: { action: "save-draft", operation: "op1", revision: 0, ...passage },
			next: { action: "save-draft", operation: "op2", revision: 1, ...pin },
			content: pin,
		});
	});

	it("retries the same operation after a lost response and ignores late acknowledgements", () => {
		const editor = new DraftEditor(initial);
		editor.edit(passage);
		const first = editor.begin()!;
		editor.receive(first);
		editor.edit(pin);
		const retry = editor.begin()!;
		expect(retry).toStrictEqual(first);
		editor.receive(retry, saved);
		const next = editor.begin()!;
		editor.receive(first, saved);
		expect(editor.state).toStrictEqual({ kind: "saving", change: next });
	});

	it.each([
		{
			choice: "local",
			expected: { content: pin, change: { action: "save-draft", operation: "op2", revision: 1, ...pin } },
		},
		{ choice: "saved", expected: { content: passage, change: undefined } },
	] as const)("keeps both edits until the user chooses $choice", ({ choice, expected }) => {
		const editor = new DraftEditor(initial);
		editor.edit(pin);
		editor.receive(editor.begin()!, saved);
		expect({ state: editor.state, local: editor.content, change: editor.begin() }).toStrictEqual({
			state: { kind: "conflict", saved: passage },
			local: pin,
			change: undefined,
		});
		editor.resolve(choice);
		const outcome = { content: editor.content, change: editor.begin() };
		expect(outcome).toStrictEqual(expected);
	});

	it("does not discard on an empty editor and checks the revision for explicit discard", () => {
		const editor = new DraftEditor(saved);
		editor.edit(blank);
		expect(editor.begin()).toBeUndefined();
		const change = editor.begin("discard")!;
		expect(change).toStrictEqual({ action: "discard-draft", operation: "op2", revision: 1, discarded: blank });
		editor.receive(change, { ...initial, operation: "op3", draft: { status: "empty", revision: 2 } });
		expect({ state: editor.state, content: editor.content }).toStrictEqual({
			state: { kind: "clean", revision: 2 },
			content: blank,
		});
	});

	it("asks before restoring an edit over a remote discard after pairing again", () => {
		const editor = new DraftEditor(saved);
		editor.edit(pin);
		editor.resume({ ...initial, draft: { status: "empty", revision: 2 } });
		expect({ content: editor.content, state: editor.state }).toStrictEqual({
			content: pin,
			state: { kind: "conflict", saved: blank },
		});
	});

	it("retains the local text but refuses to retry on a different branch", () => {
		const editor = new DraftEditor(initial);
		editor.edit(pin);
		expect(editor.resume({ ...saved, owner: "b".repeat(64) })).toBe(false);
		expect(editor.content).toStrictEqual(pin);
	});

	it("recovers an interrupted save after pairing again without dropping later edits", () => {
		const editor = new DraftEditor(initial);
		editor.edit(passage);
		editor.begin();
		editor.edit(pin);
		editor.resume(saved);
		expect(editor.begin()).toStrictEqual({ action: "save-draft", operation: "op2", revision: 1, ...pin });
	});

	it("lets the user correct a rejected draft", () => {
		const editor = new DraftEditor(initial);
		editor.edit(passage);
		editor.reject(editor.begin()!);
		editor.edit(pin);
		expect(editor.begin()).toStrictEqual({ action: "save-draft", operation: "op1", revision: 0, ...pin });
	});

	it("keeps a later edit when retrying a discard after a lost response", () => {
		const editor = new DraftEditor(saved);
		const discard = editor.begin("discard")!;
		editor.receive(discard);
		editor.edit(pin);
		const retry = editor.begin()!;
		editor.receive(retry, { ...initial, operation: "op3", draft: { status: "empty", revision: 2 } });
		expect({ retry, next: editor.begin() }).toStrictEqual({
			retry: discard,
			next: { action: "save-draft", operation: "op3", revision: 2, ...pin },
		});
	});

	it.each([initial, saved])("retries an interrupted discard at revision $draft.revision", (base) => {
		const editor = new DraftEditor(base);
		editor.edit(pin);
		const change = editor.begin("discard")!;
		editor.resume({ ...base, operation: "fresh" });
		expect({ content: editor.content, state: editor.state, retry: editor.begin() }).toStrictEqual({
			content: pin,
			state: { kind: "uncertain", change },
			retry: change,
		});
	});

	it("rejects a save until a lost target has been selected again", () => {
		const editor = new DraftEditor(initial);
		editor.edit({ userComment: "Check this", target: { kind: "lost" } });
		expect(editor.begin()).toBeUndefined();
	});

	it("preserves the local draft when an acknowledgement refers to a different owner", () => {
		const editor = new DraftEditor(initial);
		editor.edit(passage);
		const change = editor.begin()!;
		editor.receive(change, { ...saved, owner: "b".repeat(64) });
		expect({ state: editor.state, content: editor.content }).toStrictEqual({
			state: { kind: "uncertain", change },
			content: passage,
		});
	});
});

describe(ViewerAutosave, () => {
	it("never autosaves discarded text when pairing again after a lost response", async () => {
		let local: DraftContent = blank;
		const original = { ...saved, kind: "draft" as const, operation: newOperationId() };
		const replies = [original, undefined, { ...original, operation: newOperationId() }];
		const requests: unknown[] = [];
		const scheduled = new Set<() => void>();
		const drafts = new ViewerAutosave({
			request: (input) => {
				requests.push(input);
				return Promise.resolve(replies.shift());
			},
			content: () => local,
			restore: (content) => {
				local = content;
			},
			refuse: vi.fn<() => void>(),
			schedule: (task) => {
				scheduled.add(task);
				return () => {
					scheduled.delete(task);
				};
			},
			update: vi.fn<() => void>(),
		});
		await drafts.open("first");
		local = pin;
		drafts.edit();
		await drafts.flush("discard");
		await drafts.open("next");
		const pending = scheduled.size;
		await drafts.retry();
		const discard = { action: "discard-draft", operation: original.operation, revision: 1 };
		expect({ pending, requests }).toStrictEqual({
			pending: 0,
			requests: [
				{ action: "draft", capability: "first" },
				{ ...discard, capability: "first" },
				{ action: "draft", capability: "next" },
				{ ...discard, capability: "next" },
			],
		});
	});

	it("schedules a corrected edit when the previous request is rejected", async () => {
		let local: DraftContent = blank;
		const refusal = Promise.withResolvers<{ kind: "error"; reason: "invalid" }>();
		const scheduled = new Set<() => void>();
		const replies = [
			Promise.resolve({ ...initial, kind: "draft" as const, operation: newOperationId() }),
			refusal.promise,
		];
		const drafts = new ViewerAutosave({
			request: () => replies.shift()!,
			content: () => local,
			restore: (content) => {
				local = content;
			},
			refuse: vi.fn<() => void>(),
			schedule: (task) => {
				scheduled.add(task);
				return () => {
					scheduled.delete(task);
				};
			},
			update: vi.fn<() => void>(),
		});
		await drafts.open("first");
		local = { ...pin, userComment: "bad\tcomment" };
		drafts.edit();
		const pending = drafts.flush();
		local = pin;
		drafts.edit();
		refusal.resolve({ kind: "error", reason: "invalid" });
		await pending;
		expect({ pending: scheduled.size, content: drafts.editor?.content }).toStrictEqual({ pending: 1, content: pin });
	});

	it.each([
		{ remote: saved, expected: passage },
		{ remote: initial, expected: blank },
	])(
		"retains a recovered Add through a failed load and a subsequent $remote.draft.status reply",
		async ({ remote, expected }) => {
			const restored: DraftContent[] = [];
			const replies = [undefined, { ...remote, kind: "draft" as const, operation: newOperationId() }];
			const drafts = new ViewerAutosave({
				request: () => Promise.resolve(replies.shift()),
				content: () => pin,
				restore: (content) => {
					restored.push(content);
				},
				refuse: () => {
					throw new Error("Unexpected refusal");
				},
				schedule: () => {
					throw new Error("Unresolved drafts must not autosave");
				},
				update: vi.fn<() => void>(),
			});
			await drafts.open("first", "recover");
			expect(drafts.status).toBe("failed");
			drafts.stop();
			await drafts.open("second");
			expect({ restored, state: drafts.editor?.state }).toStrictEqual({
				restored: [pin],
				state: { kind: "conflict", saved: expected },
			});
		},
	);
});

describe("paired draft sessions", () => {
	const current = { ...initial, kind: "draft", operation: newOperationId() } as const;
	const earlier = { kind: "earlier-draft", owner: current.owner, draft: { status: "saved", ...passage } } as const;

	function setup() {
		let local: DraftContent = blank;
		const request = vi.fn<ConstructorParameters<typeof ViewerAutosave>[0]["request"]>().mockResolvedValueOnce(current);
		const refuse = vi.fn<() => void>();
		const drafts = new ViewerAutosave({
			request,
			content: () => local,
			restore: (content) => {
				local = content;
			},
			refuse,
			schedule: () => () => {},
			update: vi.fn<() => void>(),
		});
		return {
			drafts,
			request,
			refuse,
			content: () => local,
			edit: (content: DraftContent) => {
				local = content;
				drafts.edit();
			},
		};
	}

	it.each([passage, pin])("keeps a blank editor’s $target.kind after pairing again", async ({ target }) => {
		const { drafts, request, edit, content } = setup();
		const selected = { userComment: "", target };
		request.mockResolvedValueOnce({ ...current, operation: newOperationId() });
		await drafts.open("first");
		edit(selected);
		await drafts.open("next");
		await drafts.flush();
		expect({
			local: content(),
			state: drafts.editor?.state,
			actions: request.mock.calls.map(([input]) => input.action),
		}).toStrictEqual({ local: selected, state: { kind: "clean", revision: 0 }, actions: ["draft", "draft"] });
	});

	it.each([
		{ change: "owner", next: { ...initial, owner: "b".repeat(64) }, expected: blank },
		{ change: "revision", next: { ...initial, draft: { status: "empty", revision: 2 } }, expected: blank },
		{ change: "saved draft", next: saved, expected: passage },
	] as const)("clears a blank editor’s selection when the $change changes", async ({ next, expected }) => {
		const { drafts, request, edit, content } = setup();
		request.mockResolvedValueOnce({ ...next, kind: "draft", operation: newOperationId() });
		await drafts.open("first");
		edit({ ...pin, userComment: "" });
		await drafts.open("next");
		expect({ local: content(), state: drafts.editor?.state }).toStrictEqual({
			local: expected,
			state: { kind: "clean", revision: next.draft.revision },
		});
	});

	it.each([
		{ choice: "local", expected: { local: pin, state: { kind: "dirty" } } },
		{ choice: "saved", expected: { local: blank, state: { kind: "clean", revision: 0 } } },
	] as const)(
		"requires a choice before moving unsaved text to another point ($choice)",
		async ({ choice, expected }) => {
			const { drafts, request, edit, content, refuse } = setup();
			const next = { ...current, owner: "b".repeat(64), operation: newOperationId() };
			request.mockResolvedValueOnce(next);
			await drafts.open("first");
			edit(pin);
			await drafts.open("next");
			await drafts.flush();
			expect({
				local: content(),
				status: drafts.status,
				calls: request.mock.calls.length,
				errors: refuse.mock.calls,
			}).toStrictEqual({ local: pin, status: "moved", calls: 2, errors: [] });
			drafts.resolve(choice);
			expect({ local: content(), state: drafts.editor?.state }).toStrictEqual(expected);
		},
	);

	it("waits for the latest edit when Close interrupts Add during an earlier save", async () => {
		const { drafts, request, edit } = setup();
		const first = Promise.withResolvers<ViewerDraftReply>();
		const second = Promise.withResolvers<ViewerDraftReply>();
		const started = Promise.withResolvers<void>();
		request.mockReturnValueOnce(first.promise).mockImplementationOnce(() => {
			started.resolve();
			return second.promise;
		});
		await drafts.open("first");
		edit(passage);
		const saving = drafts.flush();
		edit(pin);
		const adding = drafts.flush();
		async function close() {
			await drafts.flush();
			return drafts.editor?.state;
		}
		const closed = close();
		first.resolve({ ...saved, kind: "draft", operation: newOperationId() });
		await started.promise;
		await saving;
		second.resolve({ ...current, operation: newOperationId(), draft: { status: "saved", revision: 2, ...pin } });
		await adding;
		await expect(closed).resolves.toStrictEqual({ kind: "clean", revision: 2 });
	});

	it.each([1, 2])("keeps later edits private after a competing save at revision %i", async (revision) => {
		const { drafts, request, edit, content } = setup();
		const pending = Promise.withResolvers<{ kind: "error"; reason: "conflict" }>();
		request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
			...current,
			operation: newOperationId(),
			draft: { status: "saved", revision, ...passage },
		});
		await drafts.open("first");
		edit(passage);
		const saving = drafts.flush();
		edit(pin);
		pending.resolve({ kind: "error", reason: "conflict" });
		await saving;
		await drafts.flush();
		expect({
			local: content(),
			state: drafts.editor?.state,
			actions: request.mock.calls.map(([input]) => input.action),
		}).toStrictEqual({
			local: pin,
			state: { kind: "conflict", saved: passage },
			actions: ["draft", "save-draft", "draft"],
		});
	});

	it("offers the new passage for a draft saved since the empty editor closed", async () => {
		const { drafts, request, content } = setup();
		const document = { userComment: passage.userComment, target: { kind: "document" } } as const;
		request.mockResolvedValueOnce({
			...current,
			operation: newOperationId(),
			draft: { status: "saved", revision: 1, ...document },
		});
		await drafts.open("first");
		drafts.stop();
		await drafts.open("next", { kind: "quote", quote: { start: 0, end: 3, exact: "Cat" } });
		expect({ local: content(), state: drafts.editor?.state }).toStrictEqual({
			local: passage,
			state: { kind: "conflict", saved: document },
		});
	});

	it("previews without editing and copies only on request with the current revision and operation", async () => {
		const { drafts, request, content } = setup();
		request
			.mockResolvedValueOnce(earlier)
			.mockResolvedValueOnce(earlier)
			.mockResolvedValueOnce({
				...saved,
				kind: "draft",
				operation: newOperationId(),
			});
		await drafts.open("first");
		await drafts.findEarlier();
		expect({ preview: drafts.earlier, local: content() }).toStrictEqual({
			preview: { kind: "found", content: passage },
			local: blank,
		});
		drafts.dismissEarlier();
		await drafts.copyEarlier();
		expect(content()).toStrictEqual(blank);
		await drafts.findEarlier();
		await drafts.copyEarlier();
		expect({
			local: content(),
			canFind: drafts.canFindEarlier,
			state: drafts.editor?.state,
			requests: request.mock.calls.map(([input]) => input),
		}).toStrictEqual({
			local: passage,
			canFind: false,
			state: { kind: "clean", revision: 1 },
			requests: [
				{ action: "draft", capability: "first" },
				{ action: "earlier-draft", capability: "first" },
				{ action: "earlier-draft", capability: "first" },
				{
					action: "save-draft",
					capability: "first",
					operation: current.operation,
					revision: 0,
					comment: passage.userComment,
					quote: { start: 0, end: 3, exact: "Cat" },
				},
			],
		});
	});

	it.each(["edit", "reopen"] as const)(
		"ignores an old result after %s even if the editor is blank again",
		async (change) => {
			const { drafts, request, edit, content } = setup();
			const delayed = Promise.withResolvers<typeof earlier>();
			request.mockReturnValueOnce(delayed.promise);
			await drafts.open("first");
			const pending = drafts.findEarlier();
			const advance = {
				edit: () => {
					edit(pin);
					edit(blank);
				},
				reopen: () => {
					request.mockResolvedValueOnce(current);
					return drafts.open("second");
				},
			};
			await advance[change]();
			request.mockResolvedValueOnce({ ...earlier, draft: { status: "empty" } });
			await drafts.findEarlier();
			delayed.resolve(earlier);
			await pending;
			await drafts.copyEarlier();
			expect({ preview: drafts.earlier, local: content() }).toStrictEqual({ preview: { kind: "empty" }, local: blank });
		},
	);

	it("keeps both drafts when another tab saves after the preview", async () => {
		const { drafts, request, content } = setup();
		request
			.mockResolvedValueOnce(earlier)
			.mockResolvedValueOnce({ kind: "error", reason: "conflict" })
			.mockResolvedValueOnce({
				...current,
				operation: newOperationId(),
				draft: { status: "saved", revision: 1, ...pin },
			});
		await drafts.open("first");
		await drafts.findEarlier();
		await drafts.copyEarlier();
		expect({ state: drafts.editor?.state, local: content(), preview: drafts.earlier }).toStrictEqual({
			state: { kind: "conflict", saved: pin },
			local: passage,
			preview: { kind: "idle" },
		});
	});

	it("refuses a result for another owner", async () => {
		const { drafts, request, refuse, content } = setup();
		request.mockResolvedValueOnce({ ...earlier, owner: "b".repeat(64) });
		await drafts.open("first");
		await drafts.findEarlier();
		await drafts.copyEarlier();
		expect({ refusals: refuse.mock.calls, local: content() }).toStrictEqual({
			refusals: [["binding-changed"]],
			local: blank,
		});
	});

	it("hides the offer after an edit and after a discard", async () => {
		const { drafts, request, edit, content } = setup();
		request.mockResolvedValueOnce(earlier).mockResolvedValueOnce({
			...current,
			draft: { status: "empty", revision: 1 },
		});
		await drafts.open("first");
		await drafts.findEarlier();
		edit(pin);
		expect(drafts.canFindEarlier).toBe(false);
		await drafts.copyEarlier();
		expect(content()).toStrictEqual(pin);
		await drafts.flush("discard");
		await drafts.findEarlier();
		expect({ canFind: drafts.canFindEarlier, local: content(), preview: drafts.earlier }).toStrictEqual({
			canFind: false,
			local: blank,
			preview: { kind: "idle" },
		});
	});
});
