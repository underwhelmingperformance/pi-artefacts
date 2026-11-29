import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { IncomingMessage, request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { createConnection } from "node:net";

import { describe, expect, it, vi } from "vitest";

import { exactReviewSelection } from "../../src/domain/exact-review-draft.ts";
import { approvalResponse } from "../../src/server/local-approval-view.ts";
import type { LocalApprovalExchange } from "../../src/server/local-approval.ts";
import { listenNodeLocalApproval } from "../../src/server/node-local-approval.ts";
import { createNodePrivateReviewFormPresenter } from "../../src/server/node-private-review-form.ts";
import { PrivateReviewFormError } from "../../src/server/private-review-form.ts";
import type { PrivateReviewFormRequest } from "../../src/server/private-review-form.ts";

interface Observation {
	readonly status: number | undefined;
	readonly headers: Readonly<IncomingHttpHeaders>;
	readonly body: string;
}

function exchange(url: Readonly<URL>, form?: string): Promise<Observation> {
	const received = Promise.withResolvers<Observation>();
	const headers =
		form === undefined
			? {}
			: {
					Origin: url.origin,
					"Content-Type": "application/x-www-form-urlencoded",
					"Content-Length": String(Buffer.byteLength(form)),
				};
	const client = request(
		url.href,
		{ agent: false, method: form === undefined ? "GET" : "POST", headers },
		(response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Readonly<Uint8Array>) => {
				chunks.push(Buffer.from(chunk));
			});
			response.once("error", received.reject);
			response.once("end", () => {
				received.resolve({
					status: response.statusCode,
					headers: response.headers,
					body: Buffer.concat(chunks).toString(),
				});
			});
		},
	);
	client.once("error", received.reject);
	client.end(form);
	return received.promise;
}

function observeTargets(host: string, recordTarget: (target: string) => void): () => void {
	const diagnostic = channel("http.server.request.start");
	const record = (message: unknown): void => {
		if (typeof message !== "object" || message === null || !("request" in message)) {
			return;
		}
		const { request: incoming } = message;
		if (incoming instanceof IncomingMessage && incoming.headers.host === host) {
			const { url } = incoming;
			recordTarget(url === "/review" || url === "/decision" ? url : "Unexpected target");
		}
	};
	diagnostic.subscribe(record);
	return () => {
		diagnostic.unsubscribe(record);
	};
}

describe(listenNodeLocalApproval, () => {
	it("drains a queued response on cancellation without closing the listener", async () => {
		const first = Promise.withResolvers<void>();
		const queued = Promise.withResolvers<void>();
		const delivered = Promise.withResolvers<boolean>();
		const review = new AbortController();
		const readyResponse = approvalResponse(200, "Ready");
		const ready = async (incoming: LocalApprovalExchange): Promise<void> => {
			await incoming.respond(readyResponse);
		};
		const routes = new Map<string, (incoming: LocalApprovalExchange) => Promise<void>>([
			["/", ready],
			[
				"/first",
				async (incoming) => {
					await first.promise;
					await ready(incoming);
				},
			],
			[
				"/queued",
				async (incoming) => {
					const pending = incoming.respond(approvalResponse(200, "Queued"), review.signal);
					queued.resolve();
					delivered.resolve(await pending);
				},
			],
		]);
		const listener = await listenNodeLocalApproval(async (incoming) => {
			const handle = routes.get(incoming.target);
			assert.ok(handle !== undefined);
			await handle(incoming);
		}, PrivateReviewFormError);
		const url = new URL(listener.origin);
		const socket = createConnection({ host: url.hostname, port: Number(url.port) });
		const connected = once(socket, "connect");
		const closed = once(socket, "close");
		try {
			await connected;
			socket.write(`GET /first HTTP/1.1\r\nHost: ${url.host}\r\n\r\nGET /queued HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`);
			await queued.promise;
			review.abort();
			await Promise.all([closed, expect(delivered.promise).resolves.toBe(false)]);
			await expect(exchange(url)).resolves.toMatchObject({ status: 200, body: "Ready" });
		} finally {
			first.resolve();
			socket.destroy();
			await Promise.all([closed, listener.close()]);
		}
	});
});

describe(createNodePrivateReviewFormPresenter, () => {
	it.each([
		{ initial: "edit", action: "save", heading: "Private draft saved" },
		{ initial: "annotate", action: "annotate", heading: "Annotation added" },
	] as const)("uses fixed HTTP request URLs for the $initial form", async ({ initial, action, heading }) => {
		const uuid = "12345678-1234-4234-8234-123456789abc";
		const selection = exactReviewSelection({
			bindingId: `binding_${uuid}`,
			expectedBindingGeneration: `generation_${uuid}`,
			ref: { artefactId: `artefact_${uuid}`, version: 7 },
		});
		const owner = new AbortController();
		const launched = Promise.withResolvers<URL>();
		const pairing = Promise.withResolvers<Parameters<PrivateReviewFormRequest["onPairing"]>[0]>();
		const commit = vi.fn<PrivateReviewFormRequest["commit"]>(() => Promise.resolve());
		const present = createNodePrivateReviewFormPresenter({
			open: (url, _signal, requireCurrent) => {
				requireCurrent();
				launched.resolve(new URL(url));
				return Promise.resolve();
			},
			monotonicNow: () => 0,
			scheduleExpiry: () => () => {},
		});
		const result = present({
			selection,
			initial,
			signal: owner.signal,
			onPairing: (confirm) => {
				pairing.resolve(confirm);
				return () => {};
			},
			requireCurrent: () => {},
			presentDraft: (effect) => Promise.try(effect, { status: "empty", revision: 0 }),
			presentAnnotations: (_input, effect) => Promise.try(effect, { items: [], revision: 0 }),
			present: (effect) => Promise.try(effect),
			commit,
		});
		const observed: string[] = [];
		let stopObserving: (() => void) | undefined = void 0;
		try {
			const review = await Promise.race([
				launched.promise,
				(async (): Promise<never> => {
					await result;
					throw new Error("The private draft form closed before launch");
				})(),
			]);
			stopObserving = observeTargets(review.host, (target) => {
				observed.push(target);
			});
			assert.equal(review.href, `${review.origin}/review`);
			const offer = await exchange(review);
			assert.deepEqual(observed, ["/review"]);
			const code = /id="pairing-code">(?<code>[a-f0-9]{8})</u.exec(offer.body)?.groups?.["code"];
			const ticket = /name="pairing" value="(?<ticket>[a-f0-9]{64})"/u.exec(offer.body)?.groups?.["ticket"];
			assert.ok(code !== undefined);
			assert.ok(ticket !== undefined);
			assert.equal((await pairing.promise)(code), true);
			const form = await exchange(review, `pairing=${ticket}`);
			const capability = /name="capability" value="(?<key>[a-f0-9]{64})"/u.exec(form.body)?.groups?.["key"];
			assert.ok(capability !== undefined);
			const actionPath = /<form method="post" action="(?<action>[^" ]+)"/u.exec(form.body)?.groups?.["action"];
			assert.ok(actionPath !== undefined);
			const decision = new URL(actionPath, review);
			expect({
				hostname: review.hostname,
				status: form.status,
				cache: form.headers["cache-control"],
				distinct: decision.pathname !== review.pathname,
			}).toStrictEqual({ hostname: "127.0.0.1", status: 200, cache: "no-store", distinct: true });
			const userComment = "界".repeat(16_384);
			const encoded = new URLSearchParams({ capability, decision: action, userComment });
			const saved = await exchange(decision, encoded.toString());
			expect({
				status: saved.status,
				message: saved.body.includes(heading),
				echoed: saved.body.includes(userComment),
				commits: commit.mock.calls.map(([mutation, revision]) => [mutation, revision]),
			}).toStrictEqual({ status: 200, message: true, echoed: false, commits: [[{ kind: action, userComment }, 0]] });
			const closed = await exchange(decision, `capability=${capability}&decision=close`);
			expect(closed.status).toBe(200);
			await result;
			expect(observed).toStrictEqual(["/review", "/review", "/decision", "/decision"]);
			await expect(exchange(review)).rejects.toMatchObject({ code: "ECONNREFUSED" });
		} finally {
			stopObserving?.();
			owner.abort();
			await Promise.allSettled([result]);
		}
	});
});
