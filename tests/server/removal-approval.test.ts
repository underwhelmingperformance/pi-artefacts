import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import { appDataInspectionSelection } from "../../src/domain/app-data-selection.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { presentRemovalApproval, RemovalApprovalError } from "../../src/server/removal-approval.ts";
import type {
	RemovalApprovalDependencies,
	RemovalApprovalExchange,
	RemovalApprovalListener,
	RemovalApprovalRequest,
} from "../../src/server/removal-approval.ts";

const uuid = "12345678-1234-4234-8234-123456789abc";
const origin = "http://127.0.0.1:4321";
const approvalTimeoutMs = 2 * 60_000;
const selection = appDataInspectionSelection({
	bindingId: `binding_${uuid}`,
	expectedBindingGeneration: `generation_${uuid}`,
	ref: { artefactId: `artefact_${uuid}`, version: 2 },
});

function fixture(handoff: () => Promise<void> = () => Promise.resolve()) {
	const operationId = parseIdentifier("operation", `operation_${uuid}`);
	if (!operationId.ok) {
		throw new Error("Invalid fixture ID");
	}
	const owner = new AbortController();
	const expiry = Promise.withResolvers<() => void>();
	const launched = Promise.withResolvers<URL>();
	const keys = ["a".repeat(64), "b".repeat(64)];
	const disposeExpiry = vi.fn<() => void>();
	let now = 100;
	const opened = vi.fn<RemovalApprovalDependencies["open"]>((url, _signal, requireCurrent) => {
		requireCurrent();
		launched.resolve(new URL(url));
		return handoff();
	});
	const diagnose = vi.fn<(error: Readonly<Error>) => void>();
	const request = {
		display: {
			selection,
			title: "Local tracker",
			documentCount: 3,
			publishedAt: "2026-01-12 11:15:22.345 UTC",
			operationId: operationId.value,
		},
		signal: owner.signal,
		requireCurrent: () => {},
		admitForm: (admit) => {
			admit();
			return Promise.resolve();
		},
		diagnose,
	} satisfies RemovalApprovalRequest;
	const host = {
		open: opened,
		capability: () => keys.shift() ?? "",
		monotonicNow: () => now,
		scheduleExpiry: (expire: () => void) => {
			expiry.resolve(expire);
			return disposeExpiry;
		},
	};
	const elapse = () => {
		now += approvalTimeoutMs;
	};
	return {
		cancel: () => {
			owner.abort();
		},
		request,
		host,
		diagnose,
		launched: launched.promise,
		disposeExpiry,
		elapse,
		expire: async () => {
			const expire = await expiry.promise;
			elapse();
			expire();
		},
	};
}

function exchange(path: string, overrides: Readonly<Partial<RemovalApprovalExchange>> = {}) {
	const respond = vi.fn<RemovalApprovalExchange["respond"]>(() => Promise.resolve(true));
	return {
		method: "GET",
		target: path,
		rawHeaders: ["Host", new URL(origin).host],
		disconnected: new AbortController().signal,
		readBody: () => Promise.resolve(""),
		respond,
		...overrides,
	};
}

function decisionPath(body: string | undefined): string {
	const path = body?.match(/<form method="post" action="(?<action>[^"]+)"/u)?.groups?.["action"];
	if (path === undefined) {
		throw new Error("No decision action in the issued review");
	}
	return path;
}

function removalSubmission(
	url: Readonly<Pick<URL, "host" | "origin">>,
	path: string,
	respond: RemovalApprovalExchange["respond"],
) {
	return exchange(path, {
		method: "POST",
		rawHeaders: [
			"Host",
			url.host,
			"Origin",
			url.origin,
			"Content-Type",
			"application/x-www-form-urlencoded",
			"Content-Length",
			"15",
		],
		readBody: () => Promise.resolve("decision=remove"),
		respond,
	});
}

const interruptions = [
	{
		decision: "cancelled",
		interrupt: (pending: Readonly<Pick<ReturnType<typeof fixture>, "cancel">>) => {
			pending.cancel();
			return Promise.resolve();
		},
	},
	{
		decision: "expired",
		interrupt: (pending: Readonly<Pick<ReturnType<typeof fixture>, "expire">>) => pending.expire(),
	},
];

const drainage = [
	{ decision: "approved", during: "without interruption", interrupt: () => Promise.resolve() },
	...interruptions.map((entry) => ({ ...entry, during: "after an interruption" })),
	{
		decision: "expired",
		during: "with expiry wake pending",
		interrupt: (pending: Readonly<Pick<ReturnType<typeof fixture>, "elapse">>) => {
			pending.elapse();
			return Promise.resolve();
		},
	},
];

type RemovalPhase = "POST body drain" | "POST acknowledgement drain" | "desktop handoff";

function elapseDuring(phase: RemovalPhase, elapse: () => void): (current: RemovalPhase) => void {
	return (current) => {
		if (current === phase) {
			elapse();
		}
	};
}

const lateHandoffs = [
	{
		late: "succeeds",
		settle: (handoff: Readonly<PromiseWithResolvers<void>>) => {
			handoff.resolve();
		},
	},
	{
		late: "fails",
		settle: (handoff: Readonly<PromiseWithResolvers<void>>) => {
			handoff.reject(new Error("Late handoff failure"));
		},
	},
];

describe(presentRemovalApproval, () => {
	it("rejects a malformed display before opening a listener", async () => {
		const { request, host, disposeExpiry } = fixture();
		const display = { ...request.display };
		Object.defineProperty(display, "operationId", { value: "broken" });
		const listen = vi.fn<RemovalApprovalListener>();
		await expect(presentRemovalApproval({ ...request, display }, { ...host, listen })).rejects.toBeInstanceOf(
			InputValidationError,
		);
		expect(listen).not.toHaveBeenCalled();
		expect(host.open).not.toHaveBeenCalled();
		expect(disposeExpiry).not.toHaveBeenCalled();
	});

	it("returns a listener startup failure without calling the opener and clears expiry", async () => {
		const { request, host, disposeExpiry } = fixture();
		const failure = new Error("The approval listener could not start");
		await expect(presentRemovalApproval(request, { ...host, listen: () => Promise.reject(failure) })).rejects.toBe(
			failure,
		);
		expect(host.open).not.toHaveBeenCalled();
		expect(disposeExpiry.mock.calls).toStrictEqual([[]]);
	});

	it.each(interruptions)("keeps a listener startup failure after the approval is $decision", async ({ interrupt }) => {
		const pending = fixture();
		const failure = new Error("The approval listener could not start");
		const start = Promise.withResolvers<Awaited<ReturnType<RemovalApprovalListener>>>();
		const started = Promise.withResolvers<void>();
		const result = presentRemovalApproval(pending.request, {
			...pending.host,
			listen: () => {
				started.resolve();
				return start.promise;
			},
		});
		const observed = Promise.allSettled([result]);
		await started.promise;
		await interrupt(pending);
		start.reject(failure);
		await expect(observed).resolves.toStrictEqual([{ status: "rejected", reason: failure }]);
		expect(pending.host.open).not.toHaveBeenCalled();
		expect(pending.disposeExpiry.mock.calls).toStrictEqual([[]]);
	});

	it("keeps a recorded opener failure when listener disposal fails during cancellation", async () => {
		const openerFailure = new RemovalApprovalError("The approval could not open", new TypeError("Invalid handoff"));
		const closeFailure = new TypeError("The approval listener could not close");
		const { cancel, request, host, disposeExpiry } = fixture(() => Promise.reject(openerFailure));
		const close = vi.fn<() => Promise<void>>(() => {
			cancel();
			return Promise.reject(closeFailure);
		});
		const [result] = await Promise.allSettled([
			presentRemovalApproval(request, { ...host, listen: () => Promise.resolve({ origin, close }) }),
		]);
		expect({ disposal: close.mock.calls, expiry: disposeExpiry.mock.calls }).toStrictEqual({
			disposal: [[]],
			expiry: [[]],
		});
		expect(result).toStrictEqual({
			status: "rejected",
			reason: new AggregateError(
				[openerFailure, closeFailure],
				"Application data approval and listener disposal failed",
				{
					cause: openerFailure,
				},
			),
		});
	});

	it("does not use a late listener when the owner cancels during startup", async () => {
		const { cancel, request, host, disposeExpiry } = fixture();
		const start = Promise.withResolvers<Awaited<ReturnType<RemovalApprovalListener>>>();
		const close = vi.fn<() => Promise<void>>(() => Promise.resolve());
		const started = Promise.withResolvers<void>();
		const result = presentRemovalApproval(request, {
			...host,
			listen: () => {
				started.resolve();
				return start.promise;
			},
		});
		await started.promise;
		cancel();
		start.resolve({ origin, close });
		await expect(result).resolves.toBe("cancelled");
		expect(host.open).not.toHaveBeenCalled();
		expect(close.mock.calls).toStrictEqual([[]]);
		expect(disposeExpiry.mock.calls).toStrictEqual([[]]);
	});

	it("requires the checked caller to admit the exact form", async () => {
		const { request, host, launched } = fixture();
		const started = Promise.withResolvers<Parameters<RemovalApprovalListener>[0]>();
		const result = presentRemovalApproval(
			{ ...request, admitForm: () => Promise.resolve() },
			{
				...host,
				listen: (handle) => {
					started.resolve(handle);
					return Promise.resolve({ origin, close: () => Promise.resolve() });
				},
			},
		);
		const observed = Promise.allSettled([result]);
		const url = await launched;
		const review = exchange(url.pathname);
		const handle = await started.promise;
		await handle(review);
		expect(review.respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 404 }));
		await observed;
		await expect(result).rejects.toBeInstanceOf(RemovalApprovalError);
	});

	it.each([
		{
			when: "before admission",
			expectedAdmitted: false,
			admitWithElapsedTime: (admit: () => void, elapse: () => void) => {
				elapse();
				admit();
			},
		},
		{
			when: "after admission",
			expectedAdmitted: true,
			admitWithElapsedTime: (admit: () => void, elapse: () => void) => {
				admit();
				elapse();
			},
		},
	])(
		"does not issue a form if the deadline elapses $when with expiry wake pending",
		async ({ admitWithElapsedTime, expectedAdmitted }) => {
			let admitted = false;
			const pending = fixture();
			const started = Promise.withResolvers<Parameters<RemovalApprovalListener>[0]>();
			const result = presentRemovalApproval(
				{
					...pending.request,
					admitForm: (admit) => {
						admitWithElapsedTime(() => {
							admit();
							admitted = true;
						}, pending.elapse);
						return Promise.resolve();
					},
				},
				{
					...pending.host,
					listen: (handle) => {
						started.resolve(handle);
						return Promise.resolve({ origin, close: () => Promise.resolve() });
					},
				},
			);
			try {
				const url = await pending.launched;
				const handle = await started.promise;
				const respond = vi.fn<RemovalApprovalExchange["respond"]>(() => Promise.resolve(true));
				await handle(exchange(url.pathname, { respond }));
				expect({ admitted, statuses: respond.mock.calls.map(([reply]) => reply.status) }).toStrictEqual({
					admitted: expectedAdmitted,
					statuses: [404],
				});
				await expect(result).resolves.toBe("expired");
			} finally {
				pending.cancel();
				await Promise.allSettled([result]);
			}
		},
	);

	it.each([
		{ phase: "POST body drain", expectedStatus: 404, abortedBeforeHandoff: true },
		{ phase: "POST acknowledgement drain", expectedStatus: 200, abortedBeforeHandoff: true },
		{ phase: "desktop handoff", expectedStatus: 200, abortedBeforeHandoff: false },
	] as const)(
		"expires a removal during $phase with expiry wake pending",
		async ({ phase, expectedStatus, abortedBeforeHandoff }) => {
			const handoff = Promise.withResolvers<void>();
			const pending = fixture(() => handoff.promise);
			const elapseAt = elapseDuring(phase, pending.elapse);
			const started = Promise.withResolvers<Parameters<RemovalApprovalListener>[0]>();
			const result = presentRemovalApproval(pending.request, {
				...pending.host,
				listen: (handle) => {
					started.resolve(handle);
					return Promise.resolve({ origin, close: () => Promise.resolve() });
				},
			});
			try {
				const url = await pending.launched;
				const handle = await started.promise;
				const review = vi.fn<RemovalApprovalExchange["respond"]>(() => Promise.resolve(true));
				await handle(exchange(url.pathname, { respond: review }));
				const respond = vi.fn<RemovalApprovalExchange["respond"]>(() => {
					elapseAt("POST acknowledgement drain");
					return Promise.resolve(true);
				});
				await handle({
					...removalSubmission(url, decisionPath(review.mock.calls[0]?.[0].body), respond),
					readBody: () => {
						elapseAt("POST body drain");
						return Promise.resolve("decision=remove");
					},
				});
				expect({
					statuses: respond.mock.calls.map(([reply]) => reply.status),
					aborted: pending.host.open.mock.calls[0]?.[1].aborted,
				}).toStrictEqual({ statuses: [expectedStatus], aborted: abortedBeforeHandoff });
				elapseAt("desktop handoff");
				handoff.resolve();
				await expect(result).resolves.toBe("expired");
			} finally {
				pending.cancel();
				handoff.resolve();
				await Promise.allSettled([result]);
			}
		},
	);

	it.each(drainage)(
		"waits for response and listener drainage before returning $decision $during",
		async ({ decision, interrupt }) => {
			const pending = fixture();
			const started = Promise.withResolvers<Parameters<RemovalApprovalListener>[0]>();
			const closure = Promise.withResolvers<void>();
			const closing = Promise.withResolvers<void>();
			const response = Promise.withResolvers<boolean>();
			const responding = Promise.withResolvers<void>();
			let settled = false;
			const result = (async () => {
				try {
					return await presentRemovalApproval(pending.request, {
						...pending.host,
						listen: (handle) => {
							started.resolve(handle);
							return Promise.resolve({
								origin,
								close: () => {
									closing.resolve();
									return closure.promise;
								},
							});
						},
					});
				} finally {
					settled = true;
				}
			})();
			try {
				const url = await pending.launched;
				const handle = await started.promise;
				const respond = vi.fn<RemovalApprovalExchange["respond"]>(() => Promise.resolve(true));
				await handle(exchange(url.pathname, { respond }));
				const form = respond.mock.calls[0]?.[0].body;
				const posted = handle(
					removalSubmission(url, decisionPath(form), () => {
						responding.resolve();
						return response.promise;
					}),
				);
				await responding.promise;
				expect(settled).toBe(false);
				response.resolve(true);
				await posted;
				await closing.promise;
				expect(settled).toBe(false);
				await interrupt(pending);
				closure.resolve();
				await expect(result).resolves.toBe(decision);
			} finally {
				pending.cancel();
				response.resolve(false);
				closure.resolve();
				await Promise.allSettled([result]);
			}
		},
	);

	it.each(interruptions)(
		"keeps $decision while reporting an opener failure during listener drainage",
		async ({ decision, interrupt }) => {
			const handedOff = Promise.withResolvers<void>();
			const pending = fixture(() => handedOff.promise);
			const failure = new Error("Independent opener failure");
			const closing = Promise.withResolvers<void>();
			const closed = Promise.withResolvers<void>();
			const result = presentRemovalApproval(pending.request, {
				...pending.host,
				listen: () =>
					Promise.resolve({
						origin,
						close: () => {
							closing.resolve();
							return closed.promise;
						},
					}),
			});
			try {
				await pending.launched;
				await interrupt(pending);
				await closing.promise;
				handedOff.reject(failure);
				closed.resolve();
				await expect(result).resolves.toBe(decision);
				expect(pending.diagnose.mock.calls).toStrictEqual([[failure]]);
			} finally {
				pending.cancel();
				handedOff.resolve();
				closed.resolve();
				await Promise.allSettled([result]);
			}
		},
	);

	it.each([
		{ kind: "exact", createFailure: (exact: Readonly<Error>) => exact, expectedDiagnostics: () => [] },
		{
			kind: "lookalike",
			createFailure: (exact: Readonly<Error>) => new RemovalApprovalError(exact.message),
			expectedDiagnostics: (failure: Readonly<Error>) => [[failure]],
		},
	])(
		"only suppresses exact opener revocation after completion ($kind)",
		async ({ createFailure, expectedDiagnostics }) => {
			const handedOff = Promise.withResolvers<void>();
			const pending = fixture(() => handedOff.promise);
			const result = presentRemovalApproval(pending.request, {
				...pending.host,
				listen: () => Promise.resolve({ origin, close: () => Promise.resolve() }),
			});
			try {
				await pending.launched;
				pending.cancel();
				await expect(result).resolves.toBe("cancelled");
				const signal = pending.host.open.mock.calls[0]?.[1];
				const exact: unknown = signal?.reason;
				assert.ok(Error.isError(exact));
				const failure = createFailure(exact);
				handedOff.reject(failure);
				await Promise.allSettled([handedOff.promise]);
				expect(pending.diagnose.mock.calls).toStrictEqual(expectedDiagnostics(failure));
			} finally {
				pending.cancel();
				handedOff.resolve();
				await Promise.allSettled([result]);
			}
		},
	);

	it.each(
		interruptions.flatMap(({ decision, interrupt }) =>
			lateHandoffs.map(({ late, settle }) => ({ decision, interrupt, late, settle })),
		),
	)(
		"returns $decision after listener drainage even if the pending opener later $late",
		async ({ decision, interrupt, settle }) => {
			const handoff = Promise.withResolvers<void>();
			const pending = fixture(() => handoff.promise);
			const requireCurrent = vi.fn<() => void>();
			const started = Promise.withResolvers<Parameters<RemovalApprovalListener>[0]>();
			const closing = Promise.withResolvers<void>();
			const drained = Promise.withResolvers<void>();
			const result = presentRemovalApproval(
				{ ...pending.request, requireCurrent },
				{
					...pending.host,
					listen: (handle) => {
						started.resolve(handle);
						return Promise.resolve({
							origin,
							close: () => {
								closing.resolve();
								return drained.promise;
							},
						});
					},
				},
			);
			try {
				const url = await pending.launched;
				const handle = await started.promise;
				const respond = vi.fn<RemovalApprovalExchange["respond"]>(() => Promise.resolve(true));
				await handle(exchange(url.pathname, { respond }));
				const form = respond.mock.calls[0]?.[0].body;
				const acknowledged = vi.fn<RemovalApprovalExchange["respond"]>(() => Promise.resolve(true));
				await handle(removalSubmission(url, decisionPath(form), acknowledged));
				expect({
					statuses: acknowledged.mock.calls.map(([response]) => response.status),
					result: await Promise.race([result, setImmediate("pending")]),
				}).toStrictEqual({ statuses: [200], result: "pending" });

				await interrupt(pending);
				const [opened] = pending.host.open.mock.calls;
				expect(() => opened?.[2]()).toThrow(RemovalApprovalError);
				await closing.promise;
				expect({
					aborted: opened?.[1].aborted,
					result: await Promise.race([result, setImmediate("pending")]),
					disposals: pending.disposeExpiry.mock.calls.length,
				}).toStrictEqual({ aborted: true, result: "pending", disposals: 0 });

				drained.resolve();
				expect({
					result: await Promise.race([result, setImmediate("pending")]),
					disposals: pending.disposeExpiry.mock.calls.length,
				}).toStrictEqual({ result: decision, disposals: 1 });

				requireCurrent.mockClear();
				settle(handoff);
				await setImmediate();
				expect(requireCurrent).not.toHaveBeenCalled();
			} finally {
				pending.cancel();
				drained.resolve();
				handoff.resolve();
				await Promise.allSettled([result]);
			}
		},
	);
});
