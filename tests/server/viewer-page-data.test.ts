import { describe, expect, it, vi } from "vitest";

import { AppDataConflictError } from "../../src/domain/app-data.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { decodePageDataReply } from "../../src/protocol/page-data.ts";
import type { LocalApprovalExchange } from "../../src/server/local-approval.ts";
import { ViewerPageData } from "../../src/server/viewer-page-data.ts";
import type { PageDataGrant } from "../../src/service/app-data-service.ts";
import { AppDataAuthorityError } from "../../src/service/app-data-service.ts";

const origin = "http://127.0.0.1:4567";
const token = "a".repeat(64);
const second = "b".repeat(64);
const incarnation = "12345678-1234-4234-8234-123456789abc";
const document = { key: "notes", revision: 1, value: "one + two! ('~') ☃" };
const operationId = `operation_${incarnation}`;
const receipt = { key: document.key, revision: 2, incarnation };
const read = { action: "get", token, input: { key: document.key } };
const grant = { action: "grant" };
const denied = { status: 403, body: { ok: false, code: "denied" } };

describe("page data responses", () => {
	it.each([
		{ action: "get", value: { token } },
		{ action: "get", value: { document: { ...document, revision: 0 } } },
		{ action: "list", value: { revision: 1, items: [document, {}] } },
		{ action: "list", value: { revision: 1, items: [], nextCursor: 1 } },
		{ action: "update", value: {} },
		{ action: "delete", value: { ...receipt, action: "update" } },
		{ action: "create", value: { ...receipt, action: "create", token } },
	] as const)("rejects an invalid $action result", ({ action, value }) => {
		expect(decodePageDataReply(action, { ok: true, value })).toStrictEqual({ ok: false, code: "unavailable" });
	});

	it.each([
		{ action: "get", value: {} },
		{ action: "get", value: { incarnation, document } },
		{ action: "list", value: { revision: 0, items: [] } },
		{ action: "list", value: { incarnation, revision: 1, items: [document], nextCursor: "more" } },
		{ action: "update", value: { ...receipt, action: "update" } },
	] as const)("accepts a valid $action result", ({ action, value }) => {
		const result = { ok: true, value };
		expect(decodePageDataReply(action, result)).toStrictEqual(result);
	});
});

function page() {
	const controller = new AbortController();
	return {
		controller,
		signal: controller.signal,
		get: vi.fn<PageDataGrant["get"]>(() => Promise.resolve({ incarnation, document })),
		list: vi.fn<PageDataGrant["list"]>(() => Promise.resolve({ incarnation, revision: 1, items: [document] })),
		create: vi.fn<PageDataGrant["create"]>(() => Promise.resolve({ ...receipt, action: "create" })),
		update: vi.fn<PageDataGrant["update"]>(() => Promise.resolve({ ...receipt, action: "update" })),
		delete: vi.fn<PageDataGrant["delete"]>(() => Promise.resolve({ ...receipt, action: "delete" })),
		close: vi.fn<PageDataGrant["close"]>(() => Promise.resolve()),
	};
}

function fixture() {
	const first = page();
	const next = page();
	const approve = vi
		.fn<ConstructorParameters<typeof ViewerPageData>[1]>()
		.mockResolvedValueOnce(first)
		.mockResolvedValueOnce(next);
	const keys = [token, second];
	const route = new ViewerPageData(origin, approve, () => keys.shift() ?? "");
	return { route, first, next, approve, send: (input: unknown) => send(route, input) };
}

interface Headers {
	readonly method?: string;
	readonly origin?: string;
	readonly length?: string;
	readonly extra?: readonly string[];
}

function exchange(request: unknown, options: Headers = {}) {
	const body = new URLSearchParams({ request: JSON.stringify(request) }).toString();
	const controller = new AbortController();
	return {
		method: options.method ?? "POST",
		target: "/page-data",
		rawHeaders: [
			"Host",
			new URL(origin).host,
			"Origin",
			options.origin ?? origin,
			"Content-Type",
			"application/x-www-form-urlencoded",
			"Content-Length",
			options.length ?? String(body.length),
			...(options.extra ?? []),
		],
		controller,
		disconnected: controller.signal,
		readBody: vi.fn<LocalApprovalExchange["readBody"]>(() => Promise.resolve(body)),
		respond: vi.fn<LocalApprovalExchange["respond"]>(() => Promise.resolve(true)),
	};
}

async function send(route: ViewerPageData, input: unknown) {
	const request = exchange(input);
	await route.handle(request);
	const response = request.respond.mock.calls[0]?.[0];
	if (!response) {
		throw new Error("Expected a page data response");
	}
	const body: unknown = JSON.parse(response.body);
	return { status: response.status, body };
}

describe(ViewerPageData, () => {
	it("requires approval for each tab and revokes only the requested token", async () => {
		const viewer = fixture();
		const results = [
			await viewer.send(read),
			await viewer.send(grant),
			await viewer.send(grant),
			await viewer.send({ action: "close", token }),
			await viewer.send(read),
			await viewer.send({ ...read, token: second }),
		];
		expect(results).toStrictEqual([
			denied,
			{ status: 200, body: { ok: true, value: { token } } },
			{ status: 200, body: { ok: true, value: { token: second } } },
			{ status: 200, body: { ok: true, value: {} } },
			denied,
			{ status: 200, body: { ok: true, value: { incarnation, document } } },
		]);
		await viewer.route.close();
		expect({
			first: viewer.first.close.mock.calls,
			next: viewer.next.close.mock.calls,
			reads: viewer.first.get.mock.calls,
		}).toStrictEqual({ first: [[]], next: [[]], reads: [] });
	});

	it.each([
		{ action: "list", input: { limit: 4 }, value: { incarnation, revision: 1, items: [document] } },
		{
			action: "create",
			input: { key: document.key, value: document.value, operationId },
			value: { ...receipt, action: "create" },
		},
		{ action: "update", input: { ...document, incarnation, operationId }, value: { ...receipt, action: "update" } },
		{
			action: "delete",
			input: { key: document.key, revision: 1, incarnation, operationId },
			value: { ...receipt, action: "delete" },
		},
	] as const)(
		"passes only the $action input and a cancellation signal to the grant",
		async ({ action, input, value }) => {
			const viewer = fixture();
			await viewer.send(grant);
			await expect(viewer.send({ action, token, input })).resolves.toStrictEqual({
				status: 200,
				body: { ok: true, value },
			});
			expect(viewer.first[action].mock.calls).toStrictEqual([[input, expect.any(AbortSignal)]]);
			await viewer.route.close();
		},
	);

	it.each([
		{ kind: "GET", method: "GET" },
		{ kind: "wrong origin", origin: "null" },
		{ kind: "duplicate host", extra: ["host", new URL(origin).host] },
		{ kind: "oversize", length: "999999" },
	])("rejects $kind before reading a body", async (invalid) => {
		const viewer = fixture();
		const request = exchange(grant, invalid);
		await viewer.route.handle(request);
		expect({
			read: request.readBody.mock.calls,
			approval: viewer.approve.mock.calls,
			status: request.respond.mock.calls[0]?.[0].status,
		}).toStrictEqual({ read: [], approval: [], status: 400 });
	});

	it.each([
		false,
		{ ...grant, token },
		{ action: "get", input: {} },
		{ action: "close", token, input: {} },
		{ ...read, action: "inspect" },
		{ ...read, selection: {} },
	])("rejects a malformed envelope %j", async (input) => {
		const viewer = fixture();
		await expect(viewer.send(input)).resolves.toStrictEqual({ status: 400, body: { ok: false, code: "invalid" } });
		expect(viewer.approve.mock.calls).toStrictEqual([]);
	});

	it.each([
		{ error: new AppDataConflictError("record"), code: "conflict", status: 409 },
		{ error: new InputValidationError("private details"), code: "invalid", status: 400 },
		{ error: new InputLimitError("canonicalBytes", 1, 2), code: "invalid", status: 400 },
		{ error: new AppDataAuthorityError(), code: "denied", status: 403 },
		{ error: new Error("private details"), code: "unavailable", status: 503 },
	])("redacts $error.name as $code", async ({ error, status, code }) => {
		const viewer = fixture();
		await viewer.send(grant);
		viewer.first.get.mockRejectedValueOnce(error);
		await expect(viewer.send(read)).resolves.toStrictEqual({ status, body: { ok: false, code } });
		await viewer.route.close();
	});

	it("releases an undelivered grant", async () => {
		const viewer = fixture();
		const request = exchange(grant);
		request.respond.mockResolvedValueOnce(false);
		await viewer.route.handle(request);
		await expect(viewer.send(read)).resolves.toStrictEqual(denied);
		expect(viewer.first.close.mock.calls).toStrictEqual([[]]);
	});

	it.each([
		{ kind: "shutdown", delivery: [403] },
		{ kind: "disconnect", delivery: [] },
	] as const)("cancels approval on $kind and releases a late grant", async ({ kind, delivery }) => {
		const pending = Promise.withResolvers<PageDataGrant>();
		const started = Promise.withResolvers<Readonly<AbortSignal>>();
		const route = new ViewerPageData(
			origin,
			(signal) => {
				started.resolve(signal);
				return pending.promise;
			},
			() => token,
		);
		const request = exchange(grant);
		const result = route.handle(request);
		const signal = await started.promise;
		const cancel = {
			shutdown: () => route.close(),
			disconnect: () => {
				request.controller.abort();
			},
		};
		const closing = cancel[kind]();
		expect(signal.aborted).toBe(true);
		const late = page();
		pending.resolve(late);
		await Promise.all([result, closing]);
		expect({
			closed: late.close.mock.calls,
			delivery: request.respond.mock.calls.map(([response]) => response.status),
		}).toStrictEqual({ closed: [[]], delivery });
	});

	it.each(["close", "revoke", "shutdown"] as const)(
		"cancels pending reads on %s and withholds late values",
		async (kind) => {
			const viewer = fixture();
			await viewer.send(grant);
			const started = Promise.withResolvers<Readonly<AbortSignal> | undefined>();
			const finish = Promise.withResolvers<void>();
			viewer.first.get.mockImplementationOnce(async (_input, signal) => {
				started.resolve(signal);
				await finish.promise;
				return { incarnation, document };
			});
			const pending = viewer.send(read);
			const signal = await started.promise;
			const cancelled = Promise.withResolvers<void>();
			signal?.addEventListener(
				"abort",
				() => {
					cancelled.resolve();
				},
				{ once: true },
			);
			const cancel = {
				close: () => viewer.send({ action: "close", token }),
				revoke: () => {
					viewer.first.controller.abort();
				},
				shutdown: () => viewer.route.close(),
			};
			const closing = cancel[kind]();
			await cancelled.promise;
			expect(viewer.first.close.mock.calls).toStrictEqual([]);
			finish.resolve();
			await expect(pending).resolves.toStrictEqual(denied);
			await closing;
			await viewer.route.close();
			expect(viewer.first.close.mock.calls).toStrictEqual([[]]);
		},
	);

	it("aborts delivery of a private response on revocation", async () => {
		const viewer = fixture();
		await viewer.send(grant);
		const request = exchange(read);
		const writing = Promise.withResolvers<Readonly<AbortSignal> | undefined>();
		const delivered = Promise.withResolvers<boolean>();
		request.respond.mockImplementationOnce((_response, signal) => {
			writing.resolve(signal);
			return delivered.promise;
		});
		const pending = viewer.route.handle(request);
		const signal = await writing.promise;
		viewer.first.controller.abort();
		expect(signal?.aborted).toBe(true);
		delivered.resolve(false);
		await pending;
		await viewer.route.close();
	});

	it("reports disposal failures and retries only the failed grants on the next drain", async () => {
		const viewer = fixture();
		const failure = new Error("private close failure");
		viewer.first.close.mockRejectedValueOnce(failure);
		await viewer.send(grant);
		await viewer.send(grant);
		await expect(viewer.route.close()).rejects.toMatchObject({ errors: [failure] });
		expect(viewer.next.close.mock.calls).toStrictEqual([[]]);
		await Promise.all([viewer.route.close(), viewer.route.close()]);
		expect({ first: viewer.first.close.mock.calls, next: viewer.next.close.mock.calls }).toStrictEqual({
			first: [[], []],
			next: [[]],
		});
	});

	it("revokes the token even when shutdown must retry closing the grant", async () => {
		const viewer = fixture();
		viewer.first.close.mockRejectedValueOnce(new Error("private close failure"));
		await viewer.send(grant);
		await expect(viewer.send({ action: "close", token })).resolves.toStrictEqual({
			status: 503,
			body: { ok: false, code: "unavailable" },
		});
		await expect(viewer.send(read)).resolves.toStrictEqual(denied);
		await viewer.route.close();
		expect(viewer.first.close.mock.calls).toStrictEqual([[], []]);
	});

	it("does not include host fields in a receipt", async () => {
		const viewer = fixture();
		const value = { ...receipt, action: "delete" as const };
		const internal = { ...value, token, operationId };
		viewer.first.delete.mockResolvedValueOnce(internal);
		await viewer.send(grant);
		await expect(
			viewer.send({ action: "delete", token, input: { incarnation, operationId, key: document.key, revision: 1 } }),
		).resolves.toStrictEqual({ status: 200, body: { ok: true, value } });
		await viewer.route.close();
	});
});
