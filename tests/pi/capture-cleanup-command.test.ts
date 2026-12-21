import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";

import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKittyProtocolActive, setKittyProtocolActive } from "@earendil-works/pi-tui";
import type { KeybindingsConfig } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { CaptureCleanupPlan } from "../../src/domain/capture-cleanup.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { UNPUBLISHED_INHERITANCE_CONSUMER } from "../../src/pi/binding-inheritance.ts";
import { captureCleanupCommand } from "../../src/pi/capture-cleanup-command.ts";
import type { AdmittedCaptureCleanup } from "../../src/pi/capture-cleanup.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import { CaptureCleanupBirthTimeUnavailableError } from "../../src/storage/capture-cleanup-birth-time.ts";
import { nodeCaptureCleanupTreeIo } from "../../src/storage/capture-cleanup-tree.ts";
import { CaptureCleanup, CaptureCleanupConflictError } from "../../src/storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../../src/storage/capture-cleanup.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider, LockScope } from "../../src/storage/kernel-lock.ts";
import { isCopyAttachment } from "../../src/storage/publication-namespace.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { nativeCatalogueViewport } from "../harness/pi-native-catalogue-viewport.ts";
import { nativeSelector } from "../harness/pi-native-selector.ts";
import { createEvidence } from "../storage/binding-create-fixtures.ts";
import { draftCopyGate, draftCopySource } from "../storage/draft-copy-fixtures.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";
import { captureTerminal } from "./interactive-terminal-fixture.ts";

const altKeyLabel = process.platform === "darwin" ? "option" : "alt";
const fixtures: Awaited<ReturnType<typeof authoringRuntimeFixture>>[] = [];
type PiDialogFactory = Parameters<ExtensionUIContext["custom"]>[0];
type PiDialogHost = readonly [
	Parameters<PiDialogFactory>[0],
	Parameters<PiDialogFactory>[1],
	Parameters<PiDialogFactory>[2],
];
const selectFirst: ExtensionUIContext["select"] = (_title, options) => Promise.resolve(options[0]);
const dialogHost: { value?: PiDialogHost; close?: () => Promise<void> } = {};

async function fixture(store?: { readonly name?: string; readonly locks?: KernelLockProvider }) {
	const state: { root?: StoreRoot; ui?: ExtensionUIContext } = {};
	const host = await authoringRuntimeFixture({
		mode: "json",
		register: (pi, lifecycle, paths) => {
			pi.on("session_start", (_event, ctx) => {
				state.ui = ctx.ui;
			});
			return registerNativePiAuthoring(pi, {
				...lifecycle,
				workspaceId: "cleanup-fixture",
				getAgentDir: () => paths.agentDir,
				storageRoot: join(paths.directory, store?.name ?? "store"),
				openStore: async (path) =>
					(state.root = await StoreRoot.open(path, store?.locks ? { locks: store.locks } : {})),
			});
		},
	});
	fixtures.push(host);
	const { root, ui } = state;
	assert.ok(root && ui);
	const { session } = host.runtime;
	const notices: { readonly message: string; readonly type: string | undefined }[] = [];
	const seed = async (scope?: "foreign session" | "tool consumer") => {
		const { input } = await draftCopySource(root);
		const scoped = {
			...input,
			origin: {
				...input.origin,
				sessionId: scope === "foreign session" ? "foreign-session" : session.sessionManager.getSessionId(),
				consumerId: scope === "tool consumer" ? "artefact-tool" : UNPUBLISHED_INHERITANCE_CONSUMER,
			},
		};
		const copies = new CopyAttachments(root, draftCopyGate());
		const copied = await root.run((lock) => copies.attachDraft(scoped, lock));
		const operation = {
			storageId: root.identity.storageId,
			sessionId: scoped.origin.sessionId,
			consumerId: scoped.origin.consumerId,
			operationId: scoped.operationId,
		};
		const copy = await root.run((lock) => root.publications(lock).read(operation));
		assert.ok(copy && isCopyAttachment(copy));
		const paths = root.operationPaths(operation);
		return { copied, copy, paths };
	};
	const tui = (confirm: ExtensionUIContext["confirm"]): ExtensionUIContext => ({
		...ui,
		select: selectFirst,
		confirm,
		custom: async (factory) => {
			const outcome = Promise.withResolvers<Parameters<Parameters<typeof factory>[3]>[0]>();
			assert.ok(dialogHost.value);
			const [native] = dialogHost.value;
			const component = await factory(...dialogHost.value, outcome.resolve);
			const overlay = native.showOverlay(component, { width: "100%", anchor: "top-left" });
			try {
				const [title, ...lines] = component.render(native.terminal.columns).map((line) => line.trimEnd());
				assert.ok(title !== undefined && typeof component.handleInput === "function");
				const keep = lines.indexOf("> Keep files");
				assert.ok(keep !== -1);
				native.renderNow();
				if (await confirm(title, lines.slice(0, keep).join("\n"))) {
					component.handleInput("\u001B[B");
					native.renderNow();
					component.handleInput("\r");
					native.renderNow();
					component.handleInput("\r");
					component.handleInput("d");
				} else {
					component.handleInput("\r");
				}
				return await outcome.promise;
			} finally {
				overlay.hide();
				component.dispose?.();
			}
		},
		notify: (message, type) => {
			notices.push({ message, type });
		},
	});
	const confirmFirstCopy = async () => {
		const menus: string[][] = [];
		const confirmations: string[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...tui((_title, message) => {
					confirmations.push(message);
					return Promise.resolve(true);
				}),
				select: (_title, options) => {
					menus.push([...options]);
					return Promise.resolve(options[0]);
				},
			},
		});
		return { menus, confirmations };
	};
	return { root, host, session, notices, seed, tui, confirmFirstCopy };
}

function draftReview(bytes: number, path: string) {
	return [
		`Item 1 · Temporary copy of Title · ${bytes} bytes`,
		`Store: ${path}`,
		"Pi will remove only this temporary copy.",
		"The working draft and published versions will be kept.",
	].join("\n");
}

function removedCopy(bytes: number) {
	return {
		message: `Item 1 · Removed the temporary copy of Title (${bytes} bytes). The working draft is unchanged.`,
		type: "info",
	};
}

function pendingCopy(bytes: number) {
	return `Removal pending · Item 1 · Temporary copy of Title · ${bytes} bytes\nRun /artefacts cleanup in this session and choose Resume removal.`;
}

function noEffect() {}

async function sortedEntries(path: string) {
	const entries = await readdir(path);
	return entries.toSorted();
}

async function captureState(capture: string) {
	return {
		entries: await sortedEntries(capture),
		seal: await readFile(join(capture, "sealed.json")),
	};
}

async function cleanupReceipt(root: StoreRoot, expectedTarget: OperationKey) {
	const stored = await root.run((scope) => root.publications(scope).cleanupForTarget(expectedTarget));
	assert.ok(stored);
	const { operation, target, root: store, bytes, captureDigest, digest, deletion } = stored;
	return { operation, target, root: store, bytes, captureDigest, digest, deletion };
}

function operationKeys(root: StoreRoot) {
	using database = new DatabaseSync(join(root.paths.database, "artefacts.sqlite"), { readOnly: true });
	return database
		.prepare("SELECT operation_key FROM operation ORDER BY operation_key")
		.all()
		.map((row) => {
			const key = row["operation_key"];
			assert.ok(typeof key === "string");
			return key;
		});
}

function observeCleanupCommit(
	root: StoreRoot,
	phase: "installCaptureCleanup" | "completeCaptureCleanup",
	beforeCommit: () => void,
) {
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const queries = publications(scope);
		const commit = queries[phase].bind(queries);
		queries[phase] = (pending, requireAuthority) =>
			commit(pending, () => {
				beforeCommit();
				requireAuthority?.();
			});
		return queries;
	});
	const restore = () => {
		spy.mockRestore();
	};
	onTestFinished(restore);
	return restore;
}

function pendingCleanupBarrier() {
	const native = new KernelLocks();
	const pending = new WeakMap<LockScope, OperationKey>();
	const observed: ReturnType<typeof createEvidence>[] = [];
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (!path.endsWith("/operations.lock")) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						const operation = pending.get(scope);
						if (operation) {
							revoke(operation);
						}
						return result;
					}, signal),
				close: () => lock.close(),
			};
		},
	};
	let revoke: (operation: OperationKey) => void = noEffect;
	return {
		locks,
		observed,
		watch: (root: StoreRoot, replaceUi: () => void) => {
			const publications = root.publications.bind(root);
			const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
				const queries = publications(scope);
				const install = queries.installCaptureCleanup.bind(queries);
				const lookup = queries.cleanupForTarget.bind(queries);
				queries.installCaptureCleanup = async (...args) => {
					const record = await install(...args);
					pending.set(scope, record.operation);
					return record;
				};
				queries.cleanupForTarget = async (...args) => {
					const record = await lookup(...args);
					if (record?.deletion === "pending") {
						pending.set(scope, record.operation);
					}
					return record;
				};
				return queries;
			});
			onTestFinished(() => {
				spy.mockRestore();
			});
			revoke = (operation) => {
				spy.mockRestore();
				observed.push(createEvidence(root, operation));
				replaceUi();
			};
		},
	};
}

async function interruptDeletion(root: StoreRoot, target: OperationKey) {
	const failure = new Error("Synthetic interruption before unlinking capture payload");
	const cleanup = new CaptureCleanup(root, {
		treeIo: { ...nodeCaptureCleanupTreeIo, unlink: () => Promise.reject(failure) },
	});
	const plan = await cleanup.plan({ operation: { ...target, operationId: newOperationId() }, target });
	await expect(cleanup.apply(plan, () => plan.digest)).resolves.toStrictEqual({
		receipt: { ...plan, deletion: "pending" },
		failure,
	});
	return plan;
}

async function missingBirthTimeFixture() {
	const { root, session, seed, notices, tui } = await fixture();
	const { copy, paths } = await seed();
	const target = copy.operation;
	const cleanup = new CaptureCleanup(root, {
		treeIo: { ...nodeCaptureCleanupTreeIo, birthTime: () => Promise.resolve(0n) },
	});
	await session.bindExtensions({
		mode: "tui",
		uiContext: tui(() => assert.fail("No confirmation expected")),
	});
	const invoke = async (plan: CaptureCleanupPlan) => {
		const run = vi.fn<() => Promise<CaptureCleanupOutcome | undefined>>(() =>
			cleanup.apply(plan, () => assert.fail("No confirmation expected")),
		);
		await captureCleanupCommand("draft", session.extensionRunner.createCommandContext(), () => ({
			signal: new AbortController().signal,
			requireOrigin: noEffect,
			status: async () => {
				const receipt = await root.run((scope) => root.publications(scope).cleanupForTarget(target));
				return receipt?.deletion;
			},
			candidates: () =>
				new CaptureCleanup(root).candidates({ sessionId: target.sessionId, consumerId: target.consumerId }, 5),
			run,
		}));
		const [invocation] = run.mock.results;
		assert.ok(invocation?.type === "return");
		return Promise.allSettled([invocation.value]);
	};
	return { root, target, invoke, notices, paths };
}

function pauseCleanupTarget(acquisition: number, failRelease: boolean, failRecovery?: () => never) {
	const native = new KernelLocks();
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let selectedLock = "";
	let attempts = 0;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			if (path !== selectedLock) {
				return native.acquire(path, options);
			}
			attempts += 1;
			if (attempts === acquisition + 1 && failRecovery) {
				failRecovery();
			}
			// Stop before taking the target lock so a cooperating cleaner can commit independently.
			if (attempts !== acquisition) {
				return native.acquire(path, options);
			}
			entered.resolve();
			await resume.promise;
			const lock = await native.acquire(path, options);
			if (!failRelease) {
				return lock;
			}
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					throw new Error("Synthetic lock release failure");
				},
			};
		},
	};
	return {
		locks,
		entered: entered.promise,
		resume: resume.resolve,
		select: (path: string) => {
			selectedLock = path;
		},
		attempts: () => attempts,
	};
}

type CleanupFixture = ReadonlyDeep<Awaited<ReturnType<typeof fixture>>>;
const revocations: readonly {
	readonly title: string;
	readonly revoke: (fixture: CleanupFixture, replaceUi: () => void) => Promise<void>;
}[] = [
	{
		title: "replaces the UI",
		revoke: (_fixture, replaceUi) => {
			replaceUi();
			return Promise.resolve();
		},
	},
	{
		title: "moves the branch leaf",
		revoke: ({ session }) => {
			session.sessionManager.appendCustomEntry("fixture change of origin", {});
			return Promise.resolve();
		},
	},
	{
		title: "closes the runtime",
		revoke: ({ host }) => host.active().close(),
	},
];

function reviewFrame(frame: Promise<string>, invocation: Promise<unknown>): Promise<string> {
	const finished = async () => {
		await invocation;
		return assert.fail("Command ended before the review rendered");
	};
	return Promise.race([frame, finished()]);
}

interface CleanupSelectInput {
	readonly choice: "keep" | "delete";
	readonly input: string;
	readonly explicitPress?: true;
	readonly deleteKey?: string;
}

async function followDeleteSequence(
	screen: ReadonlyDeep<ReturnType<typeof captureTerminal>>,
	tui: ReadonlyDeep<PiDialogHost[0]>,
	responses: readonly unknown[],
	invocation: Promise<unknown>,
	test: Readonly<CleanupSelectInput>,
) {
	if (test.choice === "keep" || test.explicitPress === true) {
		return;
	}
	expect(responses).toStrictEqual([]);
	const confirmation = screen.frame(() => true);
	tui.renderNow(true);
	const painted = await reviewFrame(confirmation, invocation);
	const deleteKey = test.deleteKey ?? "d";
	expect(painted).toContain("> Confirm deletion");
	expect(painted).toContain(` then ${deleteKey} delete · Esc keep`);
	screen.input(deleteKey);
	screen.input(test.input);
	if (test.deleteKey !== undefined) {
		screen.input("d");
	}
	expect(responses).toStrictEqual([]);
	screen.input(deleteKey);
}

async function useSearchReviewControls(
	screen: ReadonlyDeep<ReturnType<typeof captureTerminal>>,
	tui: ReadonlyDeep<PiDialogHost[0]> | "kept",
	keep: string | undefined,
	search: string | undefined,
	responses: readonly unknown[],
) {
	if (tui === "kept" || keep === undefined) {
		return { help: undefined, searchIntercepted: false };
	}
	const repaint = () => {
		const next = screen.frame(() => true);
		tui.renderNow(true);
		return next;
	};
	const review = await repaint();
	let searchIntercepted = false;
	if (search !== undefined) {
		screen.input(search);
		const opened = await repaint();
		searchIntercepted = opened.includes("↑ Shift+Enter · ↓ Enter") && responses.length === 0;
		screen.input(search);
		tui.renderNow(true);
	}
	screen.input(keep);
	return {
		help: review
			.split("\n")
			.find((line) => line.trimEnd().endsWith(" keep"))
			?.trim(),
		searchIntercepted,
	};
}

async function reviewCaptureWithAutoHeightImage(
	tuiMode: "regular" | "fullscreen",
	screen: ReadonlyDeep<ReturnType<typeof captureTerminal>>,
	review: (state: {
		readonly released: ReadonlyDeep<ExtensionUIContext>;
		readonly graphic: string;
		readonly repaint: () => Promise<string>;
		readonly responses: readonly unknown[];
		readonly invocation: Promise<unknown>;
	}) => Promise<void>,
) {
	const { root, host, session, seed } = await fixture();
	const { paths } = await seed();
	const snapshot = async () => ({
		capture: await captureState(paths.capture),
		entries: operationKeys(root),
	});
	const before = await snapshot();
	const mode = new InteractiveMode(host.runtime, { terminal: screen.terminal, tuiMode, initialThemeSetting: "dark" });
	try {
		await mode.init();
		const released = session.extensionRunner.createCommandContext().ui;
		const renderer = Promise.withResolvers<PiDialogHost[0]>();
		const responses: unknown[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...released,
				select: selectFirst,
				custom: (factory, options) =>
					released.custom((tui, theme, keys, done) => {
						renderer.resolve(tui);
						return factory(tui, theme, keys, (value) => {
							responses.push(value);
							done(value);
						});
					}, options),
			},
		});
		const first = screen.frame((text) => text.includes("> Keep files"));
		const invocation = session.prompt("/artefacts cleanup");
		try {
			await reviewFrame(first, invocation);
			const tui = await renderer.promise;
			// Pi's iTerm2 Image emits cursor-up for reserved rows but does not specify the painted height.
			const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
			const graphic = `\u001B[1A\u001B]1337;File=inline=1;size=69;width=4;height=auto:${png}\u0007`;
			const repaint = () => {
				const frame = screen.frame((text) => text.includes(graphic), { raw: true });
				tui.renderNow(true);
				return reviewFrame(frame, invocation);
			};
			await review({ released, graphic, repaint, responses, invocation });
		} finally {
			screen.input("\u001B");
			await invocation;
		}
		return { before, after: await snapshot() };
	} finally {
		mode.stop();
	}
}

describe("native capture cleanup command", () => {
	beforeAll(async () => {
		const { host, session } = await fixture();
		const mode = new InteractiveMode(host.runtime, {
			terminal: captureTerminal(1000, 12).terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		dialogHost.close = async () => {
			mode.stop();
			await host.close();
		};
		fixtures.pop();
		await mode.init();
		await session.extensionRunner.createCommandContext().ui.custom<void>((tui, theme, keys, done) => {
			dialogHost.value = [tui, theme, keys];
			done();
			return { render: () => [], invalidate: noEffect };
		});
	});

	afterEach(async () => {
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	afterAll(async () => {
		await dialogHost.close?.();
	});

	it("offers only retired copies from this session and keeps the working draft", async () => {
		const { root, session, seed, notices, confirmFirstCopy } = await fixture();
		const { copy, paths, copied } = await seed();
		await seed("foreign session");
		assert.ok(copy.capture);
		const original = await readFile(join(copied.binding.draft.directory, copied.binding.draft.entryFile));
		const { menus, confirmations } = await confirmFirstCopy();
		await session.prompt("/artefacts cleanup");
		await session.prompt("/artefacts cleanup");
		expect(menus).toStrictEqual([[`1. Review · Title · ${copy.capture.totalBytes} bytes`]]);
		expect(confirmations).toStrictEqual([draftReview(copy.capture.totalBytes, root.path)]);
		expect(notices).toStrictEqual([
			{
				message: `Item 1 · Removed the temporary copy of Title (${copy.capture.totalBytes} bytes). The working draft is unchanged.`,
				type: "info",
			},
			{ message: "No temporary draft copies to remove in this session.", type: "info" },
		]);
		await expect(sortedEntries(paths.capture)).resolves.toStrictEqual(["sealed.json"]);
		await expect(readFile(join(copied.binding.draft.directory, copied.binding.draft.entryFile))).resolves.toStrictEqual(
			original,
		);
	});

	it("removes only publication staging files after another tool call uses a declined cleanup ID", async () => {
		const { root, session, seed, host, notices, confirmFirstCopy } = await fixture();
		const { paths } = await seed();
		const inherited = await captureState(paths.capture);
		session.sessionManager.appendCustomEntry("Publication anchor", {});
		const client = host.active().connect("artefact-tool");
		const { binding } = await client.create(
			{ format: "html", title: "Chart", description: "", feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const operationId = newOperationId();
		const request = {
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			versionDescription: "First",
			source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "Chart" } }] },
		};
		const published = await client.publish(request, { operationId });
		const { capture } = root.operationPaths({
			storageId: root.identity.storageId,
			sessionId: session.sessionManager.getSessionId(),
			consumerId: "artefact-tool",
			operationId,
		});
		const { menus, confirmations } = await confirmFirstCopy();
		const cleanup = host.active().admitCaptureCleanup(session.extensionRunner.createCommandContext(), {
			consumerId: "artefact-tool",
			newOperationId,
		});
		const declined: OperationKey[] = [];
		await cleanup.run(operationId, (plan) => {
			declined.push(plan.operation);
			return Promise.resolve(false);
		});
		const [unused] = declined;
		assert.ok(unused);
		await client.create(
			{ format: "html", title: "Another chart", description: "", feedback: "pi" },
			{ operationId: unused.operationId },
		);
		await session.prompt("/artefacts cleanup publications");
		await session.prompt("/artefacts cleanup publications");

		expect({
			menus,
			notices,
			staging: await sortedEntries(capture),
			inherited: await captureState(paths.capture),
			replay: await client.publish(request, { operationId }),
		}).toStrictEqual({
			menus: [[`1. Review · Chart · published v1 · 5 bytes`]],
			notices: [
				{ message: `Item 1 · Removed staging files for Chart · published v1 (5 bytes).`, type: "info" },
				{ message: "No publication staging files to remove in this session.", type: "info" },
			],
			staging: ["sealed.json"],
			inherited,
			replay: published,
		});
		expect(confirmations).toStrictEqual([
			[
				"Item 1 · Staging files for Chart · published v1 · 5 bytes",
				`Store: ${root.path}`,
				"Pi will remove only the staging files.",
				"Published versions, shared libraries and working drafts will be kept.",
			].join("\n"),
		]);
	});

	it("identifies a failed publication attempt and offers to resume removal from the same list", async () => {
		const { session, notices, confirmFirstCopy } = await fixture();
		const { menus, confirmations } = await confirmFirstCopy();
		const plan = {
			operation: { ...allocation.operation, operationId: newOperationId() },
			target: allocation.operation,
			root: "/store",
			bytes: 7,
			captureDigest: "a".repeat(64),
			digest: "b".repeat(64),
		};
		const item = {
			...allocation.ref,
			captureNumber: 1,
			publicationOperationId: plan.target.operationId,
			status: "failed" as const,
			title: "Graph",
			bytes: plan.bytes,
		};
		const approvals: (string | false)[] = [];
		const candidates = vi
			.fn<AdmittedCaptureCleanup["candidates"]>()
			.mockResolvedValueOnce({ items: [{ ...item, pending: false }] })
			.mockResolvedValueOnce({ items: [{ ...item, pending: true }] });
		const run = vi
			.fn<AdmittedCaptureCleanup["run"]>()
			.mockImplementationOnce(async (_id, confirm) => {
				approvals.push(await confirm(plan));
				return { receipt: { ...plan, deletion: "pending" } };
			})
			.mockResolvedValueOnce({ receipt: { ...plan, deletion: "complete" } });
		const admission = (source?: "publication"): AdmittedCaptureCleanup => {
			assert.equal(source, "publication");
			return {
				signal: new AbortController().signal,
				requireOrigin: noEffect,
				status: () => assert.fail("Unexpected status check"),
				candidates,
				run,
			};
		};
		const ctx = session.extensionRunner.createCommandContext();
		await captureCleanupCommand("publication", ctx, admission);
		await captureCleanupCommand("publication", ctx, admission);
		const label = "Graph · failed attempt at v1 · 7 bytes";

		expect({ menus, confirmations, approvals, notices, operations: run.mock.calls.map(([id]) => id) }).toStrictEqual({
			operations: [plan.target.operationId, plan.target.operationId],
			menus: [[`1. Review · ${label}`], [`1. Resume removal · ${label}`]],
			confirmations: [
				[
					`Item 1 · Staging files for ${label}`,
					"Store: /store",
					"Pi will remove only the staging files.",
					"Published versions, shared libraries and working drafts will be kept.",
				].join("\n"),
			],
			approvals: [plan.digest],
			notices: [
				{
					message: `Removal pending · Item 1 · Staging files for ${label}\nRun /artefacts cleanup publications in this session and choose Resume removal.`,
					type: "warning",
				},
				{ message: "Item 1 · Removed staging files for Graph · failed attempt at v1 (7 bytes).", type: "info" },
			],
		});
	});

	const draftCopy = { args: "draft" as const, operation: { copyOperationId: newOperationId() } };

	it.each([
		{ ...draftCopy, pending: true, title: "A".repeat(35), width: 80 },
		{ ...draftCopy, pending: false, title: "界".repeat(35), width: 64 },
		{ ...draftCopy, pending: true, title: "界".repeat(35), width: 40 },
		{
			pending: true,
			title: "界".repeat(35),
			width: 40,
			args: "publication" as const,
			operation: {
				publicationOperationId: newOperationId(),
				status: "failed" as const,
				version: Number.MAX_SAFE_INTEGER,
			},
		},
	])("shows each selection at $width × 24 ($args)", async ({ pending, title, width, args, operation }) => {
		const { session, seed, notices, tui } = await fixture();
		const { copied } = await seed();
		const choices = ["Next page"];
		const select = vi.fn<ExtensionUIContext["select"]>(() => Promise.resolve(choices.shift()));
		await session.bindExtensions({
			mode: "tui",
			uiContext: { ...tui(() => assert.fail("Unexpected confirmation")), select },
		});
		const ctx = session.extensionRunner.createCommandContext();
		await captureCleanupCommand(args, ctx, () => ({
			signal: new AbortController().signal,
			requireOrigin: noEffect,
			status: () => assert.fail("Unexpected status check"),
			candidates: (limit) =>
				Promise.resolve({
					nextCursor: "more",
					items: Array.from({ length: limit }, (_, index) => ({
						captureNumber: index + 1,
						artefactId: copied.binding.artefactId,
						...operation,
						title,
						pending,
						bytes: Number.MAX_SAFE_INTEGER,
					})),
				}),
			run: () => assert.fail("Unexpected deletion"),
		}));
		expect(notices).toStrictEqual([]);
		const middle = select.mock.calls.at(-1);
		assert.ok(middle);
		const [heading, options] = middle;
		const selected: string[] = [];
		const renderer = await nativeSelector(heading, options, (option) => {
			selected.push(option);
		});
		const screen = await nativeCatalogueViewport("", renderer, width);
		try {
			for (const option of options) {
				expect(renderer.render(width).length).toBeLessThanOrEqual(24);
				const text = screen
					.frame()
					.map((line) => line.trim())
					.join(" ");
				expect(text).toContain(`→ ${option}`);
				screen.key("\n");
				screen.key("j");
			}
			expect(selected).toStrictEqual(options);
			expect(selected.slice(-2)).toStrictEqual(["Next page", "Previous page"]);
		} finally {
			screen.dispose();
			renderer.dispose();
		}
	});

	it.each([
		{ command: "/artefacts cleanup", args: "draft" as const },
		{ command: "/artefacts cleanup publications", args: "publication" as const },
	])("reports the command that needs an idle TUI for $command", async ({ command, args }) => {
		const { session, notices, tui } = await fixture();
		const ctx = session.extensionRunner.createCommandContext();
		const admit = () => assert.fail(`Unexpected admission for ${command}`);
		await expect(captureCleanupCommand(args, ctx, admit)).rejects.toThrow(`${command} requires the native TUI.`);
		await captureCleanupCommand(
			args,
			{
				...ctx,
				mode: "tui",
				hasUI: true,
				isIdle: () => false,
				ui: tui(() => assert.fail("Unexpected confirmation")),
			},
			admit,
		);
		expect(notices).toStrictEqual([{ message: `Pi is busy. Retry ${command} when Pi is idle.`, type: "error" }]);
	});

	it("directs invalid cleanup arguments to the picker", async () => {
		const { session, seed, notices, tui } = await fixture();
		await seed();
		const select = vi.fn<ExtensionUIContext["select"]>();
		await session.bindExtensions({
			mode: "tui",
			uiContext: { ...tui(() => assert.fail("Unexpected confirmation")), select },
		});
		await session.prompt("/artefacts cleanup capture");
		expect({ notices, menus: select.mock.calls }).toStrictEqual({
			notices: [
				{
					message:
						"Use /artefacts cleanup for temporary draft copies or /artefacts cleanup publications for staging files.",
					type: "error",
				},
			],
			menus: [],
		});
	});

	it("resumes a confirmed removal from the list after an interruption", async () => {
		const { root, session, seed, notices, tui } = await fixture();
		const { copy, paths } = await seed();
		const plan = await interruptDeletion(root, copy.operation);
		const menus: string[][] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...tui(() => assert.fail("Unexpected confirmation")),
				select: (_title, options) => {
					menus.push([...options]);
					return Promise.resolve(options[0]);
				},
			},
		});
		await session.prompt("/artefacts cleanup");
		expect({ menus, notices, files: await sortedEntries(paths.capture) }).toStrictEqual({
			menus: [[`1. Resume removal · Title · ${plan.bytes} bytes`]],
			notices: [
				{
					type: "info",
					message: `Item 1 · Removed the temporary copy of Title (${plan.bytes} bytes). The working draft is unchanged.`,
				},
			],
			files: ["sealed.json"],
		});
	});

	it("pages through temporary copies and cancels without a deletion", async () => {
		const { session, seed, notices, tui } = await fixture();
		const { copy, copied } = await seed();
		const menus: string[][] = [];
		const choices = ["Next page", "Previous page"];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...tui(() => assert.fail("Unexpected deletion confirmation")),
				select: (_title, options) => {
					menus.push([...options]);
					return Promise.resolve(choices.shift());
				},
			},
		});
		const item = {
			captureNumber: 1,
			copyOperationId: copy.operation.operationId,
			artefactId: copied.binding.artefactId,
			bytes: 34,
			title: "Private\u202Ecopy",
			pending: false,
		};
		const candidates = vi
			.fn<AdmittedCaptureCleanup["candidates"]>()
			.mockResolvedValueOnce({ items: [item], nextCursor: "second" })
			.mockResolvedValueOnce({ items: [{ ...item, captureNumber: 2, pending: true }] })
			.mockResolvedValueOnce({ items: [item], nextCursor: "second" });
		await captureCleanupCommand("draft", session.extensionRunner.createCommandContext(), () => ({
			signal: new AbortController().signal,
			requireOrigin: noEffect,
			status: () => assert.fail("Unexpected status check"),
			candidates,
			run: () => assert.fail("Unexpected deletion"),
		}));
		const label = "Private copy · 34 bytes";
		expect({ menus, notices, requested: candidates.mock.calls }).toStrictEqual({
			menus: [
				[`1. Review · ${label}`, "Next page"],
				[`2. Resume removal · ${label}`, "Previous page"],
				[`1. Review · ${label}`, "Next page"],
			],
			notices: [],
			requested: [
				[5, undefined],
				[5, "second"],
				[5, undefined],
			],
		});
	});

	it("keeps both ends of a long Unicode title in the confirmation and removal notice", async () => {
		const { host, root, session, seed, notices, confirmFirstCopy } = await fixture();
		const { copy } = await seed();
		assert.ok(copy.capture);
		const bytes = copy.capture.totalBytes;
		const { confirmations } = await confirmFirstCopy();
		const ctx = session.extensionRunner.createCommandContext();
		const admission = host.active().admitCaptureCleanup(ctx);
		const start = `Report ${"界".repeat(12)}e\u0301`;
		const end = `e\u0301${"地".repeat(12)} Final!`;
		const title = `Report\u202E${"界".repeat(12)}e\u0301${"x".repeat(65_400)}${end}`;
		await captureCleanupCommand("draft", ctx, () => ({
			...admission,
			candidates: async (...args) => {
				const {
					items: [item],
				} = await admission.candidates(...args);
				assert.ok(item);
				return { items: [{ ...item, title }] };
			},
		}));
		const shown = `${start}…${end}`;
		expect({ confirmations, notices }).toStrictEqual({
			confirmations: [draftReview(bytes, root.path).replace("Title", shown)],
			notices: [
				{
					message: `Item 1 · Removed the temporary copy of ${shown} (${bytes} bytes). The working draft is unchanged.`,
					type: "info",
				},
			],
		});
	});

	it("distinguishes copies with the same title and rounded size across pages and on resume", async () => {
		const { session, notices, tui } = await fixture();
		const menus: string[][] = [];
		const confirmations: string[] = [];

		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...tui((_title, message) => {
					confirmations.push(message);
					return Promise.resolve(true);
				}),
				select: (_title, options) => {
					menus.push([...options]);
					return Promise.resolve(options[1]);
				},
			},
		});
		const plan = {
			operation: { ...allocation.operation, operationId: newOperationId() },
			target: allocation.operation,
			root: "/store",
			bytes: 1025,
			captureDigest: "a".repeat(64),
			digest: "b".repeat(64),
		};
		const selected = {
			captureNumber: 3,
			copyOperationId: plan.target.operationId,
			artefactId: allocation.ref.artefactId,
			title: "Chart",
			bytes: plan.bytes,
			pending: false,
		};
		const other = { ...selected, captureNumber: 2, copyOperationId: newOperationId(), bytes: 1024 };
		const first = {
			items: [{ ...selected, captureNumber: 1, copyOperationId: newOperationId() }],
			nextCursor: "second",
		};
		const candidates = vi
			.fn<AdmittedCaptureCleanup["candidates"]>()
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce({ items: [other, selected] })
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce({ items: [other, { ...selected, pending: true }] });
		const run = vi
			.fn<AdmittedCaptureCleanup["run"]>()
			.mockImplementationOnce(async (_id, confirm) => {
				assert.equal(await confirm(plan), plan.digest);
				return { receipt: { ...plan, deletion: "pending" } };
			})
			.mockResolvedValueOnce({ receipt: { ...plan, deletion: "complete" } });
		const admit = (): AdmittedCaptureCleanup => ({
			signal: new AbortController().signal,
			requireOrigin: noEffect,
			candidates,
			run,
			status: () => assert.fail("Unexpected status check"),
		});
		const ctx = session.extensionRunner.createCommandContext();
		await captureCleanupCommand("draft", ctx, admit);
		await captureCleanupCommand("draft", ctx, admit);
		const firstPage = ["1. Review · Chart · 1,025 bytes", "Next page"];
		const label = "Item 3 · Temporary copy of Chart · 1,025 bytes";
		expect({ menus, confirmations, notices, operations: run.mock.calls.map(([id]) => id) }).toStrictEqual({
			menus: [
				firstPage,
				["2. Review · Chart · 1,024 bytes", "3. Review · Chart · 1,025 bytes", "Previous page"],
				firstPage,
				["2. Review · Chart · 1,024 bytes", "3. Resume removal · Chart · 1,025 bytes", "Previous page"],
			],
			confirmations: [
				[
					label,
					"Store: /store",
					"Pi will remove only this temporary copy.",
					"The working draft and published versions will be kept.",
				].join("\n"),
			],
			notices: [
				{
					message: `Removal pending · ${label}\nRun /artefacts cleanup in this session and choose Resume removal.`,
					type: "warning",
				},
				{
					message: "Item 3 · Removed the temporary copy of Chart (1,025 bytes). The working draft is unchanged.",
					type: "info",
				},
			],
			operations: [plan.target.operationId, plan.target.operationId],
		});
	});

	it("confirms without locks and stores the receipt for the originating COPY", async () => {
		const { root, session, seed, notices, tui } = await fixture();
		const { paths, copy, copied } = await seed();
		const before = await captureState(paths.capture);
		const journal = createEvidence(root, copy.operation);
		assert.ok(journal);
		const draftPath = join(copied.binding.draft.directory, copied.binding.draft.entryFile);
		const draft = await readFile(draftPath);
		const branch = session.sessionManager.getBranch();
		const confirmations: { readonly title: string; readonly message: string }[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(async (title, message) => {
				confirmations.push({ title, message });
				expect({
					copyLock: await root.locks.probe(paths.lock),
					operationsLock: await root.locks.probe(join(root.paths.locks, "operations.lock")),
					capture: await captureState(paths.capture),
				}).toStrictEqual({ copyLock: "free", operationsLock: "free", capture: before });
				return true;
			}),
		});
		await session.prompt("/artefacts cleanup");
		const stored = await cleanupReceipt(root, copy.operation);
		const { operation, target, deletion } = stored;
		expect(notices).toStrictEqual([removedCopy(stored.bytes)]);
		expect(operation.operationId).toMatch(
			/^operation_[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
		);

		expect({
			cleanupScope: { ...operation, operationId: copy.operation.operationId },
			target,
			deletion,
			confirmations,
			capture: await captureState(paths.capture),
			journal: createEvidence(root, copy.operation),
			draft: await readFile(draftPath),
			branch: session.sessionManager.getBranch(),
		}).toStrictEqual({
			cleanupScope: copy.operation,
			target: copy.operation,
			deletion: "complete",
			confirmations: [
				{
					title: "Remove this temporary copy?",
					message: draftReview(stored.bytes, root.path),
				},
			],
			capture: { ...before, entries: ["sealed.json"] },
			journal,
			draft,
			branch,
		});
	});

	it("reviews wrapped evidence in released Pi before a deliberate Delete, with Keep as the default", async () => {
		const { root, host, session, seed } = await fixture({ name: "store  with spaces" });
		const { copy, paths } = await seed();
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		const screen = captureTerminal(38, 6);
		const mode = new InteractiveMode(host.runtime, {
			terminal: screen.terminal,
			tuiMode: "fullscreen",
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			const released = session.extensionRunner.createCommandContext().ui;
			const sendEarlyKeys = () => {
				screen.input("\r");
				screen.input("\u001B[B");
				screen.input("\r");
			};
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...released,
					select: selectFirst,
					confirm: (...args) => {
						const result = released.confirm(...args);
						sendEarlyKeys();
						return result;
					},
					custom: (factory, options) =>
						released.custom(factory, {
							...options,
							onHandle: (handle) => {
								expect(options?.blocked).toStrictEqual({
									kind: "permission",
									message: "Remove this temporary copy?",
								});
								options?.onHandle?.(handle);
								sendEarlyKeys();
							},
						}),
				},
			});
			const start = () => {
				const first = screen.frame((frame) => frame.includes("More evidence (1/"));
				const invocation = session.prompt("/artefacts cleanup");
				return { invocation, first };
			};
			const keep = start();
			try {
				await expect(reviewFrame(keep.first, keep.invocation)).resolves.toContain("> Keep files");
			} finally {
				screen.input("\r");
				await keep.invocation;
			}
			expect({
				capture: await captureState(paths.capture),
				entries: operationKeys(root),
			}).toStrictEqual({
				capture: before,
				entries,
			});

			const remove = start();
			try {
				const first = await reviewFrame(remove.first, remove.invocation);
				const pageCount = Number(/More evidence \(1\/(?<count>\d+)\)/u.exec(first)?.groups?.["count"]);
				expect(pageCount).toBeGreaterThan(1);
				const frames = [first];
				const advancePage = (label: string) => {
					const frame = screen.frame((text) => text.includes(label));
					screen.input("\u001B[B");
					return reviewFrame(frame, remove.invocation);
				};
				for (let page = 2; page < pageCount; page += 1) {
					// Advance only when the current page has actually reached the terminal.
					// eslint-disable-next-line no-await-in-loop
					frames.push(await advancePage(`More evidence (${page}/${pageCount})`));
				}
				frames.push(await advancePage("  Remove files"));
				const displayed = frames
					.flatMap((frame) => frame.split("\n"))
					.map((line) => line.trim())
					.filter((line) => !/^(?:[> ]*Keep files|More evidence|Remove files|Remove this temporary copy|↑)/u.test(line))
					.join("")
					.replaceAll(/\s/gu, "");
				expect(displayed).toContain(String.raw`\u0020\u0020with\u0020spaces`);
				expect(displayed).toContain("Theworkingdraftandpublishedversionswillbekept.");
				const selected = screen.frame((frame) => frame.includes("> Remove files"));
				screen.input("\u001B[B");
				screen.input("\r");
				await reviewFrame(selected, remove.invocation);
				await expect(captureState(paths.capture)).resolves.toStrictEqual(before);
				const confirmation = screen.frame((frame) => frame.includes("> Confirm deletion"));
				screen.input("\r");
				await expect(reviewFrame(confirmation, remove.invocation)).resolves.toContain("enter then d delete · Esc keep");
				screen.input("\r");
				screen.input("d");
			} finally {
				screen.input("\u001B");
				await remove.invocation;
			}
			const stored = await root.run((scope) => root.publications(scope).cleanupForTarget(copy.operation));
			assert.ok(stored);
			expect({
				entries: operationKeys(root),
				target: stored.target,
				root: stored.root,
				deletion: stored.deletion,
			}).toStrictEqual({
				entries: [...entries, operationKeyDigest(stored.operation)].toSorted(),
				target: copy.operation,
				root: root.path,
				deletion: "complete",
			});
			await expect(captureState(paths.capture)).resolves.toStrictEqual({ ...before, entries: ["sealed.json"] });
		} finally {
			mode.stop();
		}
	});

	it.each([
		{ choice: "keep", tuiMode: "regular", lastInput: "\u001B", keepInput: "\u001B", keepLabel: "Esc", overrides: {} },
		{ choice: "delete", tuiMode: "fullscreen", lastInput: "d", keepInput: "\u001B", keepLabel: "Esc", overrides: {} },
		{
			choice: "keep",
			tuiMode: "fullscreen",
			lastInput: "w",
			keepInput: "w",
			keepLabel: "w",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": "w" },
		},
	] as const)("requires the painted legacy key sequence in $tuiMode Pi for $choice", async (test) => {
		const { root, host, session, seed } = await fixture();
		const { paths } = await seed();
		const snapshot = async () => ({
			capture: await captureState(paths.capture),
			entries: operationKeys(root),
		});
		const before = await snapshot();
		const screen = captureTerminal(1000, 12);
		const mode = new InteractiveMode(host.runtime, {
			terminal: screen.terminal,
			tuiMode: test.tuiMode,
			initialThemeSetting: "dark",
		});
		let restoreBindings = noEffect;
		try {
			await mode.init();
			const released = session.extensionRunner.createCommandContext().ui;
			const responses: unknown[] = [];
			const renderer = Promise.withResolvers<PiDialogHost[0]>();
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...released,
					select: selectFirst,
					custom: (factory, options) =>
						released.custom((tui, theme, keys, done) => {
							const previous = keys.getUserBindings();
							keys.setUserBindings({
								"tui.select.confirm": "enter",
								...test.overrides,
							});
							restoreBindings = () => {
								keys.setUserBindings(previous);
							};
							renderer.resolve(tui);
							return factory(tui, theme, keys, (value) => {
								responses.push(value);
								done(value);
							});
						}, options),
				},
			});
			const first = screen.frame((frame) => frame.includes("> Keep files"));
			const invocation = session.prompt("/artefacts cleanup");
			try {
				await reviewFrame(first, invocation);
				const tui = await renderer.promise;
				const selected = screen.frame((frame) => frame.includes("> Remove files"));
				screen.input("\u001B[B");
				screen.input("\r");
				tui.renderNow(true);
				await reviewFrame(selected, invocation);
				// The distinct key does nothing before Select advances the review.
				screen.input("d");
				// The same raw byte after Delete paints could be the same physical press.
				screen.input("\r");
				expect(responses).toStrictEqual([]);
				screen.input("\r");
				// Neither an early prefix nor a stream of the final raw key can approve.
				screen.input("\r");
				screen.input("d");
				screen.input("d");
				expect(responses).toStrictEqual([]);
				const confirmation = screen.frame(() => true);
				tui.renderNow(true);
				const painted = await reviewFrame(confirmation, invocation);
				screen.input("d");
				screen.input("d");
				expect(responses).toStrictEqual([]);
				screen.input("\r");
				screen.input("\r");
				// A marked repeat of the final key cannot approve even after the prefix.
				screen.input("\u001B[100;1:2u");
				expect({
					step: painted
						.split("\n")
						.map((line) => line.trim())
						.filter((line) => /^(?:> Confirm deletion|enter then d delete)/u.test(line)),
					responses,
					state: await snapshot(),
				}).toStrictEqual({
					step: ["> Confirm deletion", `enter then d delete · ${test.keepLabel} keep`],
					responses: [],
					state: before,
				});
				screen.input(test.lastInput);
				expect(responses).toStrictEqual([test.choice === "delete"]);
			} finally {
				screen.input(test.keepInput);
				await invocation;
			}
			const { capture, entries } = await snapshot();
			const expectedCaptures = { keep: before.capture, delete: { ...before.capture, entries: ["sealed.json"] } };
			expect({
				capture,
				retained: entries.filter((name) => before.entries.includes(name)),
				added: entries.length - before.entries.length,
			}).toStrictEqual({
				capture: expectedCaptures[test.choice],
				retained: before.entries,
				added: Number(test.choice === "delete"),
			});
		} finally {
			restoreBindings();
			mode.stop();
		}
	});

	it("dismisses a painted cleanup confirmation when released Pi rebinds its TUI", async () => {
		const { root, host, session, seed } = await fixture();
		const { paths } = await seed();
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		const screen = captureTerminal(1000, 12);
		const mode = new InteractiveMode(host.runtime, {
			terminal: screen.terminal,
			tuiMode: "fullscreen",
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			const released = session.extensionRunner.createCommandContext().ui;
			const renderer: { tui?: PiDialogHost[0] } = {};
			const responses: unknown[] = [];
			const notify = vi.fn<ExtensionUIContext["notify"]>();
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...released,
					select: selectFirst,
					notify,
					custom: (factory, options) =>
						released.custom((tui, theme, keys, done) => {
							renderer.tui = tui;
							return factory(tui, theme, keys, (value) => {
								responses.push(value);
								done(value);
							});
						}, options),
				},
			});
			const client = host.active().connect("companion");
			const first = screen.frame((frame) => frame.includes("> Keep files"));
			const invocation = session.prompt("/artefacts cleanup");
			try {
				await reviewFrame(first, invocation);
				const { tui } = renderer;
				assert.ok(tui);
				expect(tui.hasOverlay()).toBe(true);
				await session.bindExtensions({ mode: "tui", uiContext: { ...released, notify } });
				expect({ overlay: tui.hasOverlay(), responses }).toStrictEqual({ overlay: false, responses: [false] });
				await invocation;
			} finally {
				screen.input("\u001B");
				await invocation;
			}
			expect({
				capture: await captureState(paths.capture),
				entries: operationKeys(root),
				notices: notify.mock.calls,
				bindings: await client.bindings(),
			}).toStrictEqual({ capture: before, entries, notices: [], bindings: [] });
		} finally {
			mode.stop();
		}
	});

	it.each([
		{ action: "deletes on a fresh Kitty Enter press", input: "\u001B[13;1:1u", choice: "delete" },
		{ action: "keeps on a repeated Kitty Escape", input: "\u001B[27;1:2u", choice: "keep" },
	] as const)("ignores an already-held Kitty Enter for painted Delete and $action in released Pi", async (test) => {
		const { root, host, session, seed } = await fixture();
		const { copy, paths } = await seed();
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		const wasActive = isKittyProtocolActive();
		const screen = captureTerminal(1000, 12, true);
		const mode = new InteractiveMode(host.runtime, {
			terminal: screen.terminal,
			tuiMode: "fullscreen",
			initialThemeSetting: "dark",
		});
		try {
			setKittyProtocolActive(true);
			await mode.init();
			const released = session.extensionRunner.createCommandContext().ui;
			const responses: unknown[] = [];
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...released,
					select: selectFirst,
					custom: (factory, options) =>
						released.custom(
							(tui, theme, keys, done) =>
								factory(tui, theme, keys, (value) => {
									responses.push(value);
									done(value);
								}),
							options,
						),
				},
			});
			const first = screen.frame((frame) => frame.includes("> Keep files"));
			const invocation = session.prompt("/artefacts cleanup");
			try {
				const review = await reviewFrame(first, invocation);
				expect(review).toContain(`Temporary copy of Title · ${copy.capture?.totalBytes} bytes`);
				expect(review).toContain("The working draft and published versions will be kept.");
				const selected = screen.frame((frame) => frame.includes("> Remove files"));
				screen.input("\u001B[B");
				screen.input("\u001B[13;1:1u");
				await reviewFrame(selected, invocation);
				const beforeApproval: unknown[][] = [];
				for (const input of ["\n", "\u001B[13;1:2u", "\u001B[13;1:3u"]) {
					screen.input(input);
					beforeApproval.push([...responses]);
				}
				expect({
					responses: beforeApproval,
					capture: await captureState(paths.capture),
					entries: operationKeys(root),
				}).toStrictEqual({ responses: [[], [], []], capture: before, entries });
				screen.input(test.input);
				expect(responses).toStrictEqual([test.choice === "delete"]);
			} finally {
				screen.input("\u001B");
				await invocation;
			}
			const operations = operationKeys(root);
			const expectedCaptures = { keep: before, delete: { ...before, entries: ["sealed.json"] } };
			expect({
				capture: await captureState(paths.capture),
				retainedOperations: operations.filter((name) => entries.includes(name)),
				addedOperations: operations.length - entries.length,
			}).toStrictEqual({
				capture: expectedCaptures[test.choice],
				retainedOperations: entries,
				addedOperations: Number(test.choice === "delete"),
			});
		} finally {
			try {
				mode.stop();
			} finally {
				setKittyProtocolActive(wasActive);
			}
		}
	});

	it.each<{
		readonly description: string;
		readonly tuiMode: "regular" | "fullscreen";
		readonly overrides: KeybindingsConfig;
		readonly search?: string;
		readonly keep?: { readonly input: string; readonly help: string };
		readonly notices?: readonly (readonly [string, "warning"])[];
	}>([
		{
			description: "only confirmation key is intercepted",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "return" },
			search: "\r",
			keep: { input: "\u001B", help: "No safe select key · Esc keep" },
		},
		{
			description: "another confirmation key remains usable",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "return", "tui.select.confirm": ["enter", "y"] },
			search: "\r",
			keep: { input: "y", help: "↑/↓ move · y select · Esc keep" },
		},
		{
			description: "Down is intercepted and no forward key remains",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "down" },
			search: "\u001B[B",
			keep: { input: "\u001B", help: "No safe forward key · Esc keep" },
		},
		{
			description: "Alt+Down intercepts the legacy Alt+N encoding used for Select",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "alt+down", "tui.select.confirm": "alt+n" },
			search: "\u001Bn",
			keep: { input: "\u001B", help: "No safe select key · Esc keep" },
		},
		{
			description: "regular mode does not intercept confirmation",
			tuiMode: "regular",
			overrides: { "tui.altScreen.search": "return" },
			keep: { input: "\r", help: "↑/↓ move · enter select · Esc keep" },
		},
		{
			description: "configured cancel is usable instead of Escape",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": ["escape", "w"] },
			search: "\u001B",
			keep: { input: "w", help: "↑/↓ move · enter select · w keep" },
		},
		{
			description: "a configured function key keeps the capture instead of Escape",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": "f2" },
			search: "\u001B",
			keep: { input: "\u001BOQ", help: "↑/↓ move · enter select · f2 keep" },
		},
		{
			description: "the configured punctuation key keeps the capture instead of Escape",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": "." },
			search: "\u001B",
			keep: { input: ".", help: "↑/↓ move · enter select · . keep" },
		},
		{
			description: "Ctrl+I intercepts the only configured Keep key, legacy Tab",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": ["escape", "ctrl+i"], "tui.select.cancel": "tab", "tui.select.confirm": [] },
			notices: [["Files kept: no usable Keep key in fullscreen Pi.", "warning"]],
		},
		{
			description: "Ctrl+I intercepts legacy Tab but another Keep key works",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": ["escape", "ctrl+i"], "tui.select.cancel": ["tab", "w"] },
			search: "\t",
			keep: { input: "w", help: "↑/↓ move · enter select · w keep" },
		},
		{
			description: "legacy Tab is usable when only Escape is intercepted",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": "tab" },
			search: "\u001B",
			keep: { input: "\t", help: "↑/↓ move · enter select · tab keep" },
		},
		{
			description: "Ctrl+J intercepts a legacy Enter encoding used for Keep",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": ["escape", "ctrl+j"], "tui.select.cancel": ["enter", "w"] },
			search: "\n",
			keep: { input: "w", help: "No safe select key · w keep" },
		},
		{
			description: "Backspace intercepts the legacy Ctrl+H Keep byte",
			tuiMode: "fullscreen",
			overrides: {
				"tui.altScreen.search": ["escape", "backspace", "ctrl+backspace"],
				"tui.select.cancel": ["ctrl+h", "w"],
			},
			search: "\b",
			keep: { input: "w", help: "↑/↓ move · enter select · w keep" },
		},
		{
			description: "Ctrl+M intercepts a legacy Enter encoding used for Select",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "ctrl+m", "tui.select.confirm": ["enter", "y"] },
			search: "\r",
			keep: { input: "y", help: "↑/↓ move · y select · Esc keep" },
		},
		{
			description: "Alt+Backspace intercepts the Alt+Ctrl+H encoding used for Select",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "alt+backspace", "tui.select.confirm": ["alt+ctrl+h", "y"] },
			search: "\u001B\b",
			keep: { input: "y", help: "↑/↓ move · y select · Esc keep" },
		},
		{
			description: "Escape is intercepted and no cancel is configured",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": [] },
			notices: [["Files kept: no usable Keep key in fullscreen Pi.", "warning"]],
		},
		{
			description: "the legacy Escape byte is intercepted and no cancel is configured",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "ctrl+[", "tui.select.cancel": [] },
			notices: [["Files kept: no usable Keep key in fullscreen Pi.", "warning"]],
		},
		{
			description: "Escape is intercepted and only an overlong cancel key is configured",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": "ctrl+shift+alt+super+backspace" },
			notices: [["Files kept: no usable Keep key in fullscreen Pi.", "warning"]],
		},
		{
			description: "the remaining configured Keep chord has no proven legacy input",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": "super+x" },
			notices: [["Files kept: no usable Keep key in fullscreen Pi.", "warning"]],
		},
		{
			description: "regular mode does not intercept Escape",
			tuiMode: "regular",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": [] },
			keep: { input: "\u001B", help: "↑/↓ move · enter select · Esc keep" },
		},
	])(
		"accounts for released Pi search when $description",
		async ({ tuiMode, overrides, search, keep, notices = [] }) => {
			const { root, host, session, seed } = await fixture();
			const { paths } = await seed();
			const before = await captureState(paths.capture);
			const entries = operationKeys(root);
			const screen = captureTerminal(1000, 12);
			const mode = new InteractiveMode(host.runtime, {
				terminal: screen.terminal,
				tuiMode,
				initialThemeSetting: "dark",
			});
			try {
				await mode.init();
				const released = session.extensionRunner.createCommandContext().ui;
				const notify = vi.fn<ExtensionUIContext["notify"]>();
				const dialog = Promise.withResolvers<PiDialogHost[0]>();
				const renderer: { tui?: PiDialogHost[0] } = {};
				const responses: unknown[] = [];
				await session.bindExtensions({
					mode: "tui",
					uiContext: {
						...released,
						select: selectFirst,
						notify,
						custom: (factory, options) =>
							released.custom(
								(tui, theme, keys, done) => {
									keys.setUserBindings(overrides);
									renderer.tui = tui;
									return factory(tui, theme, keys, (value) => {
										responses.push(value);
										done(value);
									});
								},
								{
									...options,
									onHandle: (handle) => {
										options?.onHandle?.(handle);
										assert.ok(renderer.tui);
										dialog.resolve(renderer.tui);
									},
								},
							),
					},
				});
				const invocation = session.prompt("/artefacts cleanup");
				try {
					const tui = await Promise.race([dialog.promise, invocation.then(() => "kept" as const)]);
					const controls = await useSearchReviewControls(screen, tui, keep?.input, search, responses);
					expect({ shown: tui !== "kept", ...controls, responses: [...responses] }).toStrictEqual({
						shown: keep !== undefined,
						help: keep?.help,
						searchIntercepted: search !== undefined,
						responses: [false],
					});
					await invocation;
					expect({ overlay: renderer.tui?.hasOverlay(), notices: notify.mock.calls }).toStrictEqual({
						overlay: false,
						notices,
					});
				} finally {
					await session.bindExtensions({ mode: "tui", uiContext: released });
					await invocation;
				}
				expect({
					capture: await captureState(paths.capture),
					entries: operationKeys(root),
				}).toStrictEqual({
					capture: before,
					entries,
				});
			} finally {
				mode.stop();
			}
		},
	);

	it.each<
		CleanupSelectInput & {
			readonly binding: string;
			readonly overrides: KeybindingsConfig;
			readonly kitty?: boolean;
			readonly debugCalls?: number;
			readonly preflight?: readonly string[];
			readonly movements?: readonly (readonly [input: string, choice: "Keep" | "Remove"])[];
			readonly responses: readonly boolean[];
			readonly help: string;
		}
	>([
		{
			binding: "an SS3 arrow reserved for movement",
			overrides: { "tui.select.up": "w", "tui.select.confirm": "up" },
			input: "\u001BOA",
			responses: [],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "a configured movement key",
			overrides: { "tui.select.up": "w", "tui.select.confirm": "w" },
			input: "w",
			responses: [],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "a configured cancel key",
			overrides: { "tui.select.cancel": "w", "tui.select.confirm": "w" },
			input: "w",
			responses: [false],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "legacy Tab cancelling Ctrl+I confirmation",
			overrides: { "tui.select.cancel": "tab", "tui.select.confirm": "ctrl+i" },
			input: "\t",
			responses: [false],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "the shared Escape byte reserved even if Ctrl+[ has an enhanced encoding",
			overrides: { "tui.select.confirm": "ctrl+[" },
			input: "\u001B[91;5u",
			responses: [],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "Ctrl+J cancelling the LF encoding of Kitty Shift+Enter",
			overrides: { "tui.select.cancel": "ctrl+j", "tui.select.confirm": "shift+enter" },
			input: "\n",
			kitty: true,
			preflight: ["\r"],
			responses: [false],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "Return cancelling the default Enter binding",
			overrides: { "tui.select.cancel": "return" },
			input: "\u001B[13u",
			kitty: true,
			preflight: ["\n"],
			responses: [false],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "an Enter movement alias with reordered modifiers",
			overrides: { "tui.select.down": "shift+ctrl+return", "tui.select.confirm": "ctrl+shift+enter" },
			input: "\u001B[13;6u",
			responses: [],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "Kitty Escape with neither confirm nor cancel bound",
			overrides: { "tui.select.cancel": [], "tui.select.confirm": [] },
			input: "\u001B[27u",
			kitty: true,
			responses: [false],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "an Escape alias configured as confirmation",
			overrides: { "tui.select.cancel": [], "tui.select.confirm": "esc" },
			input: "\u001B[27u",
			kitty: true,
			responses: [false],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		...(["shift+ctrl+d", "ctrl+shift+d"] as const).map((key) => ({
			binding: `Pi's global debug shortcut (${key})`,
			overrides: { "tui.select.confirm": key },
			input: "\u001B[100;6u",
			kitty: true as const,
			debugCalls: 1,
			responses: [],
			help: "No safe select key · Esc keep",
			choice: "keep" as const,
		})),
		{
			binding: "an unadvertised Enter encoding before the usable Select key",
			overrides: { "tui.altScreen.search": "ctrl+m", "tui.select.confirm": ["enter", "y"] },
			movements: [["\u001BOB", "Remove"]],
			preflight: ["\u001B[13u"],
			input: "y",
			responses: [true],
			help: "↑/↓ move · y select · Esc keep",
			choice: "delete",
		},
		{
			binding: "modified Escape as the only Select key",
			overrides: { "tui.select.confirm": "shift+escape" },
			input: "\u001B[27;2u",
			responses: [],
			help: "No safe select key · Esc keep",
			choice: "keep",
		},
		{
			binding: "a working Select key alongside modified Escape",
			overrides: { "tui.select.confirm": ["shift+escape", "y"] },
			movements: [["\u001BOB", "Remove"]],
			preflight: ["\u001B[27;2u", "\r"],
			input: "y",
			responses: [true],
			help: "↑/↓ move · y select · Esc keep",
			choice: "delete",
		},
		...(
			[
				["f2", "SS3", "\u001BOQ"],
				["f2", "CSI tilde", "\u001B[12~"],
				["f2", "Linux console", "\u001B[[B"],
				["f12", "CSI tilde", "\u001B[24~"],
				["pageDown", "CSI tilde", "\u001B[6~"],
				["ctrl+right", "CSI", "\u001B[1;5C"],
				["ctrl+right", "SS3", "\u001BOc"],
			] as const
		).map(([key, encoding, input]) => ({
			binding: `${key}-only Select (${encoding})`,
			overrides: { "tui.select.confirm": key },
			movements: [["\u001BOB", "Remove"]] as const,
			preflight: ["\r"],
			input,
			responses: [true],
			help: `↑/↓ move · ${key} select · Esc keep`,
			choice: "delete" as const,
		})),
		...(
			[
				["Kitty Enter", "\u001B[13;4u", true],
				["Kitty keypad Enter", "\u001B[57414;4u", true],
				["xterm modifyOtherKeys", "\u001B[27;4;13~", false],
			] as const
		).map(([encoding, input, kitty]) => ({
			binding: `alt+shift+enter-only Select (${encoding})`,
			overrides: { "tui.select.confirm": "alt+shift+enter" } satisfies KeybindingsConfig,
			movements: [["\u001BOB", "Remove"]] as const,
			preflight: ["\r"],
			input,
			kitty,
			responses: [true],
			help: `↑/↓ move · ${altKeyLabel}+shift+enter select · Esc keep`,
			choice: "delete" as const,
		})),
		{
			binding: "f2-only Select (Kitty)",
			overrides: { "tui.select.confirm": "f2" },
			movements: [["\u001BOB", "Remove"]],
			preflight: ["\r", "\u001B[1;1:2Q"],
			kitty: true,
			explicitPress: true,
			input: "\u001B[1;1:1Q",
			responses: [true],
			help: "↑/↓ move · f2 select · Esc keep",
			choice: "delete",
		},
		{
			binding: "unmarked Kitty Enter with an alternate key, not a press marker",
			overrides: {},
			movements: [["\u001BOB", "Remove"]],
			preflight: [],
			kitty: true,
			input: "\u001B[13:1u",
			responses: [true],
			help: "↑/↓ move · enter select · Esc keep",
			choice: "delete",
		},
		{
			binding: "a modified Select that shares the first delete key's base and search uses the second",
			overrides: { "tui.select.confirm": "shift+d", "tui.altScreen.search": "y" },
			movements: [["\u001BOB", "Remove"]],
			input: "\u001B[100;2u",
			deleteKey: "x",
			responses: [true],
			help: "↑/↓ move · shift+d select · Esc keep",
			choice: "delete",
		},
		{
			binding: "all distinct delete keys conflict with Select, navigation or search",
			overrides: { "tui.select.confirm": "d", "tui.select.up": "y", "tui.altScreen.search": "x" },
			input: "d",
			responses: [],
			help: "No safe delete key · Esc keep",
			choice: "keep",
		},
		{
			binding: "a disjoint confirmation key after SS3 navigation",
			overrides: { "tui.select.up": "w", "tui.select.down": "s", "tui.select.confirm": "y" },
			movements: [
				["\u001BOB", "Remove"],
				["\u001BOA", "Keep"],
				["\u001BOB", "Remove"],
			],
			input: "\u001B[121u",
			responses: [true],
			help: "w up · s down · y select · Esc keep",
			choice: "delete",
		},
		{
			binding: "Down configured to move up and only the alternate configured key moves down",
			overrides: {
				"tui.select.up": "down",
				"tui.select.down": ["j", "s"],
				"tui.altScreen.search": "j",
				"tui.select.confirm": "y",
			},
			movements: [
				["\u001BOB", "Keep"],
				["s", "Remove"],
				["\u001BOB", "Keep"],
				["s", "Remove"],
			],
			input: "y",
			responses: [true],
			help: "↓ up · s down · y select · Esc keep",
			choice: "delete",
		},
		...(
			[
				["right", "C"],
				["left", "D"],
			] as const
		).map(([arrow, suffix]) => ({
			binding: `CSI and SS3 ${arrow} after Down is remapped to move up`,
			overrides: { "tui.select.up": "down", "tui.select.down": arrow } satisfies KeybindingsConfig,
			movements: [
				[`\u001B[${suffix}`, "Remove"],
				["\u001BOB", "Keep"],
				[`\u001BO${suffix}`, "Remove"],
			] as const,
			preflight: [],
			input: "\r",
			responses: [true],
			help: `↓ up · ${arrow} down · enter select · Esc keep`,
			choice: "delete" as const,
		})),
		{
			binding: "both directions match Down and no alternate forward key is proved",
			overrides: { "tui.select.up": "down", "tui.select.down": ["down", "super+x"] },
			preflight: [],
			input: "\u001B[120;9u",
			kitty: true,
			responses: [],
			help: "No safe forward key · Esc keep",
			choice: "keep",
		},
		{
			binding: "Up is intercepted but the default forward key works",
			overrides: { "tui.altScreen.search": "up" },
			movements: [["\u001BOB", "Remove"]],
			preflight: [],
			input: "\r",
			responses: [true],
			help: "↓ down · enter select · Esc keep",
			choice: "delete",
		},
		{
			binding: "a modified Return distinct from another Enter modifier",
			overrides: { "tui.select.cancel": "ctrl+enter", "tui.select.confirm": "shift+return" },
			movements: [["\u001BOB", "Remove"]],
			input: "\u001B[13;2u",
			responses: [true],
			help: "↑/↓ move · shift+return select · Esc keep",
			choice: "delete",
		},
		{
			binding: "Up configured to move down instead of up",
			overrides: { "tui.select.up": "w", "tui.select.down": "up", "tui.select.confirm": "y" },
			movements: [
				["\u001BOA", "Remove"],
				["w", "Keep"],
				["\u001BOB", "Remove"],
			],
			input: "y",
			responses: [true],
			help: "w up · ↑ down · y select · Esc keep",
			choice: "delete",
		},
		{
			binding: "both configured directions even when the input could fall back to Down",
			overrides: {
				"tui.select.up": ["down", "return"],
				"tui.select.down": ["down", "enter", "s"],
				"tui.select.confirm": "y",
			},
			movements: [
				["\u001BOB", "Keep"],
				["s", "Remove"],
				["\r", "Remove"],
				["\u001BOB", "Remove"],
				["\u001BOA", "Keep"],
				["s", "Remove"],
			],
			input: "y",
			responses: [true],
			help: "↑ up · s down · y select · Esc keep",
			choice: "delete",
		},
	])("uses released Pi overrides when input matches $binding", async (test) => {
		const {
			debugCalls: expectedDebugCalls = 0,
			preflight = ["\n", "\r"],
			movements = [
				["\u001BOB", "Keep"],
				["\u001BOA", "Keep"],
				["\u001BOB", "Keep"],
			],
		} = test;
		const { root, host, session, seed } = await fixture();
		const { paths } = await seed();
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		const screen = captureTerminal(1000, 12, test.kitty);
		const mode = new InteractiveMode(host.runtime, {
			terminal: screen.terminal,
			tuiMode: "fullscreen",
			initialThemeSetting: "dark",
		});
		const responses: unknown[] = [];
		const renderer = Promise.withResolvers<PiDialogHost[0]>();
		const wasActive = isKittyProtocolActive();
		let restoreBindings = noEffect;
		let restoreDebug = noEffect;
		let debugCalls = 0;
		try {
			setKittyProtocolActive(test.kitty === true);
			await mode.init();
			const released = session.extensionRunner.createCommandContext().ui;
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...released,
					select: selectFirst,
					custom: (factory, options) =>
						released.custom((tui, theme, keys, done) => {
							const previous = keys.getUserBindings();
							keys.setUserBindings(test.overrides);
							restoreBindings = () => {
								keys.setUserBindings(previous);
							};
							const { onDebug } = tui;
							assert.ok(onDebug);
							tui.onDebug = () => {
								debugCalls += 1;
							};
							restoreDebug = () => {
								tui.onDebug = onDebug;
							};
							renderer.resolve(tui);
							return factory(tui, theme, keys, (value) => {
								responses.push(value);
								done(value);
							});
						}, options),
				},
			});
			const first = screen.frame((frame) => frame.includes("> Keep files"));
			const invocation = session.prompt("/artefacts cleanup");
			try {
				const review = await reviewFrame(first, invocation);
				const tui = await renderer.promise;
				const move = async (input: string) => {
					const next = screen.frame(() => true);
					screen.input(input);
					tui.renderNow(true);
					const frame = await reviewFrame(next, invocation);
					return frame
						.split("\n")
						.find((line) => /> (?:Keep|Remove) files/u.test(line))
						?.trim();
				};
				const paintedChoices = await movements.reduce<Promise<readonly (string | undefined)[]>>(
					async (previous, [input]) => [...(await previous), await move(input)],
					Promise.resolve([]),
				);
				for (const input of preflight) {
					screen.input(input);
				}
				const beforeConfirmation = [...responses];
				screen.input(test.input);
				await followDeleteSequence(screen, tui, responses, invocation, test);
				expect(debugCalls).toBe(expectedDebugCalls);
				expect({
					help: review
						.split("\n")
						.find((line) => line.includes("Esc keep"))
						?.trim(),
					deleteOffered: review.includes("  Remove files"),
					paintedChoices,
					beforeConfirmation,
					responses: [...responses],
				}).toStrictEqual({
					help: test.help,
					deleteOffered: test.choice === "delete",
					paintedChoices: movements.map(([, choice]) => `> ${choice} files`),
					beforeConfirmation: [],
					responses: test.responses,
				});
			} finally {
				screen.input("\u001B");
				await invocation;
			}
			const operations = operationKeys(root);
			const expectedCaptures = { keep: before, delete: { ...before, entries: ["sealed.json"] } };
			expect({
				capture: await captureState(paths.capture),
				retainedOperations: operations.filter((name) => entries.includes(name)),
				addedOperations: operations.length - entries.length,
			}).toStrictEqual({
				capture: expectedCaptures[test.choice],
				retainedOperations: entries,
				addedOperations: Number(test.choice === "delete"),
			});
		} finally {
			try {
				restoreDebug();
				restoreBindings();
				mode.stop();
			} finally {
				setKittyProtocolActive(wasActive);
			}
		}
	});

	it("waits for unobscured evidence and Delete selection after released Pi's clipboard flashes", async () => {
		const { root, host, session, seed } = await fixture();
		const { paths } = await seed();
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		const screen = captureTerminal(38, 5);
		const mode = new InteractiveMode(host.runtime, {
			terminal: screen.terminal,
			tuiMode: "fullscreen",
			initialThemeSetting: "dark",
		});
		try {
			await mode.init();
			const released = session.extensionRunner.createCommandContext().ui;
			const renderer = Promise.withResolvers<{
				readonly renderNow: PiDialogHost[0]["renderNow"];
				readonly flash: (message: string, duration: number) => void;
			}>();
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					...released,
					select: selectFirst,
					custom: (factory, options) =>
						released.custom((tui, theme, keys, done) => {
							const fullscreen: PiDialogHost[0] & Partial<Awaited<typeof renderer.promise>> = tui;
							assert.ok(fullscreen.flash !== undefined);
							renderer.resolve({ renderNow: tui.renderNow.bind(tui), flash: fullscreen.flash.bind(fullscreen) });
							return factory(tui, theme, keys, done);
						}, options),
				},
			});
			const first = screen.frame((text) => text.includes("More evidence (1/"));
			const invocation = session.prompt("/artefacts cleanup");
			try {
				const firstPage = await reviewFrame(first, invocation);
				const tui = await renderer.promise;
				const repaint = () => {
					const next = screen.frame(() => true);
					tui.renderNow(true);
					return next;
				};
				const pageCount = Number(/More evidence \(1\/(?<count>\d+)\)/u.exec(firstPage)?.groups?.["count"]);
				const consequencePage = pageCount - 1;
				for (let page = 2; page < consequencePage; page += 1) {
					screen.input("\u001B[B");
					// eslint-disable-next-line no-await-in-loop
					const current = await repaint();
					assert.ok(current.includes(`More evidence (${page}/${pageCount})`));
				}

				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				const flashDuration = 1000;
				tui.flash("Copied!", flashDuration);
				tui.flash("Copied!", flashDuration);
				screen.input("\u001B[B");
				const pageLabel = `More evidence (${consequencePage}/${pageCount})`;
				const covered = await repaint();
				screen.input("\u001B[B");
				const blocked = await repaint();
				vi.advanceTimersByTime(flashDuration);
				const clear = await repaint();
				expect(
					[covered, blocked, clear].map((frame) => ({
						line: frame
							.split("\n")
							.find((line) => line.startsWith("The working"))
							?.trimEnd(),
						page: frame.includes(pageLabel),
					})),
				).toStrictEqual([
					{ line: "The working draft and publish Copied!", page: true },
					{ line: "The working draft and publish Copied!", page: true },
					{ line: "The working draft and published", page: true },
				]);
				screen.input("\u001B[B");
				assert.match(await repaint(), /  Remove files/u);

				for (const message of ["Copied!", "Copied!", "Copied!", "Copy failed: clipboard unavailable"]) {
					tui.flash(message, flashDuration);
				}
				screen.input("\u001B[B");
				const coveredSelection = await repaint();
				assert.match(coveredSelection, /^  Keep files/mu);
				assert.ok(coveredSelection.includes("Copy failed: clipboard unavailable"));
				assert.ok(!coveredSelection.includes("> Remove files"));
				screen.input("\r");
				vi.advanceTimersByTime(flashDuration);
				await expect(repaint()).resolves.toContain("> Remove files");
				expect({
					capture: await captureState(paths.capture),
					entries: operationKeys(root),
				}).toStrictEqual({ capture: before, entries });
				vi.useRealTimers();
				screen.input("\r");
				await expect(repaint()).resolves.toContain("enter then d delete · Esc keep");
				screen.input("\r");
				screen.input("d");
			} finally {
				vi.useRealTimers();
				screen.input("\u001B");
				await invocation;
			}
			await expect(captureState(paths.capture)).resolves.toStrictEqual({ ...before, entries: ["sealed.json"] });
		} finally {
			mode.stop();
		}
	});

	it("blocks regular Pi page advance with an off-page auto-height image but still lets Enter keep", async () => {
		const screen = captureTerminal(38, 6);
		const { before, after } = await reviewCaptureWithAutoHeightImage("regular", screen, async (review) => {
			const { released, graphic, repaint, responses } = review;
			released.setHeader(() => ({
				render: () => ["", graphic, ...Array.from({ length: screen.terminal.rows }, () => "")],
				invalidate: noEffect,
			}));
			const page = "More evidence (1/";
			const painted = await repaint();
			expect(painted.indexOf(graphic)).toBeLessThan(painted.indexOf(page));
			screen.input("\u001B[B");
			const blocked = await repaint();
			const refusal = stripVTControlCharacters(blocked.replace(graphic, ""));
			expect({
				blocked: refusal.includes("File review blocked"),
				reason: refusal.includes("Inline images block safe review."),
				retry: refusal.includes("without inline images."),
				keep: refusal.includes("> Keep files"),
				more: refusal.includes("More evidence"),
				responses,
			}).toStrictEqual({ blocked: true, reason: true, retry: true, keep: true, more: false, responses: [] });
			screen.input("\r");
			expect(responses).toStrictEqual([false]);
		});
		expect(after).toStrictEqual(before);
	});

	it.each(["regular", "fullscreen"] as const)(
		"blocks %s Pi Delete with an off-page auto-height image but still lets Escape keep",
		async (tuiMode) => {
			const screen = captureTerminal(1000, 12);
			const { before, after } = await reviewCaptureWithAutoHeightImage(tuiMode, screen, async (review) => {
				const { released, graphic, repaint, responses, invocation } = review;
				const selected = screen.frame((text) => text.includes("> Remove files"));
				screen.input("\u001B[B");
				await reviewFrame(selected, invocation);
				released.setFooter(() => ({ render: () => [graphic], invalidate: noEffect }));
				const painted = await repaint();
				const aboveGraphic = stripVTControlCharacters(painted.slice(0, painted.indexOf(graphic)));
				expect(aboveGraphic).toContain("> Remove files");
				expect(aboveGraphic).toContain("Esc keep");
				screen.input("\r");
				const blocked = await repaint();
				const refusal = stripVTControlCharacters(blocked.replace(graphic, ""));
				screen.input("\u001B[B");
				expect({
					blocked: refusal.includes("File review blocked"),
					explanation: refusal.includes("Inline images block safe review. Retry without inline images."),
					keep: refusal.includes("> Keep files"),
					delete: refusal.includes("Remove files"),
					responses,
				}).toStrictEqual({ blocked: true, explanation: true, keep: true, delete: false, responses: [] });
				screen.input("\u001B");
				expect(responses).toStrictEqual([false]);
			});
			expect(after).toStrictEqual(before);
		},
	);

	it.each([
		{ name: "store", display: "store" },
		{ name: "sto\u0E33\u0EB3re", display: "sto\\u0e33\\u0eb3re" },
		{ name: "sto  re", display: "sto\\u0020\\u0020re" },
		{ name: "sto\u200Bre", display: "sto\\u200bre" },
		{ name: "sto\\u200bre", display: "sto\\\\u200bre" },
		{
			name: "sto\u0085\u202E\u2028\u00A0\uFE0F\u{E0100}re",
			display: "sto\\u0085\\u202e\\u2028\\u00a0\\ufe0f\\udb40\\udd00re",
		},
	])("displays the exact store safely in confirmation: $display", async ({ name, display }) => {
		const { root, session, seed, notices, tui } = await fixture({ name });
		const { copy, paths } = await seed();
		const original = await captureState(paths.capture);
		const entries = operationKeys(root);
		const messages: string[] = [];
		const renderedRoot = `${dirname(root.path)}/${display}`;
		let approve = false;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui((_title, message) => {
				messages.push(message);
				return Promise.resolve(approve);
			}),
		});

		await session.prompt("/artefacts cleanup");
		expect({
			notices,
			capture: await captureState(paths.capture),
			operations: operationKeys(root),
		}).toStrictEqual({ notices: [], capture: original, operations: entries });
		approve = true;
		await session.prompt("/artefacts cleanup");

		const stored = await cleanupReceipt(root, copy.operation);
		const expectedPrompt = draftReview(stored.bytes, renderedRoot);
		expect({
			messages,
			notices,
			receipt: stored,
			capture: await captureState(paths.capture),
		}).toStrictEqual({
			messages: [expectedPrompt, expectedPrompt],
			notices: [removedCopy(stored.bytes)],
			receipt: { ...stored, root: join(dirname(root.path), name), target: copy.operation, deletion: "complete" },
			capture: { ...original, entries: ["sealed.json"] },
		});
	});

	it.each([
		{ path: "/stores/caf\u00E9", spelling: String.raw`/stores/caf\u00e9` },
		{ path: "/stores/cafe\u0301", spelling: String.raw`/stores/cafe\u0301` },
	])("shows the exact path code units in $spelling without opening that path", async ({ path, spelling }) => {
		const { root, session, seed, notices, tui } = await fixture();
		const { copy } = await seed();
		const target = copy.operation;
		const plan = {
			...(await new CaptureCleanup(root).plan({ operation: { ...target, operationId: newOperationId() }, target })),
			root: path,
		};
		const receipt = { ...plan, deletion: "complete" as const };
		const messages: string[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui((_title, message) => {
				messages.push(message);
				return Promise.resolve(true);
			}),
		});
		await captureCleanupCommand("draft", session.extensionRunner.createCommandContext(), () => ({
			signal: new AbortController().signal,
			requireOrigin: noEffect,
			status: () => assert.fail("Unexpected status check"),
			candidates: () =>
				new CaptureCleanup(root).candidates({ sessionId: target.sessionId, consumerId: target.consumerId }, 5),
			run: async (_id, confirm) => {
				await expect(confirm(plan)).resolves.toBe(plan.digest);
				return { receipt };
			},
		}));
		expect(messages).toStrictEqual([draftReview(plan.bytes, spelling)]);
		expect(notices).toStrictEqual([removedCopy(plan.bytes)]);
	});

	it("rejects Keep files when the branch leaf changes during confirmation", async () => {
		const { root, host, session, seed, tui } = await fixture();
		const { copy, paths } = await seed();
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		await session.bindExtensions({ mode: "tui", uiContext: tui(() => assert.fail("Unexpected prompt")) });
		const admission = host.active().admitCaptureCleanup(session.extensionRunner.createCommandContext());

		const result = admission.run(copy.operation.operationId, () => {
			session.sessionManager.appendCustomEntry("fixture change of origin", {});
			return Promise.resolve(false);
		});

		await expect(result).rejects.toStrictEqual(new AuthoringAdmissionError("stale_runtime"));
		expect({ capture: await captureState(paths.capture), entries: operationKeys(root) }).toStrictEqual({
			capture: before,
			entries,
		});
	});

	it("requires fresh consent after the cleanup transaction rolls back", async () => {
		const { root, session, seed, notices, tui } = await fixture();
		const { copy, paths } = await seed();
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		const confirmations: { readonly title: string; readonly message: string }[] = [];
		let approve = true;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui((title, message) => {
				confirmations.push({ title, message });
				return Promise.resolve(approve);
			}),
		});
		const restore = observeCleanupCommit(root, "installCaptureCleanup", () => {
			throw new Error("Interrupted cleanup transaction");
		});
		await session.prompt("/artefacts cleanup");
		restore();
		const [confirmation] = confirmations;
		assert.ok(confirmation);
		const failure = { message: "Temporary draft copy removal could not be completed.", type: "error" };
		const snapshot = async () => ({
			entries: operationKeys(root),
			capture: await captureState(paths.capture),
			stored: await root.run((scope) => root.publications(scope).cleanupForTarget(copy.operation)),
			notices,
		});
		const unchanged = { entries, capture: before, stored: undefined, notices: [failure] };
		await expect(snapshot()).resolves.toStrictEqual(unchanged);

		approve = false;
		await session.prompt("/artefacts cleanup");
		await expect(snapshot()).resolves.toStrictEqual(unchanged);

		approve = true;
		await session.prompt("/artefacts cleanup");
		const receipt = await cleanupReceipt(root, copy.operation);
		expect(receipt.deletion).toBe("complete");
		expect({
			confirmations,
			notices,
			entries: operationKeys(root),
			capture: await captureState(paths.capture),
		}).toStrictEqual({
			confirmations: [confirmation, confirmation, confirmation],
			notices: [failure, removedCopy(receipt.bytes)],
			entries: [...entries, operationKeyDigest(receipt.operation)].toSorted(),
			capture: { ...before, entries: ["sealed.json"] },
		});
	});

	it.each([
		{ phase: "installCaptureCleanup", state: "pending", files: ["files", "sealed.json"] },
		{ phase: "completeCaptureCleanup", state: "complete", files: ["sealed.json"] },
	] as const)(
		"checks the receipt without retrying when Pi loses the reply to $phase",
		async ({ phase, state, files }) => {
			const { root, session, seed, notices, confirmFirstCopy } = await fixture();
			const { copy, paths } = await seed();
			const { confirmations } = await confirmFirstCopy();
			const publications = root.publications.bind(root);
			const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
				const queries = publications(scope);
				const commit = queries[phase].bind(queries);
				queries[phase] = async (pending, requireAuthority) => {
					await commit(pending, requireAuthority);
					throw new Error("Lost reply after commit");
				};
				return queries;
			});
			onTestFinished(() => {
				spy.mockRestore();
			});
			await session.prompt("/artefacts cleanup");
			const receipt = await cleanupReceipt(root, copy.operation);
			const messages = {
				pending: pendingCopy(receipt.bytes),
				complete: `${removedCopy(receipt.bytes).message} Pi confirmed the removal after an error.`,
			};
			expect({
				confirmations,
				notices,
				state: receipt.deletion,
				files: await sortedEntries(paths.capture),
			}).toStrictEqual({
				confirmations: [draftReview(receipt.bytes, root.path)],
				notices: [{ message: messages[state], type: "warning" }],
				state,
				files,
			});
		},
	);

	it("warns when Pi cannot verify the receipt and leaves the pending removal untouched", async () => {
		const { root, host, session, seed, notices, tui } = await fixture();
		const { copy, paths } = await seed();
		const plan = await interruptDeletion(root, copy.operation);
		const before = await captureState(paths.capture);
		await session.bindExtensions({ mode: "tui", uiContext: tui(() => assert.fail("Unexpected approval")) });
		const ctx = session.extensionRunner.createCommandContext();
		const admission = host.active().admitCaptureCleanup(ctx);
		await captureCleanupCommand("draft", ctx, () => ({
			...admission,
			run: () => Promise.reject(new Error("Interrupted during recovery")),
			status: () => Promise.reject(new Error("Receipt unavailable")),
		}));
		expect({
			notices,
			files: await captureState(paths.capture),
			receipt: await cleanupReceipt(root, copy.operation),
		}).toStrictEqual({
			notices: [
				{
					message: `Removal status unknown · Item 1 · Temporary copy of Title · ${plan.bytes} bytes\nReopen /artefacts cleanup in this session and look for item 1. If it is absent, do not retry.`,
					type: "warning",
				},
			],
			files: before,
			receipt: { ...plan, deletion: "pending" },
		});
	});

	it("keeps the other copy distinct after an unknown result and a new cleanup command", async () => {
		const { host, session, seed, notices, tui, confirmFirstCopy } = await fixture();
		const first = await seed();
		const second = await seed();
		assert.ok(first.copy.capture);
		const bytes = first.copy.capture.totalBytes;
		const entries = await captureState(second.paths.capture);
		const { menus } = await confirmFirstCopy();
		const ctx = session.extensionRunner.createCommandContext();
		const admission = host.active().admitCaptureCleanup(ctx);
		await captureCleanupCommand("draft", ctx, () => ({
			...admission,
			run: async (id, confirm) => {
				await admission.run(id, confirm);
				throw new Error("Lost reply after removal");
			},
			status: () => Promise.reject(new Error("Receipt unavailable")),
		}));
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				...tui(() => assert.fail("Unexpected approval")),
				select: (_title, options) => {
					menus.push([...options]);
					return Promise.resolve(options.find((row) => row.startsWith("1. ")));
				},
			},
		});
		await session.prompt("/artefacts cleanup");
		const label = `Review · Title · ${bytes} bytes`;
		expect({
			menus,
			notices,
			remaining: await captureState(second.paths.capture),
			first: await sortedEntries(first.paths.capture),
		}).toStrictEqual({
			menus: [[`1. ${label}`, `2. ${label}`], [`2. ${label}`]],
			notices: [
				{
					message: `Removal status unknown · Item 1 · Temporary copy of Title · ${bytes} bytes\nReopen /artefacts cleanup in this session and look for item 1. If it is absent, do not retry.`,
					type: "warning",
				},
			],
			remaining: entries,
			first: ["sealed.json"],
		});
	});

	it("reports pending removal and resumes the stored receipt without another confirmation", async () => {
		const { root, session, seed, notices, tui } = await fixture();
		const { copy, paths } = await seed();
		const before = await captureState(paths.capture);
		const restore = observeCleanupCommit(root, "completeCaptureCleanup", () => {
			throw new Error("Interrupted cleanup completion");
		});
		let confirmations = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				confirmations += 1;
				return Promise.resolve(true);
			}),
		});
		await session.prompt("/artefacts cleanup");
		restore();
		await expect(captureState(paths.capture)).resolves.toStrictEqual({ ...before, entries: ["sealed.json"] });
		const stored = await cleanupReceipt(root, copy.operation);
		const notice = { message: pendingCopy(stored.bytes), type: "warning" };
		expect({ notices, stored }).toStrictEqual({
			notices: [notice],
			stored: { ...stored, deletion: "pending", target: copy.operation },
		});
		await session.prompt("/artefacts cleanup");
		expect({ confirmations, notices, receipt: await cleanupReceipt(root, copy.operation) }).toStrictEqual({
			confirmations: 1,
			notices: [notice, removedCopy(stored.bytes)],
			receipt: { ...stored, deletion: "complete" },
		});
	});

	it("reports the filesystem prerequisite when the capture has no birth time", async () => {
		const { root, target, invoke, notices, paths } = await missingBirthTimeFixture();
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		const plan = await new CaptureCleanup(root).plan({
			operation: { ...target, operationId: newOperationId() },
			target,
		});
		const outcome = await invoke(plan);
		expect({
			outcome,
			notices,
			capture: await captureState(paths.capture),
			entries: operationKeys(root),
		}).toStrictEqual({
			outcome: [{ status: "rejected", reason: new CaptureCleanupBirthTimeUnavailableError(root.path) }],
			notices: [
				{ message: "Capture cleanup requires filesystem birth times for the checked store entries.", type: "error" },
			],
			capture: before,
			entries,
		});
	});

	it("reports pending removal when capture birth times are unavailable during recovery", async () => {
		const { root, target, invoke, notices, paths } = await missingBirthTimeFixture();
		const plan = await interruptDeletion(root, target);
		const before = await captureState(paths.capture);
		const entries = operationKeys(root);
		const pending = { ...plan, deletion: "pending" };
		const outcome = await invoke(plan);
		expect({
			outcome,
			notices,
			capture: await captureState(paths.capture),
			entries: operationKeys(root),
			receipt: await cleanupReceipt(root, pending.target),
		}).toStrictEqual({
			outcome: [
				{
					status: "fulfilled",
					value: { receipt: pending, failure: new CaptureCleanupBirthTimeUnavailableError(root.path) },
				},
			],
			notices: [
				{
					message: [
						pendingCopy(plan.bytes),
						"Capture cleanup requires filesystem birth times for the checked store entries.",
					].join("\n"),
					type: "warning",
				},
			],
			capture: before,
			entries,
			receipt: pending,
		});
	});

	it("recovers the exact cleanup after physical deletion is interrupted before any receipt is shown", async () => {
		const { root, session, seed, notices, tui } = await fixture();
		const { copied, copy, paths } = await seed();
		const branch = session.sessionManager.getBranch();
		const before = await captureState(paths.capture);
		const initialEntries = operationKeys(root);
		const plan = await interruptDeletion(root, copy.operation);
		const payload = join(paths.capture, ".gc", copied.binding.draft.entryFile);
		const draft = await readFile(join(copied.binding.draft.directory, copied.binding.draft.entryFile));
		await expect(readFile(payload)).resolves.toStrictEqual(draft);
		let confirmations = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				confirmations += 1;
				return Promise.resolve(false);
			}),
		});
		await session.prompt("/artefacts cleanup");
		await session.prompt("/artefacts cleanup");
		const receipt = { ...plan, deletion: "complete" };
		await expect(cleanupReceipt(root, copy.operation)).resolves.toStrictEqual(receipt);
		expect({
			confirmations,
			notices,
			capture: await captureState(paths.capture),
			entries: operationKeys(root),
			branch: session.sessionManager.getBranch(),
		}).toStrictEqual({
			confirmations: 0,
			notices: [
				removedCopy(plan.bytes),
				{ message: "No temporary draft copies to remove in this session.", type: "info" },
			],
			capture: { ...before, entries: ["sealed.json"] },
			entries: [...initialEntries, operationKeyDigest(plan.operation)].toSorted(),
			branch,
		});
	});

	it.each([
		{ phase: "planning", acquisition: 2, scenario: "active origin", deletion: "complete", attempts: 3 },
		{ phase: "planning", acquisition: 2, scenario: "revoked origin", deletion: "pending", attempts: 2 },
		{ phase: "planning", acquisition: 2, scenario: "lock release failure", deletion: "pending", attempts: 2 },
		{ phase: "apply", acquisition: 3, scenario: "active origin", deletion: "complete", attempts: 4 },
		{ phase: "apply", acquisition: 3, scenario: "revoked origin", deletion: "pending", attempts: 3 },
		{ phase: "apply", acquisition: 3, scenario: "lock release failure", deletion: "pending", attempts: 3 },
	] as const)(
		"handles a cooperating cleaner's tombstone before $phase with $scenario",
		async ({ acquisition, scenario, deletion, attempts }) => {
			const planning = pauseCleanupTarget(acquisition, scenario === "lock release failure");
			const { root, session, seed, notices, tui } = await fixture({ locks: planning.locks });
			const { copy, paths } = await seed();
			const unrelated = await seed();
			const unrelatedReceipt = { ...(await interruptDeletion(root, unrelated.copy.operation)), deletion: "pending" };
			const unrelatedCapture = await captureState(unrelated.paths.capture);
			const unrelatedPayload = await sortedEntries(join(unrelated.paths.capture, ".gc"));
			const entries = operationKeys(root);
			const before = await captureState(paths.capture);
			let confirmations = 0;
			const origin = {
				...tui(() => {
					confirmations += 1;
					return Promise.resolve(false);
				}),
				select: (_title: string, options: readonly string[]) =>
					Promise.resolve(options.find((row) => row.includes("Review"))),
			};
			await session.bindExtensions({ mode: "tui", uiContext: origin });
			const cleaner = await StoreRoot.open(root.path);
			planning.select(paths.lock);
			const invocation = session.prompt("/artefacts cleanup");
			async function concurrentTombstone() {
				try {
					await Promise.race([
						planning.entered,
						invocation.then(() => assert.fail("Command returned before reaching the target-lock barrier")),
					]);
					await expect(cleaner.locks.probe(paths.lock)).resolves.toBe("free");
					const tombstone = await interruptDeletion(cleaner, copy.operation);
					const afterTombstone = {
						"active origin": undefined,
						"revoked origin": () => {
							session.extensionRunner.setUIContext({ ...origin }, "tui");
						},
						"lock release failure": undefined,
					};
					afterTombstone[scenario]?.();
					return tombstone;
				} finally {
					planning.resume();
					await Promise.all([invocation, cleaner.close()]);
				}
			}
			const plan = await concurrentTombstone();
			const receipt = { ...plan, deletion };
			const expectedCapture = {
				complete: ["sealed.json"],
				pending: [".gc", "sealed.json"],
			}[deletion];
			const expectedNotices = {
				"active origin": [removedCopy(plan.bytes)],
				"revoked origin": [],
				"lock release failure": [{ message: pendingCopy(plan.bytes), type: "warning" }],
			};
			expect({
				attempts: planning.attempts(),
				confirmations,
				notices,
				capture: await captureState(paths.capture),
				entries: operationKeys(root),
				receipt: await cleanupReceipt(root, receipt.target),
				unrelated: {
					capture: await captureState(unrelated.paths.capture),
					payload: await sortedEntries(join(unrelated.paths.capture, ".gc")),
					receipt: await cleanupReceipt(root, unrelatedReceipt.target),
				},
			}).toStrictEqual({
				attempts,
				confirmations: 0,
				notices: expectedNotices[scenario],
				capture: { ...before, entries: expectedCapture },
				entries: [...entries, operationKeyDigest(plan.operation)].toSorted(),
				receipt,
				unrelated: {
					capture: unrelatedCapture,
					payload: unrelatedPayload,
					receipt: unrelatedReceipt,
				},
			});
		},
	);

	it.each([
		{ phase: "planning", acquisition: 2, conflictReason: "target" },
		{ phase: "apply", acquisition: 3, conflictReason: "competing-target" },
	] as const)(
		"preserves the typed $phase conflict and separate recovery failure",
		async ({ phase, acquisition, conflictReason }) => {
			const recoveryFailure = new Error("Synthetic recovery lock acquisition failure");
			const paused = pauseCleanupTarget(acquisition, false, () => {
				throw recoveryFailure;
			});
			const { root, host, session, seed, tui } = await fixture({ locks: paused.locks });
			const { copy, paths } = await seed();
			await session.bindExtensions({ mode: "tui", uiContext: tui(() => Promise.resolve(false)) });
			const admission = host.active().admitCaptureCleanup(session.extensionRunner.createCommandContext());
			const cleaner = await StoreRoot.open(root.path);
			paused.select(paths.lock);
			const invocation = admission.run(copy.operation.operationId, () =>
				assert.fail("Recovery must not ask for approval"),
			);
			const finished = Promise.allSettled([invocation]);
			try {
				await Promise.race([
					paused.entered,
					finished.then(() => assert.fail(`Command returned before reaching the ${phase} barrier`)),
				]);
				await expect(cleaner.locks.probe(paths.lock)).resolves.toBe("free");
				const plan = await interruptDeletion(cleaner, copy.operation);
				const pending = await captureState(paths.capture);
				const entries = operationKeys(root);
				paused.resume();
				const [outcome] = await finished;
				assert.ok(outcome?.status === "rejected");
				const reason: unknown = outcome.reason;
				assert.ok(reason instanceof AggregateError);
				const errors: readonly unknown[] = reason.errors;
				const [conflict, recovery] = errors;
				assert.ok(conflict instanceof CaptureCleanupConflictError);
				expect(conflict.reason).toBe(conflictReason);
				expect(recovery).toBe(recoveryFailure);
				expect(reason.cause).toBe(recoveryFailure);
				expect({
					attempts: paused.attempts(),
					errors,
					capture: await captureState(paths.capture),
					entries: operationKeys(root),
					receipt: await cleanupReceipt(root, plan.target),
				}).toStrictEqual({
					attempts: acquisition + 1,
					errors: [new CaptureCleanupConflictError(conflictReason), recoveryFailure],
					capture: pending,
					entries,
					receipt: { ...plan, deletion: "pending" },
				});
			} finally {
				paused.resume();
				await Promise.all([finished, cleaner.close()]);
			}
		},
	);

	it.each([
		{ phase: "fresh apply", payloadSlot: "files", prompts: 1 },
		{ phase: "replay", payloadSlot: ".gc", prompts: 0, prepare: interruptDeletion },
	] as const)("stops payload deletion after UI revocation on $phase", async ({ payloadSlot, prompts, prepare }) => {
		const barrier = pendingCleanupBarrier();
		const { root, host, session, seed, notices, tui } = await fixture({ locks: barrier.locks });
		const { copy, copied, paths } = await seed();
		const initialEntries = operationKeys(root);
		const branch = session.sessionManager.getBranch();
		let plan: CaptureCleanupPlan | undefined = await prepare?.(root, copy.operation);
		const before = await captureState(paths.capture);
		const payloadPath = join(paths.capture, payloadSlot);
		const payload = async () => {
			const entries = await readdir(payloadPath, { recursive: true });
			return {
				entries: entries.toSorted(),
				entry: await readFile(join(payloadPath, copied.binding.draft.entryFile)),
				asset: await readFile(join(payloadPath, "assets", "binary.bin")),
			};
		};
		const beforePayload = await payload();
		let confirmations = 0;
		const origin = tui(() => {
			confirmations += 1;
			return Promise.resolve(true);
		});
		await session.bindExtensions({ mode: "tui", uiContext: origin });
		const ctx = session.extensionRunner.createCommandContext();
		const admission = host.active().admitCaptureCleanup(ctx);
		const replacement = tui(() => assert.fail("Replay must not ask for approval"));
		barrier.watch(root, () => {
			session.extensionRunner.setUIContext(replacement, "tui");
		});
		const outcomes: (CaptureCleanupOutcome | undefined)[] = [];
		await captureCleanupCommand("draft", ctx, () => ({
			...admission,
			run: async (id, confirm) => {
				const outcome = await admission.run(id, (proposal) => {
					plan = proposal;
					return confirm(proposal);
				});
				outcomes.push(outcome);
				return outcome;
			},
		}));
		assert.ok(plan);
		const pending = { ...plan, deletion: "pending" };
		const key = operationKeyDigest(plan.operation);
		expect({
			observed: barrier.observed,
			aborted: admission.signal.aborted,
			confirmations,
			outcomes,
			notices,
			capture: await captureState(paths.capture),
			entries: operationKeys(root),
			receipt: await cleanupReceipt(root, pending.target),
		}).toStrictEqual({
			observed: [createEvidence(root, plan.operation)],
			aborted: false,
			confirmations: prompts,
			outcomes: [{ receipt: pending, failure: new AuthoringAdmissionError("stale_runtime") }],
			notices: [],
			capture: before,
			entries: [...initialEntries, key].toSorted(),
			receipt: pending,
		});
		await expect(payload()).resolves.toStrictEqual(beforePayload);

		await session.prompt("/artefacts cleanup");
		const complete = { ...pending, deletion: "complete" };
		expect({
			notices,
			capture: await captureState(paths.capture),
			entries: operationKeys(root),
			receipt: await cleanupReceipt(root, complete.target),
			branch: session.sessionManager.getBranch(),
		}).toStrictEqual({
			notices: [removedCopy(complete.bytes)],
			capture: { ...before, entries: ["sealed.json"] },
			entries: [...initialEntries, key].toSorted(),
			receipt: complete,
			branch,
		});
	});

	it.each(["foreign session", "tool consumer"] as const)("cannot resume a pending cleanup for a %s", async (scope) => {
		const { root, session, seed, notices, tui } = await fixture();
		const { copy, paths } = await seed(scope);
		const plan = await interruptDeletion(root, copy.operation);
		const entries = operationKeys(root);
		const before = await captureState(paths.capture);
		let confirmations = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				confirmations += 1;
				return Promise.resolve(true);
			}),
		});
		await session.prompt("/artefacts cleanup");
		expect({
			confirmations,
			notices,
			capture: await captureState(paths.capture),
			entries: operationKeys(root),
			receipt: await cleanupReceipt(root, plan.target),
		}).toStrictEqual({
			confirmations: 0,
			notices: [{ message: "No temporary draft copies to remove in this session.", type: "info" }],
			capture: before,
			entries,
			receipt: { ...plan, deletion: "pending" },
		});
	});

	it.each([
		{ title: "decline", confirmations: 1 },
		{ title: "foreign session", scope: "foreign session", confirmations: 0 },
		{ title: "tool consumer", scope: "tool consumer", confirmations: 0 },
		{
			title: "scope override",
			command: '/artefacts cleanup capture {"sessionId":"foreign-session"}',
			confirmations: 0,
		},
	] as const)(
		"does not retire the capture on $title",
		async ({ scope, command = "/artefacts cleanup", confirmations: expected }) => {
			const { root, session, seed, tui } = await fixture();
			const { paths } = await seed(scope);
			const entries = operationKeys(root);
			const before = await captureState(paths.capture);
			let confirmations = 0;
			await session.bindExtensions({
				mode: "tui",
				uiContext: tui(() => {
					confirmations += 1;
					return Promise.resolve(false);
				}),
			});
			await session.prompt(command);
			expect({
				confirmations,
				operations: operationKeys(root),
				capture: await captureState(paths.capture),
			}).toStrictEqual({ confirmations: expected, operations: entries, capture: before });
		},
	);

	it.each(["json", "rpc", "print"] as const)("rejects cleanup in %s mode", async (mode) => {
		const { root, session, seed } = await fixture();
		const { paths } = await seed();
		const operations = operationKeys(root);
		const capture = await captureState(paths.capture);
		const errors: unknown[] = [];
		const branch = session.sessionManager.getBranch();
		await session.bindExtensions({
			mode,
			onError: (error) => {
				errors.push(error);
			},
		});
		await session.prompt("/artefacts cleanup");
		expect({
			operations: operationKeys(root),
			capture: await captureState(paths.capture),
			branch: session.sessionManager.getBranch(),
			errors,
		}).toStrictEqual({
			operations,
			capture,
			branch,
			errors: [
				{
					extensionPath: "command:artefacts",
					event: "command",
					error: "/artefacts cleanup requires the native TUI.",
				},
			],
		});
	});

	it("does not offer cleanup for a published-source COPY in the same scope", async () => {
		const { root, host, session, notices, tui } = await fixture();
		const { first } = await attachmentSource(root);
		const copyOperationId = newOperationId();
		await host
			.active()
			.connect(UNPUBLISHED_INHERITANCE_CONSUMER)
			.attach({ mode: "copy", ref: first.version.ref, feedback: "consumer" }, { operationId: copyOperationId });
		const entries = operationKeys(root);
		let prompts = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				prompts += 1;
				return Promise.resolve(true);
			}),
		});
		await session.prompt("/artefacts cleanup");
		expect({ prompts, entries: operationKeys(root), notices }).toStrictEqual({
			prompts: 0,
			entries,
			notices: [{ message: "No temporary draft copies to remove in this session.", type: "info" }],
		});
	});

	it.each(revocations)("does not tombstone if Pi $title at the SQLite commit", async ({ revoke }) => {
		const value = await fixture();
		const { root, session, seed, notices, tui } = value;
		const revoked: { drained?: Promise<void> } = {};
		const { paths } = await seed();
		const entries = operationKeys(root);
		const before = await captureState(paths.capture);
		const origin = tui(() => Promise.resolve(true));
		observeCleanupCommit(root, "installCaptureCleanup", () => {
			revoked.drained = revoke(value, () => {
				session.extensionRunner.setUIContext({ ...origin }, "tui");
			});
		});
		await session.bindExtensions({ mode: "tui", uiContext: origin });
		await session.prompt("/artefacts cleanup");
		expect({
			notices,
			entries: operationKeys(root),
			capture: await captureState(paths.capture),
		}).toStrictEqual({
			notices: [],
			entries,
			capture: before,
		});
		assert.ok(revoked.drained);
		await revoked.drained;
	});
});
