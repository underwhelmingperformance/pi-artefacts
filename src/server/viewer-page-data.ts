import { APP_DATA_LIMITS, AppDataConflictError, parseAppDataDocument } from "../domain/app-data.ts";
import { fixedDataFields, InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import type { PageDataCode, PageDataRequest } from "../protocol/page-data-operation.ts";
import type { PageDataReply } from "../protocol/page-data.ts";
import { AppDataAuthorityError } from "../service/app-data-service.ts";
import type { PageDataGrant } from "../service/app-data-service.ts";
import { previewResponse } from "./inert-preview.ts";
import type { PreviewResponse } from "./inert-preview.ts";
import type { LocalApprovalExchange } from "./local-approval.ts";
import { formLength, formValue } from "./review-form-input.ts";

interface Page {
	readonly grant: PageDataGrant;
	readonly signal: Readonly<AbortSignal>;
	readonly requests: Set<Promise<void>>;
	readonly close: () => Promise<boolean>;
}

const bodyLimit = 3 * (APP_DATA_LIMITS.inputBytes + 1024);
const status = { invalid: 400, denied: 403, conflict: 409, unavailable: 503 };

function reply(result: PageDataReply): PreviewResponse {
	const response = previewResponse(
		result.ok ? 200 : status[result.code],
		JSON.stringify(result),
		undefined,
		"application/json; charset=utf-8",
	);
	return { ...response, headers: { ...response.headers, "Cross-Origin-Resource-Policy": "same-origin" } };
}

function failure(error: unknown): PageDataCode {
	if (error instanceof AppDataAuthorityError) {
		return "denied";
	}
	if (error instanceof AppDataConflictError) {
		return "conflict";
	}
	if (error instanceof InputValidationError || error instanceof InputLimitError) {
		return "invalid";
	}
	return "unavailable";
}

function requestOf(body: string): PageDataRequest | undefined {
	const text = formValue(body, "request=");
	if (text === undefined) {
		return undefined;
	}
	try {
		const fields = fixedDataFields(JSON.parse(text), [["action"], ["action", "token"], ["action", "token", "input"]]);
		const action = fields.get("action");
		if (action === "grant" && fields.size === 1) {
			return { action };
		}
		const token = fields.get("token");
		if (typeof token !== "string" || !/^[a-f0-9]{64}$/u.test(token)) {
			return undefined;
		}
		if (action === "close" && fields.size === 2) {
			return { action, token };
		}
		if (
			fields.size === 3 &&
			(action === "get" || action === "list" || action === "create" || action === "update" || action === "delete")
		) {
			return { action, token, input: fields.get("input") };
		}
		return undefined;
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof InputValidationError) {
			return undefined;
		}
		throw error;
	}
}

async function execute(
	grant: Readonly<PageDataGrant>,
	request: Extract<PageDataRequest, { readonly input: unknown }>,
	signal: Readonly<AbortSignal>,
): Promise<PageDataReply> {
	const { action, input } = request;
	try {
		if (action === "get") {
			const { incarnation, document } = await grant.get(input, signal);
			return {
				ok: true,
				value: {
					...(incarnation === undefined ? {} : { incarnation }),
					...(document === undefined ? {} : { document: parseAppDataDocument(document) }),
				},
			};
		}
		if (action === "list") {
			const { incarnation, revision, items, nextCursor } = await grant.list(input, signal);
			return {
				ok: true,
				value: {
					revision,
					items: items.map((item) => parseAppDataDocument(item)),
					...(incarnation === undefined ? {} : { incarnation }),
					...(nextCursor === undefined ? {} : { nextCursor }),
				},
			};
		}
		const { key, incarnation, revision } = await grant[action](input, signal);
		return { ok: true, value: { action, key, incarnation, revision } };
	} catch (error) {
		return { ok: false, code: failure(error) };
	}
}

async function track(pending: Set<Promise<void>>, run: () => Promise<void>): Promise<void> {
	const complete = Promise.withResolvers<void>();
	pending.add(complete.promise);
	try {
		await run();
	} finally {
		pending.delete(complete.promise);
		complete.resolve();
	}
}

export class ViewerPageData {
	readonly #origin: string;
	readonly #host: string;
	readonly #grant: (signal: Readonly<AbortSignal>) => Promise<PageDataGrant>;
	readonly #capability: () => string;
	readonly #shutdown = new AbortController();
	readonly #issued = new Set<string>();
	readonly #pages = new Map<string, Page>();
	readonly #pending = new Set<Promise<void>>();
	readonly #failures = new Map<Readonly<PageDataGrant>, Error>();
	#closing: Promise<void> | undefined;

	constructor(
		origin: string,
		grant: (signal: Readonly<AbortSignal>) => Promise<PageDataGrant>,
		capability: () => string,
	) {
		this.#origin = origin;
		this.#host = new URL(origin).host;
		this.#grant = grant;
		this.#capability = capability;
	}

	async handle(exchange: LocalApprovalExchange): Promise<void> {
		const length = formLength(exchange.rawHeaders, this.#host, this.#origin, bodyLimit);
		if (length === undefined || exchange.method !== "POST") {
			await exchange.respond(reply({ ok: false, code: "invalid" }));
			return;
		}
		const body = await exchange.readBody(length);
		if (exchange.disconnected.aborted) {
			return;
		}
		const request = body.length === length ? requestOf(body) : undefined;
		if (!request || this.#shutdown.signal.aborted) {
			await exchange.respond(reply({ ok: false, code: request ? "denied" : "invalid" }));
			return;
		}
		if (request.action === "grant") {
			await track(this.#pending, () => this.#open(exchange));
			return;
		}
		const page = this.#pages.get(request.token);
		if (!page || page.signal.aborted) {
			await exchange.respond(reply({ ok: false, code: "denied" }));
			return;
		}
		if (request.action === "close") {
			const closed = await page.close();
			await exchange.respond(reply(closed ? { ok: true, value: {} } : { ok: false, code: "unavailable" }));
			return;
		}
		await track(page.requests, async () => {
			const signal = AbortSignal.any([exchange.disconnected, page.signal]);
			const result = await execute(page.grant, request, signal);
			if (exchange.disconnected.aborted) {
				return;
			}
			if (signal.aborted) {
				await exchange.respond(reply({ ok: false, code: "denied" }));
				return;
			}
			await exchange.respond(reply(result), signal);
		});
	}

	async #open(exchange: LocalApprovalExchange): Promise<void> {
		const signal = AbortSignal.any([exchange.disconnected, this.#shutdown.signal]);
		const [approval] = await Promise.allSettled([Promise.try(() => this.#grant(signal))]);
		if (approval.status === "rejected") {
			if (!exchange.disconnected.aborted) {
				await exchange.respond(reply({ ok: false, code: signal.aborted ? "denied" : failure(approval.reason) }));
			}
			return;
		}
		const grant = approval.value;
		let active = false;
		try {
			const delivery = AbortSignal.any([grant.signal, signal]);
			if (delivery.aborted) {
				if (!exchange.disconnected.aborted) {
					await exchange.respond(reply({ ok: false, code: "denied" }));
				}
				return;
			}
			const token = this.#capability();
			if (!/^[a-f0-9]{64}$/u.test(token) || this.#issued.has(token)) {
				await exchange.respond(reply({ ok: false, code: "unavailable" }));
				return;
			}
			this.#issued.add(token);
			const sent = await exchange.respond(reply({ ok: true, value: { token } }), delivery);
			if (!sent || delivery.aborted) {
				return;
			}
			this.#activate(token, grant);
			active = true;
		} finally {
			if (!active) {
				await this.#release(grant);
			}
		}
	}

	#activate(token: string, grant: PageDataGrant): void {
		const stop = new AbortController();
		const signal = AbortSignal.any([this.#shutdown.signal, stop.signal, grant.signal]);
		const requests = new Set<Promise<void>>();
		const closed = Promise.withResolvers<boolean>();
		signal.addEventListener(
			"abort",
			() => {
				this.#pages.delete(token);
				void track(this.#pending, async () => {
					await Promise.all(requests);
					closed.resolve(await this.#release(grant));
				});
			},
			{ once: true },
		);
		this.#pages.set(token, {
			grant,
			signal,
			requests,
			close: () => {
				stop.abort();
				return closed.promise;
			},
		});
	}

	async #release(grant: Readonly<PageDataGrant>): Promise<boolean> {
		try {
			await grant.close();
			this.#failures.delete(grant);
			return true;
		} catch (error) {
			this.#failures.set(
				grant,
				Error.isError(error) ? error : new Error("Failed to close page data", { cause: error }),
			);
			return false;
		}
	}

	close(): Promise<void> {
		this.#shutdown.abort();
		this.#closing ??= this.#drain();
		return this.#closing;
	}

	async #drain(): Promise<void> {
		const retry = [...this.#failures.keys()];
		await Promise.all(this.#pending);
		await Promise.all(retry.map((grant) => this.#release(grant)));
		if (this.#failures.size > 0) {
			this.#closing = undefined;
			throw new AggregateError(this.#failures.values(), "Failed to close page data");
		}
	}
}
