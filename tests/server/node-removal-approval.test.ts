import { Buffer } from "node:buffer";
import { request } from "node:http";

import { parse } from "parse5";
import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { IdentifierTypes } from "../../src/api/types.ts";
import { createNodeRemovalApprovalPresenter } from "../../src/server/node-removal-approval.ts";
import type { RemovalApprovalRequest } from "../../src/server/removal-approval.ts";

const uuid = "12345678-1234-4234-8234-123456789abc";

function id<Kind extends keyof IdentifierTypes>(kind: Kind): IdentifierTypes[Kind] {
	const parsed = parseIdentifier(kind, `${kind}_${uuid}`);
	if (!parsed.ok) {
		throw new Error("Invalid fixture ID");
	}
	return parsed.value;
}

const display = {
	title: "Local <script>",
	documentCount: 3,
	publishedAt: "2026-01-12 11:15:22.345 UTC",
	selection: {
		bindingId: id("binding"),
		expectedBindingGeneration: id("generation"),
		ref: { artefactId: id("artefact"), version: 7 },
	},
	operationId: id("operation"),
};

interface Observation {
	readonly status: number | undefined;
	readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
	readonly body: string;
}

type Address = Readonly<Pick<URL, "href" | "origin">>;

function headerList(headers: Readonly<Record<string, string>> | readonly string[]): headers is readonly string[] {
	return Array.isArray(headers);
}

function exchange(
	url: Address,
	method: string,
	headers: Readonly<Record<string, string>> | readonly string[] = {},
	body?: string,
) {
	const observation = Promise.withResolvers<Observation>();
	const call = request(
		url.href,
		{ agent: false, method, headers: headerList(headers) ? [...headers] : headers },
		(response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Readonly<Uint8Array>) => {
				chunks.push(Buffer.from(chunk));
			});
			response.once("error", observation.reject);
			response.once("end", () => {
				observation.resolve({
					status: response.statusCode,
					headers: response.headers,
					body: Buffer.concat(chunks).toString(),
				});
			});
		},
	);
	call.once("error", observation.reject);
	call.end(body);
	return { call, observed: observation.promise };
}

function submit(url: Address, body: string, extra: Readonly<Record<string, string>> = {}) {
	return exchange(
		url,
		"POST",
		{
			Origin: url.origin,
			"Content-Type": "application/x-www-form-urlencoded",
			"Content-Length": String(Buffer.byteLength(body)),
			...extra,
		},
		body,
	).observed;
}

interface MarkupNode {
	readonly nodeName: string;
	readonly childNodes?: readonly MarkupNode[];
}

function descendants(node: MarkupNode): string[] {
	return [node.nodeName, ...(node.childNodes?.flatMap(descendants) ?? [])];
}

function decisionUrl(review: Address, { body }: Observation): URL {
	const action = /<form method="post" action="(?<action>[^"]+)"/u.exec(body)?.groups?.["action"];
	if (action === undefined) {
		throw new Error("The trusted form did not supply a decision URL");
	}
	return new URL(action, review.href);
}

function fixture(overrides: Readonly<Partial<RemovalApprovalRequest>> = {}, early = false) {
	const launched = Promise.withResolvers<URL>();
	const handoff = Promise.withResolvers<void>();
	const expiry = Promise.withResolvers<() => void>();
	const owner = new AbortController();
	const listenerClosed = Promise.withResolvers<void>();
	let now = 0;
	const present = createNodeRemovalApprovalPresenter({
		open: async (url, signal, requireCurrent) => {
			requireCurrent();
			launched.resolve(new URL(url));
			if (early) {
				const onAbort = () => {
					handoff.reject(signal.reason);
				};
				signal.addEventListener("abort", onAbort, { once: true });
				try {
					await handoff.promise;
				} finally {
					signal.removeEventListener("abort", onAbort);
				}
			}
		},
		monotonicNow: () => now,
		scheduleExpiry: (expire, delayMs) => {
			expiry.resolve(() => {
				now += delayMs;
				expire();
			});
			return () => {
				listenerClosed.resolve();
			};
		},
	});
	const result = present({
		display,
		signal: owner.signal,
		requireCurrent: () => {},
		diagnose: () => {},
		admitForm: (admit) => {
			admit();
			return Promise.resolve();
		},
		...overrides,
	});
	void (async () => {
		try {
			await result;
		} catch (error) {
			launched.reject(error);
		}
	})();
	void Promise.allSettled([launched.promise]);
	return {
		launched: launched.promise,
		handoff,
		cancel: () => {
			owner.abort();
		},
		result,
		expire: async () => {
			const expire = await expiry.promise;
			expire();
		},
		closed: listenerClosed.promise,
		cleanup: async () => {
			owner.abort();
			await Promise.allSettled([result]);
		},
	};
}

async function expectClosed(url: Address, closed: Readonly<Promise<void>>) {
	await closed;
	await expect(exchange(url, "GET").observed).rejects.toMatchObject({ code: "ECONNREFUSED" });
}

type Pending = Readonly<Pick<ReturnType<typeof fixture>, "result" | "cancel">> & {
	readonly handoff: Readonly<PromiseWithResolvers<void>>;
};

const handoffs = [
	{
		ending: "handoff succeeds",
		finish: async (pending: Pending) => {
			pending.handoff.resolve();
			await expect(pending.result).resolves.toBe("approved");
		},
	},
	{
		ending: "handoff fails",
		finish: async (pending: Pending) => {
			const error = new Error("Fixture could not hand off the review");
			pending.handoff.reject(error);
			await expect(pending.result).rejects.toBe(error);
		},
	},
	{
		ending: "Pi cancels",
		finish: async (pending: Pending) => {
			pending.cancel();
			pending.handoff.resolve();
			await expect(pending.result).resolves.toBe("cancelled");
		},
	},
];

const navigations = [
	{ step: "no navigation", observe: () => Promise.resolve() },
	{
		step: "displayed only",
		observe: async (url: Address) => {
			await expect(exchange(url, "GET").observed).resolves.toMatchObject({ status: 200 });
		},
	},
];

function requireFixtureSelection(current: boolean, failure: Readonly<Error>) {
	if (!current) {
		throw new Error(failure.message, { cause: failure });
	}
}

function expectReviewForm(review: Readonly<Pick<URL, "href" | "hostname" | "origin" | "pathname">>, form: Observation) {
	const decision = decisionUrl(review, form);
	const visibleDetails = [
		"Local &lt;script&gt;",
		"Published</dt><dd>2026-01-12 11:15:22.345 UTC",
		"Version</dt><dd>7",
		"Documents to remove</dt><dd>3",
		"all local documents",
		"all backups",
	];
	const tags = descendants(parse(form.body));
	expect({
		status: form.status,
		host: review.hostname,
		isolatedAction: decision.pathname !== review.pathname,
		identity: form.body.includes(uuid),
		details: visibleDetails.filter((detail) => form.body.includes(detail)),
		activeTags: tags.filter((tag) => ["script", "iframe", "link", "img", "input", "button"].includes(tag)),
		cancelFirst: form.body.indexOf(">Cancel</button>") < form.body.indexOf(">Remove application data</button>"),
	}).toStrictEqual({
		status: 200,
		host: "127.0.0.1",
		isolatedAction: true,
		identity: false,
		details: visibleDetails,
		activeTags: ["button", "button"],
		cancelFirst: true,
	});
	expect(form.headers).toMatchObject({
		"cache-control": "no-store",
		"referrer-policy": "same-origin",
		"x-content-type-options": "nosniff",
		"x-frame-options": "DENY",
	});
	expect(form.headers["content-security-policy"]).toContain(`form-action ${decision.href}`);
	return decision;
}

describe(createNodeRemovalApprovalPresenter, () => {
	it.each([
		["remove", "approved"],
		["cancel", "cancelled"],
	] as const)("shows the exact review then handles explicit %s", async (action, status) => {
		const pending = fixture();
		try {
			const review = await pending.launched;
			const decision = expectReviewForm(review, await exchange(review, "GET").observed);
			const response = await submit(decision, `decision=${action}`);
			expect({
				status: response.status,
				policy: response.headers["referrer-policy"],
				returnToPi: response.body.includes("Return to Pi to see the outcome."),
				cancelled: response.body.includes("Removal cancelled. This request will not remove application data."),
			}).toStrictEqual({
				status: 200,
				policy: "no-referrer",
				returnToPi: action === "remove",
				cancelled: action === "cancel",
			});
			await expect(pending.result).resolves.toBe(status);
			await expectClosed(review, pending.closed);
		} finally {
			await pending.cleanup();
		}
	});

	it.each(navigations)("expires with $step", async ({ observe }) => {
		const pending = fixture();
		try {
			const review = await pending.launched;
			await observe(review);
			await pending.expire();
			await expect(pending.result).resolves.toBe("expired");
			await expectClosed(review, pending.closed);
		} finally {
			await pending.cleanup();
		}
	});

	it.each(handoffs)("keeps an early submission private until $ending", async ({ finish }) => {
		const pending = fixture({}, true);
		try {
			const review = await pending.launched;
			const decision = decisionUrl(review, await exchange(review, "GET").observed);
			await expect(submit(decision, "decision=remove")).resolves.toMatchObject({ status: 200 });
			await finish(pending);
			await expectClosed(review, pending.closed);
		} finally {
			await pending.cleanup();
		}
	});

	it("waits for checked admission to finish and refuses a rejected scope", async () => {
		const entered = Promise.withResolvers<void>();
		const scope = Promise.withResolvers<void>();
		const failure = new Error("Checked scope did not complete");
		const pending = fixture({
			admitForm: async (admit) => {
				admit();
				entered.resolve();
				await scope.promise;
			},
		});
		try {
			const review = await pending.launched;
			const { observed } = exchange(review, "GET");
			await entered.promise;
			await expect(exchange(review, "GET").observed).resolves.toMatchObject({ status: 404 });
			scope.reject(failure);
			await expect(pending.result).rejects.toBe(failure);
			await expect(observed).resolves.toMatchObject({ status: 404 });
			await expectClosed(review, pending.closed);
		} finally {
			scope.resolve();
			await pending.cleanup();
		}
	});

	it("revokes and drains admission when the form navigation disconnects", async () => {
		const started = Promise.withResolvers<void>();
		const disconnected = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const pending = fixture({
			admitForm: async (admit, signal) => {
				signal.addEventListener(
					"abort",
					() => {
						disconnected.resolve();
					},
					{ once: true },
				);
				started.resolve();
				await release.promise;
				admit();
			},
		});
		try {
			const review = await pending.launched;
			const { call, observed } = exchange(review, "GET");
			const settled = Promise.allSettled([observed]);
			await started.promise;
			call.destroy();
			await disconnected.promise;
			release.resolve();
			await settled;
			await expect(observed).rejects.toMatchObject({ code: "ECONNRESET" });
			await expect(pending.result).resolves.toBe("cancelled");
			await expectClosed(review, pending.closed);
		} finally {
			release.resolve();
			await pending.cleanup();
		}
	});

	it("rejects bounded invalid exchanges without spending the issued form", async () => {
		const pending = fixture({}, true);
		try {
			const review = await pending.launched;
			const invalidReview = [
				exchange(new URL("/", review), "GET").observed,
				exchange(new URL("?other=1", review), "GET").observed,
				exchange(review, "HEAD").observed,
				exchange(review, "GET", { Host: `localhost:${review.port}` }).observed,
				exchange(review, "GET", ["Host", review.host, "Host", review.host]).observed,
				submit(review, "decision=remove"),
			];
			const reviews = await Promise.all(invalidReview);
			expect(reviews.map(({ status }) => status)).toStrictEqual([404, 404, 404, 404, 404, 404]);
			const decision = decisionUrl(review, await exchange(review, "GET").observed);
			const invalidDecisions = [
				exchange(decision, "GET").observed,
				submit(decision, "decision=remove", { Origin: "null" }),
				submit(decision, "decision=remove", { "Content-Type": "text/plain" }),
				submit(decision, "decision=cancel&extra=1"),
				submit(decision, "decision=other!"),
			];
			const decisions = await Promise.all(invalidDecisions);
			expect(decisions.map(({ status }) => status)).toStrictEqual([404, 404, 404, 404, 404]);
			const simultaneous = await Promise.all([
				submit(decision, "decision=remove"),
				submit(decision, "decision=remove"),
			]);
			expect(
				simultaneous.map(({ status }) => status).toSorted((left, right) => Number(left) - Number(right)),
			).toStrictEqual([200, 404]);
			await expect(submit(decision, "decision=cancel")).resolves.toMatchObject({ status: 404 });
			pending.handoff.resolve();
			await expect(pending.result).resolves.toBe("approved");
		} finally {
			await pending.cleanup();
		}
	});

	it("refuses removal if the owner stops admitting the selection after the form is issued", async () => {
		const failure = new Error("The original selection is no longer current");
		let current = true;
		const pending = fixture({
			requireCurrent: () => {
				requireFixtureSelection(current, failure);
			},
		});
		try {
			const review = await pending.launched;
			const decision = decisionUrl(review, await exchange(review, "GET").observed);
			current = false;
			await expect(submit(decision, "decision=remove")).resolves.toMatchObject({ status: 404 });
			await expect(pending.result).rejects.toMatchObject({ cause: failure });
			await expectClosed(review, pending.closed);
		} finally {
			await pending.cleanup();
		}
	});

	it("owns a separate origin for each simultaneous request", async () => {
		const first = fixture();
		const second = fixture();
		try {
			const [firstReview, secondReview] = await Promise.all([first.launched, second.launched]);
			expect(firstReview.origin).not.toBe(secondReview.origin);
			const otherPath = new URL(firstReview.pathname, secondReview);
			await expect(exchange(otherPath, "GET").observed).resolves.toMatchObject({ status: 404 });
			const firstDecision = decisionUrl(firstReview, await exchange(firstReview, "GET").observed);
			const secondDecision = decisionUrl(secondReview, await exchange(secondReview, "GET").observed);
			const responses = await Promise.all([
				submit(firstDecision, "decision=cancel"),
				submit(secondDecision, "decision=remove"),
			]);
			expect(responses.map(({ status }) => status)).toStrictEqual([200, 200]);
			await expect(Promise.all([first.result, second.result])).resolves.toStrictEqual(["cancelled", "approved"]);
		} finally {
			await Promise.all([first.cleanup(), second.cleanup()]);
		}
	});
});
