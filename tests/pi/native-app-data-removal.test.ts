import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { addAbortListener } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationId } from "../../src/api/types.ts";
import type { AppDataRemovalReceipt } from "../../src/domain/app-data.ts";
import { dataFields } from "../../src/domain/input-errors.ts";
import { createStandaloneArtefacts } from "../../src/extension.ts";
import type { AppDataRemovalPresentation } from "../../src/pi/authoring-runtime.ts";
import type { DesktopHandoffDependencies } from "../../src/pi/desktop-url-handoff.ts";
import { PiRegistryAttemptError } from "../../src/pi/registry-append.ts";
import { presentRemovalApproval } from "../../src/server/removal-approval.ts";
import { AppDataAuthorityError } from "../../src/service/app-data-service.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import type { AppDataStoreOptions } from "../../src/storage/app-data-store.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { appDataEvidence } from "../storage/app-data-evidence.ts";
import { seedInspectionData } from "./native-app-data-fixture.ts";
import {
	closeNativePiFixtures,
	fetchLoopback,
	fixture,
	invokeTool,
	lastRoot,
	nativeHost,
	observeTui,
	publishForInspection,
	publishGalleryDispatch,
} from "./native-authoring-fixture.ts";

function removalCommand(binding: BindingSnapshot, operationId?: string) {
	const ref = binding.selectedVersion;
	assert.ok(ref);
	return `/artefacts data-remove ${JSON.stringify({ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref, operationId })}`;
}

function removalReceiptNotice(message: string, receipt: AppDataRemovalReceipt) {
	const { documentCount } = receipt;
	return {
		message: `Local tracker · v1\n${message}\nDocuments removed: ${documentCount}. All publications and backups remain.`,
		type: "info",
	};
}

function loseRemovalResult(commit: boolean) {
	const checks: { operationId: OperationId; receiptOnly: boolean }[] = [];
	let failProof = false;
	const store: AppDataStoreOptions = {
		queries: (database) => ({
			removeAppData: async (change, approve) => {
				if (commit) {
					await database.removeAppData(change, approve);
				} else {
					approve();
				}
				failProof = true;
				throw new Error("Lost the response to the removal request");
			},
			appDataPreview: (...args) => {
				const [, { operationId }, receiptOnly] = args;
				checks.push({ operationId, receiptOnly });
				if (failProof) {
					failProof = false;
					return Promise.reject(new Error("Could not verify the receipt"));
				}
				return database.appDataPreview(...args);
			},
		}),
	};
	return { checks, store };
}

const chooseRemoval: ExtensionUIContext["select"] = (_heading, rows, options) => {
	if (!rows.includes("Cancel removal")) {
		return Promise.resolve(rows[0]);
	}
	assert.ok(options?.signal);
	const dismissed = Promise.withResolvers<undefined>();
	addAbortListener(options.signal, () => {
		dismissed.resolve(void 0);
	});
	return dismissed.promise;
};

function controlStandaloneRemovalFence(pause?: "before commit" | "after commit") {
	const native = new KernelLocks();
	const entered = Promise.withResolvers<Readonly<AbortSignal>>();
	const resume = Promise.withResolvers<void>();
	const hold = async (signal: Readonly<AbortSignal> | undefined) => {
		assert.ok(signal);
		entered.resolve(signal);
		await resume.promise;
	};
	let releaseFailure: Error | undefined = void 0;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (options?.waitMs !== 0) {
				return lock;
			}
			const failure = releaseFailure;
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						if (pause === "before commit") {
							await hold(scope.signal);
						}
						return use(scope);
					}, signal),
				close: async () => {
					if (pause === "after commit") {
						await hold(options.signal);
					}
					await lock.close();
					if (failure !== undefined) {
						throw failure;
					}
				},
			};
		},
	};
	return {
		locks,
		entered: entered.promise,
		resume: resume.resolve,
		failRelease: (failure: Readonly<Error>) => {
			releaseFailure = errorCause(failure);
		},
	};
}

async function approveStandaloneRemoval(target: string, form: string): Promise<void> {
	const decisionPath = /<form method="post" action="(?<path>\/decision\/[^"]+)"/u.exec(form)?.groups?.["path"];
	assert.ok(decisionPath !== undefined);
	const { origin } = new URL(target);
	const url = new URL(decisionPath, origin);
	assert.equal(url.origin, origin);
	const reply = await fetch(url, {
		method: "POST",
		redirect: "error",
		headers: { origin, "content-type": "application/x-www-form-urlencoded" },
		body: "decision=remove",
	});
	assert.equal(reply.status, 200);
	await reply.text();
}

interface StandaloneRemovalReview {
	readonly cancel: () => void;
	readonly approve: () => Promise<void>;
	readonly cancelAtFence: () => Promise<void>;
	readonly replay: () => Promise<void>;
	readonly failRelease: () => void;
}

type RemovalSelector = Readonly<Pick<PromiseWithResolvers<string | undefined>, "resolve" | "reject">>;

function dismissRemovalSelector(selector: RemovalSelector): void {
	selector.resolve(void 0);
}

const standaloneRemovalReviewOutcomes = [
	{
		name: "Pi cancellation while waiting for browser approval",
		pause: undefined,
		dismissSelector: dismissRemovalSelector,
		decide: ({ cancel }: StandaloneRemovalReview) => {
			cancel();
		},
		expected: { stateUnchanged: true, active: true, diagnostics: [], notifications: [] },
	},
	{
		name: "Pi cancellation after browser approval, before commit",
		pause: "before commit",
		dismissSelector: dismissRemovalSelector,
		decide: async ({ approve, cancelAtFence }: StandaloneRemovalReview) => {
			await approve();
			await cancelAtFence();
		},
		expected: { stateUnchanged: true, active: true, diagnostics: [], notifications: [] },
	},
	{
		name: "Pi cancellation before commit with independent release failure",
		pause: "before commit",
		dismissSelector: dismissRemovalSelector,
		decide: async ({ approve, cancelAtFence, failRelease }: StandaloneRemovalReview) => {
			failRelease();
			await approve();
			await cancelAtFence();
		},
		expected: {
			stateUnchanged: true,
			active: true,
			diagnostics: ["Application data removal reported an internal diagnostic."],
			notifications: [],
		},
	},
	{
		name: "Pi cancellation after commit",
		pause: "after commit",
		dismissSelector: dismissRemovalSelector,
		decide: async ({ approve, cancelAtFence, replay }: StandaloneRemovalReview) => {
			await approve();
			await cancelAtFence();
			await replay();
		},
		expected: {
			stateUnchanged: false,
			active: false,
			diagnostics: [],
			notifications: [
				{ message: "Application data removed.", type: "info" },
				{ message: "Application data removal already committed for this operation.", type: "info" },
			],
		},
	},
	{
		name: "commit with independent release failure",
		pause: undefined,
		dismissSelector: dismissRemovalSelector,
		decide: ({ approve, failRelease }: StandaloneRemovalReview) => {
			failRelease();
			return approve();
		},
		expected: {
			stateUnchanged: false,
			active: false,
			diagnostics: ["Application data removal reported an internal diagnostic."],
			notifications: [{ message: "Application data removed.", type: "info" }],
		},
	},
	...[
		{
			name: "commit with exact selector dismissal abort",
			rejectOnDismissal: (reason: unknown) => reason,
			diagnostics: [],
		},
		{
			name: "commit with independent selector dismissal failure",
			rejectOnDismissal: () => new Error("Private selector dismissal failure: private-value"),
			diagnostics: ["Application data removal reported an internal diagnostic."],
		},
	].map(({ name, rejectOnDismissal, diagnostics }) => ({
		name,
		pause: undefined,
		dismissSelector: (selector: RemovalSelector, signal: Readonly<AbortSignal>) => {
			selector.reject(rejectOnDismissal(signal.reason));
		},
		decide: async ({ approve, replay }: StandaloneRemovalReview) => {
			await approve();
			await replay();
		},
		expected: {
			stateUnchanged: false,
			active: false,
			diagnostics,
			notifications: [
				{ message: "Application data removed.", type: "info" },
				{ message: "Application data removal already committed for this operation.", type: "info" },
			],
		},
	})),
] as const;

describe("native Pi authoring", () => {
	afterEach(closeNativePiFixtures);

	it.each([
		{
			commit: true,
			after: seedInspectionData,
			message:
				"Application data removal already committed for this operation.\nDocuments removed: 1. All publications and backups remain.",
		},
		{
			commit: false,
			after: () => Promise.resolve(),
			message: "The earlier request did not remove any data. Start a new review to remove it.",
		},
	])("checks an uncertain removal without repeating it (committed: $commit)", async ({ commit, after, message }) => {
		const { checks, store } = loseRemovalResult(commit);
		const reviews: OperationId[] = [];
		const { host, roots, ui } = await fixture({
			composition: { appDataRemoval: { newOperationId, store } },
			presentAppDataRemoval: async (request) => {
				await request.admitForm(() => {
					reviews.push(request.display.operationId);
				}, request.signal);
				return "approved";
			},
		});
		const { session } = host.runtime;
		const notices = await observeTui(session, ui, chooseRemoval);
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		await session.prompt("/artefacts data-remove");
		const [operationId] = reviews;
		assert.ok(operationId);
		await after(root, binding);
		const evidence = appDataEvidence(root, binding.artefactId);
		const before = evidence.read();
		await session.prompt("/artefacts data-remove");
		expect({ notices, reviews, checks, state: evidence.read(), errors: host.errors }).toStrictEqual({
			notices: [
				{
					message:
						"Pi could not verify removal. Choose the same artefact in /artefacts data-remove to check the result before starting another review.",
					type: "error",
				},
				{ message: `Local tracker · v1\n${message}`, type: "info" },
			],
			reviews: [operationId],
			checks: [false, true, true].map((receiptOnly) => ({ operationId, receiptOnly })),
			state: before,
			errors: [],
		});
	});

	it("checks the last committed removal before reviewing recreated documents in a reopened session", async () => {
		const { store } = loseRemovalResult(true);
		const removedAt = Date.parse("2026-01-15T13:00:30Z");
		const first = await fixture({
			persistent: true,
			composition: { appDataRemoval: { newOperationId, store: { ...store, now: () => removedAt } } },
			presentAppDataRemoval: async (request) => {
				await request.admitForm(() => {}, request.signal);
				return "approved";
			},
		});
		const { session } = first.host.runtime;
		await observeTui(session, first.ui, chooseRemoval);
		const { binding } = await publishForInspection(first.host);
		const root = lastRoot(first.roots);
		await seedInspectionData(root, binding);
		session.sessionManager.appendMessage({ role: "user", content: "Persist the removal session", timestamp: 0 });
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		await session.prompt("/artefacts data-remove");
		await first.host.runtime.dispose();

		const review = vi.fn<AppDataRemovalPresentation["confirm"]>(() => Promise.resolve("cancelled"));
		const nextId = vi.fn<typeof newOperationId>(newOperationId);
		const second = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.open(path, sessionDir, cwd),
			composition: { appDataRemoval: { newOperationId: nextId } },
			presentAppDataRemoval: review,
		});
		const resumed = second.host.runtime.session;
		const prompts: { heading: string; rows: string[]; kind: string | undefined }[] = [];
		const choices = ["Done", "Review current documents for removal"];
		const history: ExtensionUIContext["select"] = (heading, rows, options) => {
			prompts.push({ heading, rows, kind: options?.blockedKind });
			return Promise.resolve(choices.shift());
		};
		const select = vi
			.fn<ExtensionUIContext["select"]>(chooseRemoval)
			.mockImplementationOnce(chooseRemoval)
			.mockImplementationOnce(history)
			.mockImplementationOnce(chooseRemoval)
			.mockImplementationOnce(history);
		const notices = await observeTui(resumed, second.ui, select);
		const reopened = lastRoot(second.roots);
		await seedInspectionData(reopened, binding);
		const evidence = appDataEvidence(reopened, binding.artefactId);
		const before = evidence.read();
		const result = () => ({
			prompts,
			reviews: review.mock.calls.length,
			generated: nextId.mock.calls.length,
			state: evidence.read(),
			notices,
			errors: second.host.errors,
		});
		const previous = {
			heading:
				"Local tracker · v1\nLast removal for this selection in this session · 2026-01-15 13:00:30 UTC\nDocuments removed: 1. All publications and backups remain.",
			rows: ["Done", "Review current documents for removal"],
			kind: "permission",
		};
		await resumed.prompt("/artefacts data-remove");
		expect(result()).toStrictEqual({
			prompts: [previous],
			reviews: 0,
			generated: 0,
			state: before,
			notices: [],
			errors: [],
		});
		await resumed.prompt("/artefacts data-remove");
		expect(result()).toStrictEqual({
			prompts: [previous, previous],
			reviews: 1,
			generated: 1,
			state: before,
			notices: [],
			errors: [],
		});
	});

	it("opens a data removal review only when consent is needed", async () => {
		const operationId = newOperationId();
		const reviews: Parameters<AppDataRemovalPresentation["confirm"]>[0]["display"][] = [];
		const dialogChoices: { choices: string[]; kind: string | undefined }[] = [];
		const value = await fixture({
			composition: { appDataRemoval: { newOperationId: () => operationId } },
			presentAppDataRemoval: async (request) => {
				request.requireCurrent();
				await request.admitForm(() => {
					reviews.push(request.display);
				}, request.signal);
				return "approved";
			},
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const select = vi
			.fn<ExtensionUIContext["select"]>((_title, choices, options) => {
				dialogChoices.push({ choices, kind: options?.blockedKind });
				const closed = Promise.withResolvers<string>();
				assert.ok(options?.signal);
				options.signal.addEventListener(
					"abort",
					() => {
						closed.resolve("dialog dismissed");
					},
					{ once: true },
				);
				return closed.promise;
			})
			.mockImplementationOnce((_heading, rows) => Promise.resolve(rows[0]));
		const notifications = await observeTui(session, value.ui, select);
		const { binding, draft, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		const evidence = appDataEvidence(root, binding.artefactId);
		await session.prompt(removalCommand(binding));
		const { incarnation, revision } = await seedInspectionData(root, binding);
		const receipt = { operationId, incarnation, revision, documentCount: 1 };
		const before = {
			state: evidence.read(),
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
		};
		await session.prompt(removalCommand(binding, "invalid"));
		await session.prompt(removalCommand({ ...binding, generation: draft.generation }, operationId));
		expect(evidence.read()).toBe(before.state);
		expect({ reviews, dialogChoices }).toStrictEqual({ reviews: [], dialogChoices: [] });
		await session.prompt("/artefacts data-remove");
		const next = await seedInspectionData(root, binding);
		const secondId = newOperationId();
		const recreated = evidence.read();
		expect(recreated).not.toBe(before.state);
		await session.prompt(removalCommand(binding, operationId));
		expect(evidence.read()).toBe(recreated);
		await session.prompt(removalCommand(binding, secondId));
		expect({
			retainedValue: evidence.read().includes("private-value"),
			state: await new AppDataStore(root).inspect(binding.artefactId, () => {}),
			branch: session.sessionManager.getBranch(),
			appends: host.appendCalls,
			errors: host.errors,
			messages: value.messages,
			dialogChoices,
			reviews,
			notifications,
		}).toStrictEqual({
			...before,
			state: undefined,
			retainedValue: false,
			errors: [],
			messages: [],
			dialogChoices: [operationId, secondId].map(() => ({ choices: ["Cancel removal"], kind: "permission" })),
			reviews: [operationId, secondId].map((id) => ({
				operationId: id,
				title: version.title,
				documentCount: 1,
				publishedAt: `${version.createdAt.slice(0, -1).replace("T", " ")} UTC`,
				selection: { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
			})),
			notifications: [
				{ message: "Local tracker · v1\nNo local data to remove.", type: "info" },
				{
					message: "Use /artefacts data-remove to choose an artefact on this branch.",
					type: "error",
				},
				{ message: "Application data is not authorised for the exact version and binding", type: "error" },
				removalReceiptNotice("Application data removed.", receipt),
				removalReceiptNotice("Application data removal already committed for this operation.", receipt),
				removalReceiptNotice("Application data removed.", {
					operationId: secondId,
					incarnation: next.incarnation,
					revision: next.revision,
					documentCount: 1,
				}),
			],
		});
		value.unsubscribe();
	});

	it.each([
		{
			source: "browser opener",
			open: (failure: Readonly<Error>) => Promise.reject(failure),
			close: () => Promise.resolve(),
			beforeCancel: (closing: Promise<void>) => closing,
		},
		{
			source: "listener close",
			open: () => Promise.resolve(),
			close: (failure: Readonly<Error>) => Promise.reject(failure),
			beforeCancel: () => Promise.resolve(),
		},
	])(
		"reports a removal presenter failure from the $source despite Pi cancellation",
		async ({ open: openBrowser, close, beforeCancel }) => {
			const opened = Promise.withResolvers<Readonly<AbortSignal>>();
			const closing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const selector = Promise.withResolvers<string>();
			const failure = new AppDataAuthorityError();
			let capability = 0;
			const value = await fixture({
				presentAppDataRemoval: (request) =>
					presentRemovalApproval(request, {
						capability: () => String(++capability).padStart(64, "0"),
						monotonicNow: () => 0,
						scheduleExpiry: () => () => {},
						listen: () =>
							Promise.resolve({
								origin: "http://127.0.0.1:54321",
								close: async () => {
									closing.resolve();
									await release.promise;
									await close(failure);
								},
							}),
						open: () => {
							opened.resolve(request.signal);
							return openBrowser(failure);
						},
					}),
			});
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui, () => selector.promise);
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			const evidence = appDataEvidence(root, binding.artefactId);
			const before = evidence.read();
			const pending = session.prompt(removalCommand(binding));
			try {
				const ended = (async () => {
					await pending;
					assert.fail("Removal ended before the presenter finished draining");
				})();
				const signal = await Promise.race([opened.promise, ended]);
				await Promise.race([beforeCancel(closing.promise), ended]);
				const cancelled = Promise.withResolvers<void>();
				const listener = addAbortListener(signal, () => {
					cancelled.resolve();
				});
				try {
					selector.resolve("Cancel removal");
					await Promise.race([cancelled.promise, ended]);
				} finally {
					listener[Symbol.dispose]();
				}
				await Promise.race([closing.promise, ended]);
				release.resolve();
				await pending;
				expect({ notifications, state: evidence.read(), errors: host.errors }).toStrictEqual({
					notifications: [{ message: failure.message, type: "error" }],
					state: before,
					errors: [],
				});
			} finally {
				selector.resolve("Cancel removal");
				release.resolve();
				await pending;
				value.unsubscribe();
			}
		},
	);

	it("delivers a real presenter expiry after selector failure and diagnoses a detached opener after delivery", async () => {
		const opened = Promise.withResolvers<Readonly<AbortSignal>>();
		const handoff = Promise.withResolvers<void>();
		const expiry = Promise.withResolvers<() => void>();
		const closing = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const selector = Promise.withResolvers<string>();
		let capability = 0;
		let now = 0;
		const value = await fixture({
			presentAppDataRemoval: (request) =>
				presentRemovalApproval(request, {
					capability: () => String(++capability).padStart(64, "0"),
					monotonicNow: () => now,
					scheduleExpiry: (expire, delayMs) => {
						expiry.resolve(() => {
							now += delayMs;
							expire();
						});
						return () => {};
					},
					listen: () =>
						Promise.resolve({
							origin: "http://127.0.0.1:54321",
							close: () => {
								closing.resolve();
								return closed.promise;
							},
						}),
					open: () => {
						opened.resolve(request.signal);
						return handoff.promise;
					},
				}),
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notices = await observeTui(session, value.ui, () => selector.promise);
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const evidence = appDataEvidence(root, binding.artefactId);
		const before = evidence.read();
		const pending = session.prompt(removalCommand(binding));
		try {
			const ended = (async () => {
				await pending;
				assert.fail("Removal ended before listener disposal");
			})();
			const signal = await Promise.race([opened.promise, ended]);
			(await expiry.promise)();
			await Promise.race([closing.promise, ended]);
			const aborted = Promise.withResolvers<void>();
			const failure = new Error("Private selector failure after expiry");
			const listener = addAbortListener(signal, () => {
				aborted.resolve();
			});
			try {
				selector.reject(failure);
				await Promise.race([aborted.promise, ended]);
			} finally {
				listener[Symbol.dispose]();
			}
			closed.resolve();
			await pending;
			const replacement = await observeTui(session, value.ui);
			const opener = new Error("Private opener failure after delivery");
			handoff.reject(opener);
			await Promise.allSettled([handoff.promise]);
			expect({
				notices,
				replacement,
				diagnostics: host.diagnostics,
				errors: host.errors,
				state: evidence.read(),
			}).toStrictEqual({
				notices: [{ message: "Local tracker · v1\nReview expired. No data removed.", type: "info" }],
				replacement: [],
				diagnostics: [failure, opener],
				errors: [],
				state: before,
			});
		} finally {
			selector.resolve("Cancel removal");
			handoff.resolve();
			closed.resolve();
			await pending;
			value.unsubscribe();
		}
	});

	it.each([
		{
			ui: "current",
			switchUi: () => {},
			notices: [{ message: "Application data could not be removed.", type: "error" }],
		},
		{
			ui: "replaced",
			switchUi: (replace: () => void) => {
				replace();
			},
			notices: [],
		},
	])("diagnoses the real presenter opener and disposal aggregate with a $ui TUI", async ({ switchUi, notices }) => {
		const opener = new Error("Private opener failure");
		const disposal = new Error("Private disposal failure");
		const closing = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const selector = Promise.withResolvers<string>();
		const redactedDiagnostics: string[] = [];
		let capability = 0;
		const value = await fixture({
			composition: {
				appDataRemoval: {
					onDiagnostic: () => {
						redactedDiagnostics.push("internal removal diagnostic");
					},
				},
			},
			presentAppDataRemoval: (request) =>
				presentRemovalApproval(request, {
					capability: () => String(++capability).padStart(64, "0"),
					monotonicNow: () => 0,
					scheduleExpiry: () => () => {},
					listen: () =>
						Promise.resolve({
							origin: "http://127.0.0.1:54321",
							close: async () => {
								closing.resolve();
								await closed.promise;
								throw disposal;
							},
						}),
					open: () => Promise.reject(opener),
				}),
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const dismissing = Promise.withResolvers<void>();
		const original = await observeTui(session, value.ui, (_title, _choices, options) => {
			assert.ok(options?.signal);
			const listener = addAbortListener(options.signal, () => {
				dismissing.resolve();
			});
			return selector.promise.finally(() => {
				listener[Symbol.dispose]();
			});
		});
		const replacement: string[] = [];
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const evidence = appDataEvidence(root, binding.artefactId);
		const before = evidence.read();
		const pending = session.prompt(removalCommand(binding));
		try {
			await Promise.race([closing.promise, pending.then(() => assert.fail("Removal ended before listener disposal"))]);
			switchUi(() => {
				session.extensionRunner.setUIContext(
					{
						...value.ui(),
						select: () => assert.fail("Unexpected second selector"),
						notify: (message) => {
							replacement.push(message);
						},
					},
					"tui",
				);
			});
			closed.resolve();
			await Promise.race([dismissing.promise, pending.then(() => assert.fail("Removal ended before dismissal"))]);
			expect({ original, replacement }).toStrictEqual({ original: [], replacement: [] });
			selector.resolve("Cancel removal");
			await pending;
			const [aggregate] = host.diagnostics;
			assert.ok(aggregate instanceof AggregateError);
			expect({
				original,
				replacement,
				count: host.diagnostics.length,
				causes: aggregate.errors,
				cause: aggregate.cause,
				redactedDiagnostics,
				errors: host.errors,
				state: evidence.read(),
			}).toStrictEqual({
				original: notices,
				replacement: [],
				count: 1,
				causes: [opener, disposal],
				cause: opener,
				redactedDiagnostics: ["internal removal diagnostic"],
				errors: [],
				state: before,
			});
		} finally {
			selector.resolve("Cancel removal");
			closed.resolve();
			await pending;
			value.unsubscribe();
		}
	});

	const browserDrainFailure = new AppDataAuthorityError();

	it.each([
		{ outcome: "cancelled", finish: () => "cancelled" as const, expectedNotices: [] },
		{
			outcome: "expired",
			finish: () => "expired" as const,
			expectedNotices: [{ message: "Local tracker · v1\nReview expired. No data removed.", type: "info" }],
		},
		{
			outcome: "failed",
			finish: () => {
				throw browserDrainFailure;
			},
			expectedNotices: [{ message: browserDrainFailure.message, type: "error" }],
		},
	])(
		"diagnoses an independent selector rejection without replacing browser outcome $outcome",
		async ({ finish, expectedNotices }) => {
			const closing = Promise.withResolvers<Readonly<AbortSignal>>();
			const release = Promise.withResolvers<void>();
			const selector = Promise.withResolvers<string>();
			const redactedDiagnostics: string[] = [];
			const value = await fixture({
				composition: {
					appDataRemoval: {
						onDiagnostic: () => {
							redactedDiagnostics.push("internal removal diagnostic");
						},
					},
				},
				presentAppDataRemoval: async (request) => {
					closing.resolve(request.signal);
					await release.promise;
					return finish();
				},
			});
			const { host, roots } = value;
			const { session } = host.runtime;
			const notices = await observeTui(session, value.ui, () => selector.promise);
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			const evidence = appDataEvidence(root, binding.artefactId);
			const before = evidence.read();
			const pending = session.prompt(removalCommand(binding));
			try {
				const ended = (async () => {
					await pending;
					assert.fail("Removal ended before the browser drained");
				})();
				const signal = await Promise.race([closing.promise, ended]);
				const cancelled = Promise.withResolvers<void>();
				const listener = addAbortListener(signal, () => {
					cancelled.resolve();
				});
				const failure = new Error("Private selector failure during browser drainage");
				try {
					selector.reject(failure);
					await Promise.race([cancelled.promise, ended]);
				} finally {
					listener[Symbol.dispose]();
				}
				release.resolve();
				await pending;
				expect({
					notices,
					typed: host.diagnostics,
					redactedDiagnostics,
					state: evidence.read(),
					errors: host.errors,
				}).toStrictEqual({
					notices: expectedNotices,
					typed: [failure],
					redactedDiagnostics: ["internal removal diagnostic"],
					state: before,
					errors: [],
				});
			} finally {
				selector.resolve("Cancel removal");
				release.resolve();
				await pending;
				value.unsubscribe();
			}
		},
	);

	it.each([
		{
			phase: "before browser approval",
			committed: false,
			advance: (reviewing: Promise<Readonly<AbortSignal>>) => reviewing,
			retry: () => Promise.resolve(),
			retryNotices: [],
		},
		{
			phase: "while the proven commit drains",
			committed: true,
			advance: async (
				reviewing: Promise<Readonly<AbortSignal>>,
				approve: () => void,
				fence: Promise<Readonly<AbortSignal>>,
			) => {
				await reviewing;
				approve();
				return fence;
			},
			retry: (invoke: () => Promise<void>) => invoke(),
			retryNotices: [{ message: "Application data removal already committed for this operation.", type: "info" }],
		},
	])(
		"diagnoses the original removal selector rejection once $phase",
		async ({ committed, advance, retry, retryNotices }) => {
			const fence = controlStandaloneRemovalFence("after commit");
			const reviewing = Promise.withResolvers<Readonly<AbortSignal>>();
			const approve = Promise.withResolvers<void>();
			const selector = Promise.withResolvers<string>();
			const redactedDiagnostics: string[] = [];
			const value = await fixture({
				storeOptions: { locks: fence.locks },
				composition: {
					appDataRemoval: {
						onDiagnostic: () => {
							redactedDiagnostics.push("internal removal diagnostic");
						},
					},
				},
				presentAppDataRemoval: async (request) => {
					await request.admitForm(() => {}, request.signal);
					reviewing.resolve(request.signal);
					await approve.promise;
					return "approved";
				},
			});
			const { host, roots } = value;
			const { session } = host.runtime;
			const original = await observeTui(session, value.ui, () => selector.promise);
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			const { incarnation, revision } = await seedInspectionData(root, binding);
			const operationId = newOperationId();
			const receipt = { operationId, incarnation, revision, documentCount: 1 };
			const evidence = appDataEvidence(root, binding.artefactId);
			const state = evidence.read();
			const plan = removalCommand(binding, operationId);
			const pending = session.prompt(plan);
			try {
				const ended = (async () => {
					await pending;
					assert.fail("Removal did not reach the controlled phase");
				})();
				const signal = await Promise.race([advance(reviewing.promise, approve.resolve, fence.entered), ended]);
				expect(evidence.read() === state).toBe(!committed);
				const replacement: { readonly message: string; readonly type: string | undefined }[] = [];
				session.extensionRunner.setUIContext(
					{
						...value.ui(),
						select: () => assert.fail("Unexpected second selector"),
						notify: (message, type) => {
							replacement.push({ message, type });
						},
					},
					"tui",
				);
				const failure = new Error("The original Pi removal selector failed");
				const cancelled = Promise.withResolvers<void>();
				const listener = addAbortListener(signal, () => {
					cancelled.resolve();
				});
				try {
					selector.reject(failure);
					await Promise.race([cancelled.promise, ended]);
				} finally {
					listener[Symbol.dispose]();
				}
				approve.resolve();
				fence.resume();
				await pending;
				expect({
					original,
					replacement,
					typed: host.diagnostics,
					redactedDiagnostics,
					errors: host.errors,
				}).toStrictEqual({
					original: [],
					replacement: [],
					typed: [failure],
					redactedDiagnostics: ["internal removal diagnostic"],
					errors: [],
				});
				await retry(() => session.prompt(plan));
				expect(replacement).toStrictEqual(retryNotices.map(({ message }) => removalReceiptNotice(message, receipt)));
				expect(evidence.read() === state).toBe(!committed);
			} finally {
				selector.resolve("Cancel removal");
				approve.resolve();
				fence.resume();
				await pending;
				value.unsubscribe();
			}
		},
	);

	it("reports and replays the exact removal receipt after publication through another binding advances the head", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const fence = controlStandaloneRemovalFence();
		const dismissing = Promise.withResolvers<void>();
		const selector = Promise.withResolvers<string>();
		const reviewIds: OperationId[] = [];
		const value = await fixture({
			persistent: true,
			storeOptions: { locks: fence.locks },
			presentAppDataRemoval: async (request) => {
				await request.admitForm(() => {
					reviewIds.push(request.display.operationId);
				}, request.signal);
				return "approved";
			},
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notices = await observeTui(session, value.ui, (_title, _choices, options) => {
			assert.ok(options?.signal);
			const listener = addAbortListener(options.signal, () => {
				dismissing.resolve();
			});
			return selector.promise.finally(() => {
				listener[Symbol.dispose]();
			});
		});
		const { client, binding, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		session.sessionManager.appendMessage({
			role: "user",
			content: "Persist the original removal session",
			timestamp: 0,
		});
		const sessionFile = session.sessionManager.getSessionFile();
		assert.ok(sessionFile !== undefined);
		const inherited = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.forkFrom(sessionFile, cwd, sessionDir),
		});
		const inheritedNotices = await observeTui(inherited.host.runtime.session, inherited.ui);
		const [adopted] = await inherited.host.active().connect("artefact-tool").bindings();
		assert.ok(adopted);
		assert.notEqual(adopted.id, binding.id);
		const other = await fixture({ storageRoot: root.path });
		const foreignNotices = await observeTui(other.host.runtime.session, other.ui);
		const publisher = other.host.active().connect("artefact-tool");
		const { binding: attached } = await publisher.attach(
			{ mode: "reference", ref: version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const { incarnation, revision } = await seedInspectionData(root, binding);
		const evidence = appDataEvidence(root, binding.artefactId);
		const operationId = newOperationId();
		const plan = removalCommand(binding, operationId);
		const releaseFailure = new Error("Data fence close failed after committed removal");
		fence.failRelease(releaseFailure);
		const pending = session.prompt(plan);
		try {
			await Promise.race([dismissing.promise, pending.then(() => assert.fail("Pi did not reach terminal drainage"))]);
			const appendFailure = new Error("Leave the successor publication unrecorded");
			other.host.controls.persistentAppendFailure = appendFailure;
			const latest = await publishGalleryDispatch(publisher, attached, "Successor during removal delivery");
			expect({
				ref: latest.version.ref,
				registry: latest.registry,
				notices,
				originDiagnostics: host.diagnostics,
				publisherDiagnostics: other.host.diagnostics,
			}).toStrictEqual({
				ref: { ...version.ref, version: 2 },
				registry: { status: "pending", recordId: latest.registry.recordId, reason: "append-failed" },
				notices: [],
				originDiagnostics: [releaseFailure],
				publisherDiagnostics: [new PiRegistryAttemptError("append", appendFailure)],
			});
			await seedInspectionData(root, binding);
			const recreated = evidence.read();
			selector.resolve("dialog dismissed");
			await pending;
			await session.prompt(plan);
			await session.prompt(removalCommand(binding, newOperationId()));
			await session.prompt(removalCommand(binding));
			await inherited.host.runtime.session.prompt(plan);
			await inherited.host.runtime.session.prompt(removalCommand(adopted, operationId));
			await other.host.runtime.session.prompt(plan);
			await client.checkout(
				{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: latest.version.ref },
				{ operationId: newOperationId() },
			);
			await session.prompt(plan);
			const receipt = { operationId, incarnation, revision, documentCount: 1 };
			const denied = { message: new AppDataAuthorityError().message, type: "error" };
			expect({
				notices,
				reviewIds,
				inheritedNotices,
				foreignNotices,
				state: evidence.read(),
				messages: value.messages,
				errors: host.errors,
			}).toStrictEqual({
				notices: [
					removalReceiptNotice("Application data removed.", receipt),
					removalReceiptNotice("Application data removal already committed for this operation.", receipt),
					denied,
					denied,
					denied,
				],
				reviewIds: [operationId],
				inheritedNotices: [denied, denied],
				foreignNotices: [denied],
				state: recreated,
				messages: [],
				errors: [],
			});
		} finally {
			selector.resolve("dialog dismissed");
			await pending;
			inherited.unsubscribe();
			other.unsubscribe();
			value.unsubscribe();
		}
	});

	it.each(standaloneRemovalReviewOutcomes)("standalone removal: $name", async (outcome) => {
		const { decide, dismissSelector, expected, pause } = outcome;
		const launch = Promise.withResolvers<unknown>();
		const selector = Promise.withResolvers<string | undefined>();
		const dialog = Promise.withResolvers<{ readonly choices: readonly string[]; readonly signal: AbortSignal }>();
		let dialogs = 0;
		const cancel = () => {
			selector.resolve("Cancel removal");
		};
		const calls: Parameters<DesktopHandoffDependencies["spawn"]>[] = [];
		const diagnostics: string[] = [];
		const origin: { ui?: ExtensionUIContext; root?: string } = {};
		const { locks, failRelease, entered, resume } = controlStandaloneRemovalFence(pause);
		const host = await nativeHost({
			mode: "json",
			extensionTools: true,
			register: (pi, _lifecycle, paths) => {
				pi.on("session_start", (_event, ctx) => {
					origin.ui = ctx.ui;
				});
				origin.root = join(paths.agentDir, "artefacts");
				return createStandaloneArtefacts(
					{
						platform: "linux",
						nodeExecutable: "/host/bin/node",
						bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
						childProcessDebugEnabled: () => false,
						environment: () => ({ PATH: "/host/bin" }),
						realpath: (path) => Promise.resolve(path),
						isDirectory: (path) => Promise.resolve(path === "/host/bin"),
						isExecutableFile: (path) => Promise.resolve(path === "/host/bin/gio"),
						spawn: (command, argv, options) => {
							calls.push([command, argv, options]);
							const stdin = new PassThrough();
							stdin.setEncoding("utf8").on("data", (chunk: string) => {
								launch.resolve(JSON.parse(chunk));
							});
							const child = Object.assign(new ChildProcess(), { stdin });
							queueMicrotask(() => {
								child.emit("exit", 0);
							});
							return child;
						},
					},
					() => paths.agentDir,
					{
						storeOptions: { locks },
						writeDiagnostic: (message: string) => {
							diagnostics.push(message);
						},
					},
				)(pi);
			},
		});
		const { session } = host.runtime;
		host.controls.appendFailure = new Error("Leave the ordinary create operation pending for reconciliation");
		const ordinary = await invokeTool(
			session,
			(stream) => {
				const previous = session.agent.streamFunction;
				session.agent.streamFunction = stream;
				return () => {
					session.agent.streamFunction = previous;
				};
			},
			"standalone/create",
		);
		expect({
			ordinary: ordinary.map(({ isError, structuredContent }) => {
				const output = dataFields(structuredContent);
				const registry = dataFields(dataFields(output.get("value")).get("registry"));
				return { isError, ok: output.get("ok"), status: registry.get("status"), reason: registry.get("reason") };
			}),
			diagnostics,
			errors: host.errors,
		}).toStrictEqual({
			ordinary: [{ isError: false, ok: true, status: "pending", reason: "append-failed" }],
			diagnostics: [],
			errors: [],
		});
		const notifications = await observeTui(
			session,
			() => {
				assert.ok(origin.ui);
				return origin.ui;
			},
			(_title, choices, options) => {
				dialogs += 1;
				assert.ok(options?.signal);
				dialog.resolve({ choices, signal: options.signal });
				const { signal } = options;
				const dismissal = addAbortListener(signal, () => {
					dismissSelector(selector, signal);
				});
				return selector.promise.finally(() => {
					dismissal[Symbol.dispose]();
				});
			},
		);
		const { binding } = await publishForInspection(host);
		assert.ok(origin.root !== undefined);
		const root = await StoreRoot.open(origin.root);
		try {
			const { incarnation, revision } = await seedInspectionData(root, binding);
			const operationId = newOperationId();
			const receipt = { operationId, incarnation, revision, documentCount: 1 };
			const plan = removalCommand(binding, operationId);
			const evidence = appDataEvidence(root, binding.artefactId);
			const state = evidence.read();
			const entries = structuredClone(session.sessionManager.getEntries());
			const pending = session.prompt(plan);
			try {
				const request = await Promise.race([launch.promise, pending]);
				assert.ok(Array.isArray(request));
				const target: unknown = request[2];
				assert.ok(typeof target === "string");
				const response = await fetchLoopback(target);
				const form = await response.text();
				expect({
					status: response.status,
					artefact: form.includes("Local tracker"),
					identity: form.includes(binding.artefactId),
					data: form.includes("private-value"),
				}).toStrictEqual({ status: 200, artefact: true, identity: false, data: false });
				await decide({
					cancel,
					approve: () => approveStandaloneRemoval(target, form),
					failRelease: () => {
						failRelease(new Error(`Private close failure: private-value at ${target}`));
					},
					cancelAtFence: async () => {
						const signal = await Promise.race([
							entered,
							pending.then(() => assert.fail("Removal did not reach the fence")),
						]);
						await expect(fetchLoopback(target)).rejects.toBeInstanceOf(TypeError);
						const control = await dialog.promise;
						expect({
							choices: control.choices,
							dismissed: control.signal.aborted,
							cancelled: signal.aborted,
						}).toStrictEqual({
							choices: ["Cancel removal"],
							dismissed: false,
							cancelled: false,
						});
						expect(evidence.read() === state).toBe(pause === "before commit");
						const cancelled = Promise.withResolvers<void>();
						const listener = addAbortListener(signal, () => {
							cancelled.resolve();
						});
						try {
							cancel();
							await cancelled.promise;
						} finally {
							listener[Symbol.dispose]();
						}
						resume();
					},
					replay: async () => {
						await pending;
						await session.prompt(plan);
					},
				});
				await pending;
				await expect(fetchLoopback(target)).rejects.toBeInstanceOf(TypeError);
				const active = (await new AppDataStore(root).inspect(binding.artefactId, () => {})) !== undefined;
				expect({
					stateUnchanged: evidence.read() === state,
					active,
					entries: session.sessionManager.getEntries(),
					errors: host.errors,
					diagnostics,
					notifications,
					calls,
					dialogs,
					request,
				}).toStrictEqual({
					...expected,
					notifications: expected.notifications.map(({ message }) => removalReceiptNotice(message, receipt)),
					entries,
					dialogs: 1,
					errors: [],
					calls: [
						[
							"/host/bin/node",
							["/package/dist/node/pi/desktop-url-exec.js"],
							{ cwd: "/", detached: true, shell: false, stdio: ["pipe", "ignore", "ignore"], env: {} },
						],
					],
					request: ["/host/bin/gio", "open", target, ["PATH=/host/bin"]],
				});
			} finally {
				cancel();
				resume();
				await pending;
			}
		} finally {
			await root.close();
		}
	});
});
