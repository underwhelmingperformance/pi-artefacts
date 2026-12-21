import { describe, expect, it, vi } from "vitest";

import { appDataInspectionSelection } from "../../src/domain/app-data-selection.ts";
import { presentAppDataGrantApproval } from "../../src/server/app-data-grant-approval.ts";
import type {
	LocalApprovalDependencies,
	LocalApprovalExchange,
	LocalApprovalListener,
} from "../../src/server/local-approval.ts";

const uuid = "12345678-1234-4234-8234-123456789abc";
const selection = appDataInspectionSelection({
	bindingId: `binding_${uuid}`,
	expectedBindingGeneration: `generation_${uuid}`,
	ref: { artefactId: `artefact_${uuid}`, version: 7 },
});
const origin = "http://127.0.0.1:4321";

function fixture() {
	const owner = new AbortController();
	const launched = Promise.withResolvers<URL>();
	const started = Promise.withResolvers<Parameters<LocalApprovalListener>[0]>();
	const close = vi.fn<() => Promise<void>>(() => Promise.resolve());
	const disposeExpiry = vi.fn<() => void>();
	const keys = ["a".repeat(64), "b".repeat(64)];
	const dependencies: LocalApprovalDependencies = {
		capability: () => keys.shift() ?? "",
		listen: (handler) => {
			started.resolve(handler);
			return Promise.resolve({ origin, close });
		},
		open: (url, _signal, requireCurrent) => {
			requireCurrent();
			launched.resolve(new URL(url));
			return Promise.resolve();
		},
		monotonicNow: () => 0,
		scheduleExpiry: () => disposeExpiry,
	};
	return { owner, dependencies, launched: launched.promise, handler: started.promise, close, disposeExpiry };
}

function review(url: Readonly<Pick<URL, "host" | "pathname">>) {
	return {
		method: "GET",
		target: url.pathname,
		rawHeaders: ["Host", url.host],
		disconnected: new AbortController().signal,
		readBody: () => Promise.resolve(""),
		respond: vi.fn<LocalApprovalExchange["respond"]>(() => Promise.resolve(true)),
	};
}

describe(presentAppDataGrantApproval, () => {
	it.each([
		{ action: "grant", decision: "approved", message: "Return to Pi to see the outcome." },
		{ action: "cancel", decision: "cancelled", message: "This request will not grant application data access." },
	])("accepts the trusted form's $action decision", async ({ action, decision, message }) => {
		const pending = fixture();
		const result = presentAppDataGrantApproval(
			{
				display: { selection, title: "Local <script>", publishedAt: "2026-01-12 11:15:22.345 UTC" },
				signal: pending.owner.signal,
				requireCurrent: () => {},
				diagnose: () => {},
				admitForm: (admit) => {
					admit();
					return Promise.resolve();
				},
			},
			pending.dependencies,
		);
		try {
			const url = await pending.launched;
			const handle = await pending.handler;
			const form = review(url);
			await handle(form);
			const target = `/decision/${"b".repeat(64)}`;
			const body = `decision=${action}`;
			const respond = vi.fn<LocalApprovalExchange["respond"]>(() => Promise.resolve(true));
			await handle({
				...form,
				method: "POST",
				target,
				rawHeaders: [
					"Host",
					url.host,
					"Origin",
					origin,
					"Content-Type",
					"application/x-www-form-urlencoded",
					"Content-Length",
					String(body.length),
				],
				readBody: () => Promise.resolve(body),
				respond,
			});
			expect({
				form: form.respond.mock.calls[0]?.[0].body.includes(`action="${target}"`),
				acknowledgement: respond.mock.calls[0]?.[0].body.includes(message),
				decision: await result,
				closed: pending.close.mock.calls,
			}).toStrictEqual({ form: true, acknowledgement: true, decision, closed: [[]] });
		} finally {
			pending.owner.abort();
			await Promise.allSettled([result]);
		}
	});

	it("issues the form only after the exact selection fence drains and viewing does not approve", async () => {
		const pending = fixture();
		const admitted = Promise.withResolvers<void>();
		const drain = Promise.withResolvers<void>();
		const diagnose = vi.fn<(error: Readonly<Error>) => void>();
		const result = presentAppDataGrantApproval(
			{
				display: { selection, title: "Local <script>", publishedAt: "2026-01-12 11:15:22.345 UTC" },
				signal: pending.owner.signal,
				requireCurrent: () => {},
				diagnose,
				admitForm: async (admit) => {
					admit();
					admitted.resolve();
					await drain.promise;
				},
			},
			pending.dependencies,
		);
		try {
			const form = review(await pending.launched);
			const handle = await pending.handler;
			const issued = handle(form);
			await admitted.promise;
			expect({ replies: form.respond.mock.calls, closes: pending.close.mock.calls }).toStrictEqual({
				replies: [],
				closes: [],
			});
			drain.resolve();
			await issued;
			const [reply] = form.respond.mock.calls;
			const expectedText = [
				"Local &lt;script&gt;",
				"Published</dt><dd>2026-01-12 11:15:22.345 UTC",
				"/artefacts data-grant",
				`<dd>${selection.ref.version}</dd>`,
				"model context",
				"Pi transcript",
				">Cancel</button>",
			];
			expect({
				status: reply?.[0].status,
				missing: expectedText.filter((text) => reply?.[0].body.includes(text) !== true),
				script: reply?.[0].body.includes("<script"),
				identity: reply?.[0].body.includes(uuid),
				denyByDefault: reply?.[0].headers["Content-Security-Policy"]?.includes("default-src 'none'"),
			}).toStrictEqual({
				status: 200,
				missing: [],
				script: false,
				identity: false,
				denyByDefault: true,
			});
			pending.owner.abort();
			expect({
				decision: await result,
				closes: pending.close.mock.calls,
				disposals: pending.disposeExpiry.mock.calls,
				diagnostics: diagnose.mock.calls,
			}).toStrictEqual({
				decision: "cancelled",
				closes: [[]],
				disposals: [[]],
				diagnostics: [],
			});
		} finally {
			pending.owner.abort();
			drain.resolve();
			await Promise.allSettled([result]);
		}
	});
});
