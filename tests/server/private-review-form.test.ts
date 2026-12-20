import assert from "node:assert/strict";

import { parse } from "parse5";
import { describe, expect, it, vi } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import { exactReviewSelection } from "../../src/domain/exact-review-draft.ts";
import type { DraftRequestAuthority, ExactReviewDraftState } from "../../src/domain/exact-review-draft.ts";
import { ReviewConflictError } from "../../src/domain/review-journal.ts";
import type { LocalApprovalResponse } from "../../src/server/local-approval-view.ts";
import type { LocalApprovalExchange, LocalApprovalListener } from "../../src/server/local-approval.ts";
import { presentPrivateReviewForm } from "../../src/server/private-review-form.ts";
import type { PrivateReviewFormRequest } from "../../src/server/private-review-form.ts";
import { PrivateReviewPairing } from "../../src/server/private-review-pairing.ts";
import { DocumentAnnotationCursorError } from "../../src/service/document-annotations.ts";

const uuid = "12345678-1234-4234-8234-123456789abc";
const selection = exactReviewSelection({
	bindingId: `binding_${uuid}`,
	expectedBindingGeneration: `generation_${uuid}`,
	ref: { artefactId: `artefact_${uuid}`, version: 7 },
});
const origin = new URL("http://127.0.0.1:4321");
const sample = "\n</textarea><img src='not-a-resource'>&🪼\n";
const reviewKey = "a".repeat(64);
const reviewCode = "dddd0001";
const otherTabKey = "c".repeat(64);
const decisionKey = "b".repeat(64);
const decisionBody = (fields: string) => `capability=${decisionKey}&${fields}`;
const saved: ExactReviewDraftState = {
	status: "saved",
	target: { kind: "document" },
	revision: 4,
	userComment: sample,
};
const post = (body: string) => [
	"Host",
	origin.host,
	"Origin",
	origin.origin,
	"Content-Type",
	"application/x-www-form-urlencoded",
	"Content-Length",
	String(body.length),
];
const formAction = (response: LocalApprovalResponse) => {
	const action = /<form method="post" action="(?<action>[^" ]+)"/u.exec(response.body)?.groups?.["action"];
	assert.ok(action !== undefined);
	return action;
};

type Overrides = Readonly<Partial<PrivateReviewFormRequest>> & {
	readonly read?: () => Promise<ExactReviewDraftState>;
	readonly open?: (signal: Readonly<AbortSignal>) => Promise<void>;
	readonly closeListener?: () => Promise<void>;
};

function fixture({ read: readDraft, open, closeListener, ...overrides }: Overrides = {}) {
	const owner = new AbortController();
	const ready = Promise.withResolvers<URL>();
	const listening = Promise.withResolvers<Parameters<LocalApprovalListener>[0]>();
	const expiry = Promise.withResolvers<() => void>();
	const close = vi.fn<() => Promise<void>>(closeListener ?? (() => Promise.resolve()));
	const release = vi.fn<() => void>();
	const read = vi.fn<() => Promise<ExactReviewDraftState>>(readDraft ?? (() => Promise.resolve(saved)));
	const commit = vi.fn<PrivateReviewFormRequest["commit"]>(() => Promise.resolve());
	let withinFence = false;
	let now = 0;
	const keys = [decisionKey, reviewKey, "d".repeat(64), otherTabKey, "e".repeat(64)].values();
	const pairing = Promise.withResolvers<Parameters<PrivateReviewFormRequest["onPairing"]>[0]>();
	function present(effect: () => undefined): void {
		withinFence = true;
		try {
			effect();
		} finally {
			withinFence = false;
		}
	}
	const result = presentPrivateReviewForm(
		{
			selection,
			initial: "edit",
			signal: owner.signal,
			onPairing: (confirm) => {
				pairing.resolve(confirm);
				return () => {};
			},
			requireCurrent: () => {},
			presentDraft: async (effect) => {
				const state = await read();
				present(() => {
					effect(state);
				});
			},
			present: (effect) => Promise.try(present, effect),
			commit,
			...overrides,
		},
		{
			listen: (handler) => {
				listening.resolve(handler);
				return Promise.resolve({ origin: origin.origin, close });
			},
			capability: () => keys.next().value ?? "",
			open: (url, signal, requireCurrent) => {
				requireCurrent();
				ready.resolve(new URL(url));
				return open?.(signal) ?? Promise.resolve();
			},
			monotonicNow: () => now,
			scheduleExpiry: (expire, delay) => {
				expiry.resolve(() => {
					now += delay;
					expire();
				});
				return release;
			},
		},
	);
	void (async () => {
		try {
			await result;
		} catch (error) {
			ready.reject(error);
		}
	})();
	async function begin(
		method: string,
		target: string,
		body = "",
		options: {
			readonly rawHeaders?: readonly string[];
			readonly disconnected?: Readonly<AbortSignal>;
			readonly drain?: Readonly<Promise<boolean>>;
			readonly bodyRead?: () => Promise<string>;
		} = {},
	) {
		const handle = await listening.promise;
		const start = Promise.withResolvers<{ readonly response: LocalApprovalResponse; readonly withinFence: boolean }>();
		const readBody = vi.fn<LocalApprovalExchange["readBody"]>(options.bodyRead ?? (() => Promise.resolve(body)));
		const finished = handle({
			method,
			target,
			rawHeaders: options.rawHeaders ?? (method === "GET" ? ["Host", origin.host] : post(body)),
			disconnected: options.disconnected ?? new AbortController().signal,
			readBody,
			respond: (response) => {
				start.resolve({ response, withinFence });
				return options.drain ?? Promise.resolve(true);
			},
		});
		return { finished, start: start.promise, readBody };
	}
	let offer: ReturnType<typeof begin> | undefined = void 0;
	function bootstrap() {
		offer ??= (async () => {
			const review = await ready.promise;
			return begin("GET", review.pathname);
		})();
		return offer;
	}
	async function approve(code: string): Promise<boolean> {
		const issued = await bootstrap();
		await issued.finished;
		return (await pairing.promise)(code);
	}
	async function page(options?: Parameters<typeof begin>[3]) {
		await approve(reviewCode);
		const review = await ready.promise;
		return begin("POST", review.pathname, `pairing=${reviewKey}`, options);
	}
	function submit(target: string, fields: string, options?: Parameters<typeof begin>[3]) {
		return begin("POST", target, decisionBody(fields), options);
	}
	async function action() {
		const { start } = await page();
		const { response } = await start;
		return formAction(response);
	}
	return {
		result,
		close,
		release,
		read,
		commit,
		begin,
		submit,
		bootstrap,
		approve,
		withinFence: () => withinFence,
		advanceClock: (milliseconds: number) => {
			now += milliseconds;
		},
		page,
		action,
		review: ready.promise,
		expire: async () => {
			(await expiry.promise)();
		},
		clean: async () => {
			owner.abort();
			await Promise.allSettled([result]);
		},
	};
}

interface Node {
	readonly nodeName: string;
	readonly childNodes?: readonly Node[];
	readonly value?: string;
}

function descendants(node: Node): readonly Node[] {
	return [node, ...(node.childNodes?.flatMap(descendants) ?? [])];
}

describe(PrivateReviewPairing, () => {
	it("keeps issuing pairing offers when older unconfirmed tabs fill the table", () => {
		let next = 0;
		const pairing = new PrivateReviewPairing(() => String(next++).padStart(64, "0"));
		const first = pairing.issue();
		assert.ok(first !== undefined);
		for (let index = 0; index < 7; index++) {
			assert.ok(pairing.issue() !== undefined);
		}
		const recent = pairing.issue();
		assert.ok(recent !== undefined);
		expect({
			first: pairing.check(first.ticket),
			oldCode: pairing.confirm(first.code),
			recent: pairing.check(recent.ticket),
			newCode: pairing.confirm(recent.code),
			paired: pairing.check(recent.ticket),
		}).toStrictEqual({
			first: { status: "unknown" },
			oldCode: false,
			recent: { status: "pending", offer: recent },
			newCode: true,
			paired: { status: "paired" },
		});
	});
});

describe(presentPrivateReviewForm, () => {
	it.each([
		{
			target: { kind: "pin", point: { nodeId: "d".repeat(64), position: { x: 0.1, y: 0.2 } } },
			label: "Element pin at x 0.1, y 0.2 within the selected element. Open Preview to identify the element.",
		},
		{
			target: { kind: "quote", start: 0, end: 2, digest: "e".repeat(64) },
			label: "Selected text at offsets 0 to 2",
		},
	] as const)("shows and keeps the saved $target.kind target when editing private text", async ({ target, label }) => {
		const form = fixture({ read: () => Promise.resolve({ ...saved, target }) });
		try {
			const { start } = await form.page();
			const { response } = await start;
			const path = formAction(response);
			expect(response.body).toContain(label);
			const posted = await form.submit(path, "decision=save&userComment=Edited");
			await posted.finished;
			expect(form.commit.mock.calls.map(([action, revision]) => ({ action, revision }))).toStrictEqual([
				{ action: { kind: "save", userComment: "Edited", target }, revision: saved.revision },
			]);
		} finally {
			await form.clean();
		}
	});

	it("shows the selected passage as plain text beside its annotation", async () => {
		const id = parseIdentifier("annotation", `annotation_${uuid}`);
		assert.ok(id.ok);
		const item = {
			id: id.value,
			ref: selection.ref,
			kind: "quote",
			quote: { kind: "quote", start: 4, exact: sample },
			submittedFrom: "trusted-shell",
			userComment: "Check this passage",
		} as const;
		const form = fixture({
			initial: "annotate",
			presentAnnotations: (_input, effect) => Promise.try(effect, { revision: 1, items: [item] }),
		});
		try {
			const { start } = await form.page();
			const { response } = await start;
			const row = descendants(parse(response.body)).find((node) => node.nodeName === "li");
			assert.ok(row);
			const text = descendants(row).filter((node) => node.nodeName === "#text");
			expect(text.map((node) => node.value)).toStrictEqual(["Selected text", sample, item.userComment]);
		} finally {
			await form.clean();
		}
	});

	it("returns to the newest annotations when an older page continuation has expired", async () => {
		const pageRead = vi
			.fn<NonNullable<PrivateReviewFormRequest["presentAnnotations"]>>()
			.mockImplementation((_input, effect) => Promise.try(effect, { items: [], revision: 3, nextCursor: "new-cursor" }))
			.mockImplementationOnce((_input, effect) =>
				Promise.try(effect, { items: [], revision: 3, nextCursor: "expired-cursor" }),
			)
			.mockRejectedValueOnce(new DocumentAnnotationCursorError());
		const form = fixture({ initial: "annotate", presentAnnotations: pageRead });
		try {
			const path = await form.action();
			const older = await form.submit(path, "decision=older&cursor=expired-cursor");
			const { response } = await older.start;
			await older.finished;
			expect({
				status: response.status,
				next: response.body.includes('value="new-cursor"'),
				reads: pageRead.mock.calls.map(([input]) => input),
			}).toStrictEqual({
				status: 200,
				next: true,
				reads: [{ limit: 10 }, { limit: 10, cursor: "expired-cursor" }, { limit: 10 }],
			});
			const posted = await form.submit(path, "decision=annotate&userComment=Still%20paired");
			await posted.finished;
			expect(form.commit.mock.calls.map(([action, revision]) => ({ action, revision }))).toStrictEqual([
				{ action: { kind: "annotate", userComment: "Still paired" }, revision: 3 },
			]);
		} finally {
			await form.clean();
		}
	});

	it("lists and adds annotations without accepting private-draft decisions", async () => {
		const pageRead = vi.fn<NonNullable<PrivateReviewFormRequest["presentAnnotations"]>>((_input, effect) =>
			Promise.try(effect, { items: [], revision: 3, nextCursor: "cursor-1" }),
		);
		const form = fixture({ initial: "annotate", presentAnnotations: pageRead });
		try {
			const { start } = await form.page();
			const { response } = await start;
			const path = formAction(response);
			const older = await form.submit(path, "decision=older&cursor=cursor-1");
			const olderPage = await older.start;
			const rejected = await form.submit(path, "decision=save&userComment=must+not+save");
			const rejectedPage = await rejected.start;
			const malformed = await form.submit(path, "decision=older&cursor=");
			const { response: malformedPage } = await malformed.start;
			const added = await form.submit(path, "decision=annotate&userComment=A+comment");
			const addedPage = await added.start;
			const competing = await form.submit(path, "decision=annotate&userComment=Different+comment");
			const { response: competingPage } = await competing.start;
			expect({
				annotationForm: response.body.includes("Whole-document annotations"),
				draftControl: response.body.includes("Save private draft"),
				olderStatus: olderPage.response.status,
				rejectedStatus: rejectedPage.response.status,
				malformed: { status: malformedPage.status, body: malformedPage.body },
				competing: { status: competingPage.status, body: competingPage.body },
				addedAnnotation: addedPage.response.body.includes("Annotation added"),
				reads: pageRead.mock.calls.map(([input]) => input),
				drafts: form.read.mock.calls,
				changes: form.commit.mock.calls.map(([action, revision]) => ({ action, revision })),
			}).toStrictEqual({
				annotationForm: true,
				draftControl: false,
				olderStatus: 200,
				rejectedStatus: 400,
				malformed: { status: 400, body: "Invalid annotation page request. Return to the form and try again." },
				competing: { status: 409, body: "This form already has a different submission or an action is in progress." },
				addedAnnotation: true,
				reads: [{ limit: 10 }, { limit: 10, cursor: "cursor-1" }],
				drafts: [],
				changes: [{ action: { kind: "annotate", userComment: "A comment" }, revision: 3 }],
			});
		} finally {
			await form.clean();
		}
	});

	it("starts private delivery in the fence, preserves the first textarea including its leading newline, and drains outside", async () => {
		const form = fixture();
		const drain = Promise.withResolvers<boolean>();
		try {
			const review = await form.review;
			const first = await form.page({ drain: drain.promise });
			const { response, withinFence } = await first.start;
			const tree = descendants(parse(response.body));
			const textarea = tree.find((node) => node.nodeName === "textarea");
			const target = formAction(response);
			expect({
				privateStart: withinFence,
				privateDrain: form.withinFence(),
				distinct: target !== review.pathname,
				whole: response.body.includes("Whole artefact"),
				text: textarea?.childNodes?.map((node) => node.value),
				foreign: tree.filter((node) => ["img", "script", "iframe"].includes(node.nodeName)),
				cache: response.headers["Cache-Control"],
			}).toStrictEqual({
				privateStart: true,
				privateDrain: false,
				distinct: true,
				whole: true,
				text: [sample],
				foreign: [],
				cache: "no-store",
			});
			expect(response.headers["Content-Security-Policy"]).toContain(`form-action ${origin.origin}${target}`);
			drain.resolve(false);
			await first.finished;
			const retried = await form.page();
			await expect(retried.start).resolves.toStrictEqual({ response, withinFence: true });
			expect(form.read.mock.calls).toStrictEqual([[], []]);
			const cancel = await form.submit(target, "decision=close");
			await cancel.finished;
			await form.result;
			expect({
				commits: form.commit.mock.calls,
				close: form.close.mock.calls,
				timer: form.release.mock.calls,
			}).toStrictEqual({
				commits: [],
				close: [[]],
				timer: [[]],
			});
		} finally {
			drain.resolve(false);
			await form.clean();
		}
	});

	it("aborts and drains a pending browser opener alongside the listener on expiry", async () => {
		const opener = Promise.withResolvers<Readonly<AbortSignal>>();
		const releaseOpener = Promise.withResolvers<void>();
		const closeStarted = Promise.withResolvers<void>();
		const form = fixture({
			open: async (signal) => {
				opener.resolve(signal);
				await releaseOpener.promise;
			},
			closeListener: () => {
				closeStarted.resolve();
				return Promise.resolve();
			},
		});
		try {
			const signal = await opener.promise;
			await form.expire();
			await closeStarted.promise;
			expect({ aborted: signal.aborted, expiryDisposals: form.release.mock.calls }).toStrictEqual({
				aborted: true,
				expiryDisposals: [],
			});
			releaseOpener.resolve();
			await form.result;
			expect(form.release.mock.calls).toStrictEqual([[]]);
		} finally {
			releaseOpener.resolve();
			await form.clean();
		}
	});

	it("does not start a private response if rendering crosses the form deadline", async () => {
		const advance = vi.fn<() => void>();
		const form = fixture({
			read: () =>
				Promise.resolve({
					status: "saved",
					target: { kind: "document" },
					revision: 4,
					get userComment() {
						advance();
						return sample;
					},
				}),
		});
		advance.mockImplementation(() => {
			form.advanceClock(120_000);
		});
		try {
			const page = await form.page();
			const { response } = await page.start;
			expect({ status: response.status, privateText: response.body.includes("not-a-resource") }).toStrictEqual({
				status: 404,
				privateText: false,
			});
		} finally {
			await form.clean();
		}
	});

	it("does not serve an earlier draft after the stored revision changes", async () => {
		const read = vi
			.fn<() => Promise<ExactReviewDraftState>>()
			.mockResolvedValueOnce(saved)
			.mockResolvedValueOnce({ status: "empty", revision: 5 });
		const form = fixture({ read });
		try {
			await form.action();
			const refreshed = await form.page();
			const { response } = await refreshed.start;
			expect({ status: response.status, privateText: response.body.includes("not-a-resource") }).toStrictEqual({
				status: 409,
				privateText: false,
			});
		} finally {
			await form.clean();
		}
	});

	it("does not read the draft on a non-exact review request", async () => {
		const form = fixture();
		try {
			const { pathname } = await form.review;
			const [wrongTarget, wrongHost, wrongOrigin] = await Promise.all([
				form.begin("GET", `${pathname}?extra`),
				form.begin("GET", pathname, "", { rawHeaders: ["Host", "localhost:4321"] }),
				form.begin("GET", pathname, "", { rawHeaders: ["Host", origin.host, "Origin", origin.origin] }),
			]);
			const rejected = await Promise.all([wrongTarget.start, wrongHost.start, wrongOrigin.start]);
			expect({ statuses: rejected.map(({ response }) => response.status), reads: form.read.mock.calls }).toStrictEqual({
				statuses: [404, 404, 404],
				reads: [],
			});
		} finally {
			await form.clean();
		}
	});

	it("requires Pi to pair the specific tab before issuing a draft or decision capability", async () => {
		const form = fixture();
		try {
			const launch = await form.review;
			const { pathname } = launch;
			const firstTab = await form.bootstrap();
			const otherTab = await form.begin("GET", pathname);
			const { response: offer } = await firstTab.start;
			await otherTab.finished;
			const pending = await form.begin("POST", pathname, `pairing=${reviewKey}`);
			const { response: before } = await pending.start;
			expect({
				launch: launch.href,
				status: offer.status,
				pending: before.body === offer.body,
				privateContent: [decisionKey, "not-a-resource"].some((value) => offer.body.includes(value)),
				reads: form.read.mock.calls,
				wrongCode: await form.approve("deadbeef"),
			}).toStrictEqual({
				launch: `${origin.origin}/review`,
				status: 200,
				pending: true,
				privateContent: false,
				reads: [],
				wrongCode: false,
			});
			const target = await form.action();
			const wrongRead = await form.begin("POST", pathname, `pairing=${otherTabKey}`);
			const codeOnly = await form.begin("POST", pathname, `pairing=${reviewCode}`);
			const wrongDecision = await form.begin("POST", target, `capability=${reviewKey}&decision=close`);
			const rejected = await Promise.all([wrongRead.start, codeOnly.start, wrongDecision.start]);
			expect({
				statuses: rejected.map((entry) => entry.response.status),
				reads: form.read.mock.calls,
				commits: form.commit.mock.calls,
				listenerCloses: form.close.mock.calls,
			}).toStrictEqual({ statuses: [404, 404, 404], reads: [[]], commits: [], listenerCloses: [] });
		} finally {
			await form.clean();
		}
	});

	it("keeps the original action and revision after disconnect and guards result delivery", async () => {
		const admitted = Promise.withResolvers<DraftRequestAuthority>();
		const finishCommit = Promise.withResolvers<void>();
		const drain = Promise.withResolvers<boolean>();
		const commit = vi.fn<PrivateReviewFormRequest["commit"]>((_action, _revision, authority) => {
			admitted.resolve(authority);
			return finishCommit.promise;
		});
		const form = fixture({ commit });
		const client = new AbortController();
		try {
			const target = await form.action();
			const first = await form.submit(target, "decision=save&userComment=%0D%0Aone+two", {
				disconnected: client.signal,
			});
			const authority = await admitted.promise;
			client.abort();
			const conflicting = await form.submit(target, "decision=save&userComment=other");
			const rejected = await conflicting.start;
			const repeat = await form.submit(target, "decision=save&userComment=%0aone%20two", {
				drain: drain.promise,
			});
			expect({ status: rejected.response.status, cancelled: authority.signal.aborted }).toStrictEqual({
				status: 409,
				cancelled: false,
			});
			finishCommit.resolve();
			await first.finished;
			const acknowledgement = await repeat.start;
			expect({
				calls: commit.mock.calls,
				start: acknowledgement.withinFence,
				drain: form.withinFence(),
				status: acknowledgement.response.status,
			}).toStrictEqual({
				calls: [
					[{ kind: "save", userComment: "\none two" }, saved.revision, authority],
					[{ kind: "save", userComment: "\none two" }, saved.revision, authority],
				],
				start: true,
				drain: false,
				status: 200,
			});
			expect(acknowledgement.response.body).not.toContain("one two");
			expect(acknowledgement.response.body).toContain("Private draft saved");
			drain.resolve(false);
			await repeat.finished;
			const replay = await form.submit(target, "decision=save&userComment=%0Aone+two");
			await expect(replay.start).resolves.toStrictEqual(acknowledgement);
			await form.expire();
			await form.result;
		} finally {
			finishCommit.resolve();
			drain.resolve(false);
			await form.clean();
		}
	});

	it("rechecks a retry while the committed Save is still settling", async () => {
		const stored = Promise.withResolvers<void>();
		const settle = Promise.withResolvers<void>();
		const commit = vi
			.fn<PrivateReviewFormRequest["commit"]>()
			.mockImplementationOnce(() => {
				stored.resolve();
				return settle.promise;
			})
			.mockRejectedValueOnce(new ReviewConflictError("revision"));
		const form = fixture({ commit });
		try {
			const target = await form.action();
			const body = "decision=save&userComment=private+comment";
			const first = await form.submit(target, body);
			await stored.promise;
			const retry = await form.submit(target, body);
			settle.resolve();
			await first.finished;
			const { response } = await retry.start;
			expect({
				status: response.status,
				attempts: commit.mock.calls.map(([action, revision]) => [action, revision]),
			}).toStrictEqual({
				status: 409,
				attempts: [
					[{ kind: "save", userComment: "private comment" }, 4],
					[{ kind: "save", userComment: "private comment" }, 4],
				],
			});
		} finally {
			settle.resolve();
			await form.clean();
		}
	});

	const revisionConflict = new ReviewConflictError("revision");

	it.each([
		revisionConflict,
		new AggregateError([revisionConflict, new Error("Lock release failed")], "Failed to release the review lock", {
			cause: revisionConflict,
		}),
	])("reports a superseded Save on exact retry with %j", async (failure) => {
		const commit = vi.fn<PrivateReviewFormRequest["commit"]>().mockResolvedValueOnce().mockRejectedValueOnce(failure);
		const form = fixture({ commit });
		try {
			const target = await form.action();
			const body = "decision=save&userComment=private+comment";
			const first = await form.submit(target, body);
			await first.finished;
			const refreshed = await form.page();
			const { response: refreshedResponse } = await refreshed.start;
			const retry = await form.submit(target, body);
			const { response } = await retry.start;
			expect({
				refreshClaimsSave: refreshedResponse.body.includes("Private draft saved"),
				status: response.status,
				attempts: commit.mock.calls.map(([action, revision]) => [action, revision]),
			}).toStrictEqual({
				refreshClaimsSave: false,
				status: 409,
				attempts: [
					[{ kind: "save", userComment: "private comment" }, 4],
					[{ kind: "save", userComment: "private comment" }, 4],
				],
			});
		} finally {
			await form.clean();
		}
	});

	it("retries a failed commit with the identical action and first revision, not a fresh snapshot", async () => {
		const commit = vi
			.fn<PrivateReviewFormRequest["commit"]>()
			.mockRejectedValueOnce(new Error("Commit receipt unavailable"))
			.mockResolvedValueOnce();
		const form = fixture({ commit });
		try {
			const target = await form.action();
			const body = "decision=save&userComment=private+comment";
			const first = await form.submit(target, body);
			const failure = await first.start;
			expect(failure.response.body).toContain("could not be verified");
			await first.finished;
			const refreshed = await form.page();
			await refreshed.finished;
			const retry = await form.submit(target, body);
			const succeeded = await retry.start;
			expect(succeeded.response.body).toContain("Private draft saved");
			expect({
				reads: form.read.mock.calls,
				attempts: commit.mock.calls.map(([action, rev]) => [action, rev]),
			}).toStrictEqual({
				reads: [[]],
				attempts: [
					[{ kind: "save", userComment: "private comment" }, 4],
					[{ kind: "save", userComment: "private comment" }, 4],
				],
			});
		} finally {
			await form.clean();
		}
	});

	it.each([
		["malformed percent", "decision=save&userComment=%GG"],
		["malformed UTF-8", "decision=save&userComment=%FF"],
		["extra field", "decision=save&userComment=text&userComment=more"],
		["unencoded bytes", "decision=save&userComment=é"],
		["terminal controls", "decision=save&userComment=%1B"],
		["oversized comment", `decision=save&userComment=${"x".repeat(16_385)}`],
		["wrong action", "decision=discard"],
	])("rejects %s without reserving the mutation", async (_case, body) => {
		const form = fixture();
		try {
			const target = await form.action();
			const bad = await form.submit(target, body);
			const rejected = await bad.start;
			expect({ status: rejected.response.status, commits: form.commit.mock.calls }).toStrictEqual({
				status: 400,
				commits: [],
			});
			const good = await form.submit(target, "decision=save&userComment=valid");
			const accepted = await good.start;
			expect(accepted.response.status).toBe(200);
		} finally {
			await form.clean();
		}
	});

	it("requires exact headers, bounded length, and a live request before admitting any mutation", async () => {
		const form = fixture();
		try {
			const target = await form.action();
			const body = "decision=save&userComment=valid";
			const headers = post(decisionBody(body));
			const invalidHeaders = [
				[...headers, "Content-Encoding", "identity"],
				[...headers, "Transfer-Encoding", "chunked"],
				[...headers, "Expect", "100-continue"],
				[...headers, "Host", origin.host],
				[...headers, "Origin", origin.origin],
				[...headers.slice(0, -1), `0${body.length}`],
				[...headers.slice(0, -1), "148000"],
				[...headers.slice(0, 3), "null", ...headers.slice(4)],
				["Host", "localhost:4321", ...headers.slice(2)],
			];
			const observations = await Promise.all(
				invalidHeaders.map(async (rawHeaders) => {
					const bad = await form.submit(target, body, { rawHeaders });
					const { response } = await bad.start;
					return { status: response.status, reads: bad.readBody.mock.calls };
				}),
			);
			expect(observations).toStrictEqual(invalidHeaders.map(() => ({ status: 404, reads: [] })));
			const client = new AbortController();
			const bodyRead = () => {
				client.abort();
				return Promise.resolve(decisionBody(body));
			};
			const disconnected = await form.submit(target, body, { disconnected: client.signal, bodyRead });
			await disconnected.finished;
			expect(form.commit.mock.calls).toStrictEqual([]);
		} finally {
			await form.clean();
		}
	});

	it("never includes draft text in a discard form or accepts extra fields in its confirmation", async () => {
		const form = fixture({ initial: "discard" });
		try {
			const page = await form.page();
			const { response } = await page.start;
			expect(response.body).toContain("Discard private draft?");
			expect(response.body).not.toMatch(/not-a-resource|<textarea/u);
			const target = formAction(response);
			const invalid = await form.submit(target, "decision=discard&userComment=private");
			const rejected = await invalid.start;
			expect({ status: rejected.response.status, reads: invalid.readBody.mock.calls }).toStrictEqual({
				status: 404,
				reads: [],
			});
			const valid = await form.submit(target, "decision=discard");
			const accepted = await valid.start;
			expect(accepted.response.body).toContain("Private draft discarded");
			expect(form.commit.mock.calls.map(([action, rev]) => [action, rev])).toStrictEqual([[{ kind: "discard" }, 4]]);
		} finally {
			await form.clean();
		}
	});

	it("revokes commit authority at the deadline before the expiry callback runs", async () => {
		const admitted = Promise.withResolvers<DraftRequestAuthority>();
		const finalCheck = Promise.withResolvers<void>();
		const committed = vi.fn<() => void>();
		const form = fixture({
			commit: async (_action, _revision, authority) => {
				admitted.resolve(authority);
				await finalCheck.promise;
				authority.requireCurrent();
				committed();
			},
		});
		try {
			const target = await form.action();
			const request = await form.submit(target, "decision=save&userComment=private");
			const authority = await admitted.promise;
			form.advanceClock(120_000);
			expect(authority.signal.aborted).toBe(false);
			finalCheck.resolve();
			await request.finished;
			await form.result;
			const { response } = await request.start;
			expect({
				aborted: authority.signal.aborted,
				committed: committed.mock.calls,
				status: response.status,
			}).toStrictEqual({
				aborted: true,
				committed: [],
				status: 404,
			});
		} finally {
			finalCheck.resolve();
			await form.clean();
		}
	});

	it("does not deliver a successful result after the point changes while a commit is pending", async () => {
		const stale = new Error("Fixture point changed");
		const requireCurrent = vi.fn<() => void>();
		const form = fixture({
			requireCurrent,
			commit: () => {
				requireCurrent.mockImplementation(() => {
					throw stale;
				});
				return Promise.resolve();
			},
		});
		try {
			const target = await form.action();
			const request = await form.submit(target, "decision=save&userComment=private");
			const rejected = await request.start;
			expect(rejected.response.status).toBe(404);
			await expect(form.result).rejects.toBe(stale);
		} finally {
			await form.clean();
		}
	});
});
