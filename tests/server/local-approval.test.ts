import assert from "node:assert/strict";

import { describe, expect, it, vi } from "vitest";

import { presentLocalApproval } from "../../src/server/local-approval.ts";
import type {
	LocalApprovalDecision,
	LocalApprovalDependencies,
	LocalApprovalExchange,
	LocalApprovalListener,
	LocalApprovalRequest,
} from "../../src/server/local-approval.ts";

class ApprovalError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "ApprovalError";
	}
}

const display = "request";
const plan = {
	view: {
		title: "Approve request",
		action: "approve",
		details: () => "",
		cancellationMessage: "Request cancelled.",
	},
	checkDisplay: () => display,
	Failure: ApprovalError,
	messages: {
		inactive: "This request is no longer active",
		unexpectedFailure: "This request failed",
		failureWithDisposal: "This request and its listener disposal failed",
	},
};

describe(presentLocalApproval, () => {
	const invalidAction = "The approval action must be a nonempty string of lowercase ASCII letters";

	it.each([
		["cancel", "The approval action is reserved for cancellation"],
		["", invalidAction],
		["Remove", invalidAction],
		["re move", invalidAction],
		["remove\n", invalidAction],
		["remové", invalidAction],
		["re-move", invalidAction],
		["remove2", invalidAction],
		[undefined, invalidAction],
	])("rejects action %j before invoking any dependencies", async (action, message) => {
		const effect = vi.fn<() => never>(() => {
			throw new Error("Unexpected approval effect");
		});
		const view = { ...plan.view, details: effect };
		Object.defineProperty(view, "action", { value: action });
		const [result] = await Promise.allSettled([
			presentLocalApproval(
				{
					display,
					signal: new AbortController().signal,
					requireCurrent: effect,
					admitForm: effect,
					diagnose: effect,
				},
				{ open: effect, listen: effect, capability: effect, monotonicNow: effect, scheduleExpiry: effect },
				{ ...plan, view, checkDisplay: effect },
			),
		]);
		expect({ result, effects: effect.mock.calls }).toStrictEqual({
			result: { status: "rejected", reason: new ApprovalError(message) },
			effects: [],
		});
	});

	it.each([
		["decision=approve", 16, "approved", "Return to Pi to see the outcome."],
		["decision=cancel", 15, "cancelled", "Request cancelled."],
	] satisfies readonly [string, number, LocalApprovalDecision, string][])(
		"acknowledges %s from a checked form using the captured action",
		async (body, length, decision, message) => {
			const readAction = vi.fn<() => string>().mockReturnValueOnce("approve").mockReturnValue("confirm");
			const view = {
				...plan.view,
				get action() {
					return readAction();
				},
			};
			const origin = "http://127.0.0.1:4321";
			const owner = new AbortController();
			const listening = Promise.withResolvers<Parameters<LocalApprovalListener>[0]>();
			const opened = Promise.withResolvers<URL>();
			const capability = vi
				.fn<LocalApprovalDependencies["capability"]>()
				.mockReturnValueOnce("a".repeat(64))
				.mockReturnValueOnce("b".repeat(64));
			const admitForm = vi.fn<LocalApprovalRequest<string>["admitForm"]>((admit) => {
				admit();
				return Promise.resolve();
			});
			const result = presentLocalApproval(
				{ display, signal: owner.signal, requireCurrent: () => {}, admitForm, diagnose: () => {} },
				{
					listen: (handle) => {
						listening.resolve(handle);
						return Promise.resolve({ origin, close: () => Promise.resolve() });
					},
					open: (url, _signal, requireCurrent) => {
						requireCurrent();
						opened.resolve(new URL(url));
						return Promise.resolve();
					},
					capability,
					monotonicNow: () => 0,
					scheduleExpiry: () => () => {},
				},
				{ ...plan, view },
			);
			try {
				const [handle, review] = await Promise.all([listening.promise, opened.promise]);
				const respondToReview = vi.fn<LocalApprovalExchange["respond"]>(() => Promise.resolve(true));
				await handle({
					method: "GET",
					target: review.pathname,
					rawHeaders: ["Host", review.host],
					disconnected: new AbortController().signal,
					readBody: () => Promise.resolve(""),
					respond: respondToReview,
				});
				expect({
					admissions: admitForm.mock.calls.length,
					statuses: respondToReview.mock.calls.map(([response]) => response.status),
				}).toStrictEqual({ admissions: 1, statuses: [200] });
				const form = respondToReview.mock.calls[0]?.[0].body;
				expect(form).toContain('name="decision" value="approve"');
				const action = form?.match(/<form method="post" action="(?<action>[^"]+)"/u)?.groups?.["action"];
				assert.ok(action !== undefined, "No decision action in the issued review");

				const readBody = vi.fn<LocalApprovalExchange["readBody"]>(() => Promise.resolve(body));
				const acknowledge = vi.fn<LocalApprovalExchange["respond"]>(() => Promise.resolve(true));
				await handle({
					method: "POST",
					target: action,
					rawHeaders: [
						"Host",
						review.host,
						"Origin",
						review.origin,
						"Content-Type",
						"application/x-www-form-urlencoded",
						"Content-Length",
						String(length),
					],
					disconnected: new AbortController().signal,
					readBody,
					respond: acknowledge,
				});
				expect({
					actionReads: readAction.mock.calls,
					reads: readBody.mock.calls,
					statuses: acknowledge.mock.calls.map(([response]) => response.status),
				}).toStrictEqual({ actionReads: [[]], reads: [[length]], statuses: [200] });
				expect(acknowledge.mock.calls[0]?.[0].body).toContain(`<h1>Response received</h1><p>${message}</p>`);
				await expect(result).resolves.toStrictEqual(decision);
			} finally {
				owner.abort();
				await Promise.allSettled([result]);
			}
		},
	);

	it("uses the caller's diagnostics without losing the original failures", async () => {
		const cause = "Desktop handoff failed";
		const disposal = new TypeError("Listener disposal failed");
		const diagnose = vi.fn<(failure: Readonly<Error>) => void>();
		const capability = vi
			.fn<LocalApprovalDependencies["capability"]>()
			.mockReturnValueOnce("a".repeat(64))
			.mockReturnValueOnce("b".repeat(64));
		const open = vi.fn<LocalApprovalDependencies["open"]>(() => {
			const handoff = Promise.withResolvers<void>();
			handoff.reject(cause);
			return handoff.promise;
		});
		const [result] = await Promise.allSettled([
			presentLocalApproval(
				{
					display,
					signal: new AbortController().signal,
					requireCurrent: () => {},
					admitForm: () => Promise.resolve(),
					diagnose,
				},
				{
					capability,
					listen: () => Promise.resolve({ origin: "http://127.0.0.1:4321", close: () => Promise.reject(disposal) }),
					monotonicNow: () => 0,
					scheduleExpiry: () => () => {},
					open,
				},
				plan,
			),
		]);
		const inactive: unknown = open.mock.calls[0]?.[1].reason;
		const failure = new ApprovalError("This request failed", cause);
		const aggregate = new AggregateError([failure, disposal], "This request and its listener disposal failed", {
			cause: failure,
		});
		expect({ result, diagnostics: diagnose.mock.calls, inactive }).toStrictEqual({
			result: { status: "rejected", reason: aggregate },
			diagnostics: [[aggregate]],
			inactive: new ApprovalError("This request is no longer active"),
		});
	});
});
