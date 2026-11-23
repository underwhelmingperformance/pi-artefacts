import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext, InteractiveModeOptions } from "@earendil-works/pi-coding-agent";
import { isKittyProtocolActive, setKittyProtocolActive } from "@earendil-works/pi-tui";
import type { KeybindingsConfig } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { decodeCaptureCleanupRecord } from "../../src/domain/capture-cleanup.ts";
import type { CaptureCleanupPlan } from "../../src/domain/capture-cleanup.ts";
import { publicationFields } from "../../src/domain/publication.ts";
import { parseOperationKey } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { UNPUBLISHED_INHERITANCE_CONSUMER } from "../../src/pi/binding-inheritance.ts";
import { captureCleanupCommand } from "../../src/pi/capture-cleanup-command.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import type { AuthoringOptions } from "../../src/service/authoring-service.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { CaptureCleanupBirthTimeUnavailableError } from "../../src/storage/capture-cleanup-birth-time.ts";
import { nodeCaptureCleanupTreeIo } from "../../src/storage/capture-cleanup-tree.ts";
import { CaptureCleanup, CaptureCleanupConflictError } from "../../src/storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../../src/storage/capture-cleanup.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import {
	DEFAULT_PUBLICATION_OPERATION_LIMITS,
	isCaptureCleanupStagingName,
	isCopyAttachment,
	PublicationNamespace,
	PublicationOperationLimitError,
} from "../../src/storage/publication-namespace.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftCopyGate, draftCopySource } from "../storage/draft-copy-fixtures.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

const altKeyLabel = process.platform === "darwin" ? "option" : "alt";
const fixtures: Awaited<ReturnType<typeof authoringRuntimeFixture>>[] = [];
type PiDialogFactory = Parameters<ExtensionUIContext["custom"]>[0];
type PiDialogHost = readonly [
	Parameters<PiDialogFactory>[0],
	Parameters<PiDialogFactory>[1],
	Parameters<PiDialogFactory>[2],
];
const dialogHost: { value?: PiDialogHost; close?: () => Promise<void> } = {};

async function fixture(
	createOptions?: Pick<AuthoringOptions, "operationLimits" | "recordIo">,
	store?: { readonly name?: string; readonly locks?: KernelLockProvider },
) {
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
				...(createOptions === undefined ? {} : { createOptions }),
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
		const copy = await new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS).read(operation);
		assert.ok(copy && isCopyAttachment(copy));
		const paths = root.operationPaths(operation);
		const command = (extra?: { readonly sessionId: string }) =>
			`/artefacts cleanup capture ${JSON.stringify({ copyOperationId: operation.operationId, ...extra })}`;
		return { copied, copy, paths, command };
	};
	const tui = (confirm: ExtensionUIContext["confirm"]): ExtensionUIContext => ({
		...ui,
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
				const keep = lines.indexOf("> Keep capture");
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
	return { root, host, session, notices, seed, tui };
}

function noEffect() {}

function captureTerminal(columns: number, rows: number, kittyProtocolActive = false) {
	const handlers: { input?: (data: string) => void; write?: (frame: string) => void } = {};
	const terminal: NonNullable<InteractiveModeOptions["terminal"]> = {
		columns,
		rows,
		kittyProtocolActive,
		start: (input) => {
			handlers.input = input;
		},
		stop: noEffect,
		drainInput: () => Promise.resolve(),
		write: (data) => {
			handlers.write?.(data);
		},
		moveBy: noEffect,
		hideCursor: noEffect,
		showCursor: noEffect,
		clearLine: noEffect,
		clearFromCursor: noEffect,
		clearScreen: noEffect,
		setTitle: noEffect,
		setProgress: noEffect,
		setProgramStatus: noEffect,
	};
	return {
		terminal,
		input: (data: string) => {
			assert.ok(handlers.input);
			handlers.input(data);
		},
		frame: (match: (frame: string) => boolean, options?: { readonly raw?: boolean }) => {
			const seen = Promise.withResolvers<string>();
			handlers.write = (data) => {
				const frame = options?.raw === true ? data : stripVTControlCharacters(data.replaceAll(/\[\d+;\d+H/gu, "$&\n"));
				if (match(frame)) {
					delete handlers.write;
					seen.resolve(frame);
				}
			};
			return seen.promise;
		},
	};
}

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

async function cleanupReceipt(root: StoreRoot, receipt: unknown) {
	const fields = publicationFields(receipt, [
		"operation",
		"target",
		"root",
		"bytes",
		"captureDigest",
		"digest",
		"deletion",
	]);
	const stored = await new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS).read(
		parseOperationKey(fields.get("operation")),
	);
	assert.ok(stored?.kind === "capture-cleanup");
	const { operation, target, root: store, bytes, captureDigest, digest, deletion } = stored;
	return { operation, target, root: store, bytes, captureDigest, digest, deletion };
}

function failFirstCleanupCompletion(): AtomicFileIo {
	let failed = false;
	return {
		...nodeAtomicFileIo,
		open: (path, flags, mode) => {
			if (!failed && (flags & constants.O_WRONLY) !== 0 && path.endsWith(".cleanup")) {
				failed = true;
				return Promise.reject(new Error("Synthetic completion write failure"));
			}
			return nodeAtomicFileIo.open(path, flags, mode);
		},
	};
}

function cleanupCompletionPreflight() {
	const effects: { beforeOpen?: (path: string) => Promise<void> } = {};
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			if ((flags & constants.O_RDWR) !== 0 && (flags & constants.O_CREAT) === 0 && path.endsWith(".cleanup")) {
				await effects.beforeOpen?.(path);
			}
			return nodeAtomicFileIo.open(path, flags, mode);
		},
	};
	return Object.assign(effects, { io });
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

async function cleanupStageBirthTimeFailure(
	stage: "intent" | "completion",
	failures: {
		readonly closeFailure?: Readonly<Error> | undefined;
		readonly releaseFailure?: Readonly<Error> | undefined;
	} = {},
) {
	const { closeFailure, releaseFailure } = failures;
	const refused: { failure?: CaptureCleanupBirthTimeUnavailableError } = {};
	const recordIo: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if (
				refused.failure ||
				(flags & constants.O_WRONLY) === 0 ||
				!isCaptureCleanupStagingName(basename(path)) ||
				path.endsWith(".cleanup") !== (stage === "completion")
			) {
				return handle;
			}
			return {
				...handle,
				statBigInt: () => {
					refused.failure = new CaptureCleanupBirthTimeUnavailableError(path);
					return Promise.reject(refused.failure);
				},
				close: async () => {
					await handle.close();
					if (closeFailure) {
						throw errorCause(closeFailure);
					}
				},
			};
		},
		unlink: (path) =>
			refused.failure && releaseFailure && path.endsWith(".cleanup")
				? Promise.reject(releaseFailure)
				: nodeAtomicFileIo.unlink(path),
	};
	const { root, host, session, seed, notices, tui } = await fixture({ recordIo });
	const { copy, paths, command } = await seed();
	const unrelated = await seed();
	const unrelatedPlan = await interruptDeletion(root, unrelated.copy.operation);
	const unrelatedState = async () => ({
		capture: await captureState(unrelated.paths.capture),
		payload: await sortedEntries(join(unrelated.paths.capture, ".gc")),
		record: await readFile(root.operationPaths(unrelatedPlan.operation).record),
	});
	const unrelatedBefore = await unrelatedState();
	const review = { confirmations: 0 };
	await session.bindExtensions({
		mode: "tui",
		uiContext: tui(() => {
			review.confirmations += 1;
			return Promise.resolve(true);
		}),
	});
	const invoke = async () => {
		const ctx = session.extensionRunner.createCommandContext();
		const admission = host.active().admitCaptureCleanup(ctx);
		const run = vi.fn<typeof admission.run>(admission.run);
		await captureCleanupCommand(JSON.stringify({ copyOperationId: copy.operation.operationId }), ctx, () => ({
			...admission,
			run,
		}));
		const [invocation] = run.mock.results;
		assert.ok(invocation?.type === "return" && refused.failure !== undefined);
		return { outcome: await Promise.allSettled([invocation.value]), refusedBirthTime: refused.failure };
	};
	return { root, session, notices, copy, paths, command, invoke, review, unrelatedBefore, unrelatedState };
}

function atomicBirthTimeCause(error: unknown, refusedBirthTime: Readonly<Error>, closeFailure?: Readonly<Error>) {
	assert.ok(error instanceof AtomicFileError);
	assert.equal(error.kind, "io");
	if (!closeFailure) {
		assert.equal(error.cause, refusedBirthTime);
		return;
	}
	const aggregate: unknown = error.cause;
	assert.ok(aggregate instanceof AggregateError);
	const errors: readonly unknown[] = aggregate.errors;
	const [primary, secondary] = errors;
	assert.ok(primary instanceof AtomicFileError);
	assert.equal(primary.kind, "io");
	assert.equal(primary.cause, refusedBirthTime);
	assert.equal(secondary, closeFailure);
	assert.equal(errors.length, 2);
}

function intentFailure(error: unknown, releaseFailure?: Readonly<Error>) {
	if (!releaseFailure) {
		return { primary: error, reserveEntries: [] };
	}
	assert.ok(error instanceof AggregateError);
	const errors: readonly unknown[] = error.errors;
	const [primary, secondary] = errors;
	assert.ok(primary instanceof AtomicFileError);
	assert.equal(error.cause, primary);
	assert.equal(secondary, releaseFailure);
	assert.equal(errors.length, 2);
	return { primary, reserveEntries: [`${basename(primary.path, ".json")}.cleanup`] };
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

function intentStageClose() {
	const effects: { onClose?: (path: string) => void } = {};
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			const onClose =
				(flags & constants.O_WRONLY) !== 0 && isCaptureCleanupStagingName(basename(path)) ? effects.onClose : undefined;
			return {
				...handle,
				close: async () => {
					await handle.close();
					onClose?.(path);
				},
			};
		},
	};
	return Object.assign(effects, { io });
}

function strandCleanupIntent(): AtomicFileIo {
	const stage = intentStageClose();
	let intent: string | undefined = undefined;
	stage.onClose = (path) => {
		if (intent === undefined) {
			intent = path;
			throw new Error("Synthetic interruption after writing the intent and before rename");
		}
	};
	return {
		...stage.io,
		unlink: (path) =>
			path === intent
				? Promise.reject(new Error("Synthetic interruption of intent rollback"))
				: nodeAtomicFileIo.unlink(path),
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
	const { paths, command } = await seed();
	const snapshot = async () => ({
		capture: await captureState(paths.capture),
		entries: await sortedEntries(root.paths.operations),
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
		const first = screen.frame((text) => text.includes("> Keep capture"));
		const invocation = session.prompt(command());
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

	it("confirms exact plan evidence without locks and reports the exact receipt for the originating COPY", async () => {
		const { root, session, seed, notices, tui } = await fixture();
		const { paths, copy, copied, command } = await seed();
		const before = await captureState(paths.capture);
		const journal = await readFile(paths.record);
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
		await session.prompt(command());
		expect(notices).toHaveLength(1);
		const [notice] = notices;
		assert.ok(notice?.type === "info");
		const receipt: unknown = JSON.parse(notice.message);
		const stored = await cleanupReceipt(root, receipt);
		const { operation, target, digest, deletion } = stored;
		expect(operation.operationId).toMatch(
			/^operation_[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
		);
		expect(receipt).toStrictEqual(stored);
		expect({
			cleanupScope: { ...operation, operationId: copy.operation.operationId },
			target,
			deletion,
			confirmations,
			capture: await captureState(paths.capture),
			journal: await readFile(paths.record),
			draft: await readFile(draftPath),
			branch: session.sessionManager.getBranch(),
		}).toStrictEqual({
			cleanupScope: copy.operation,
			target: copy.operation,
			deletion: "complete",
			confirmations: [
				{
					title: "Delete retired draft COPY capture?",
					message: [
						`Store: ${JSON.stringify(root.path)} (${root.identity.storageId})`,
						`COPY: ${copy.operation.operationId}`,
						`Payload bytes: ${copy.capture?.totalBytes}`,
						`Plan digest: ${digest}`,
					].join("\n"),
				},
			],
			capture: { ...before, entries: ["sealed.json"] },
			journal,
			draft,
			branch,
		});
	});

	it("reviews wrapped evidence in released Pi before a deliberate Delete, with Keep as the default", async () => {
		const { root, host, session, seed } = await fixture(undefined, { name: "store  with spaces" });
		const { copy, paths, command } = await seed();
		const before = await captureState(paths.capture);
		const entries = await sortedEntries(root.paths.operations);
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
					confirm: (...args) => {
						const result = released.confirm(...args);
						sendEarlyKeys();
						return result;
					},
					custom: (factory, options) =>
						released.custom(factory, {
							...options,
							onHandle: (handle) => {
								options?.onHandle?.(handle);
								sendEarlyKeys();
							},
						}),
				},
			});
			const start = () => {
				const first = screen.frame((frame) => frame.includes("More evidence (1/"));
				const invocation = session.prompt(command());
				return { invocation, first };
			};
			const keep = start();
			try {
				await expect(reviewFrame(keep.first, keep.invocation)).resolves.toContain("> Keep capture");
			} finally {
				screen.input("\r");
				await keep.invocation;
			}
			expect({
				capture: await captureState(paths.capture),
				entries: await sortedEntries(root.paths.operations),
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
				frames.push(await advancePage("  Delete capture"));
				const displayed = frames
					.flatMap((frame) => frame.split("\n"))
					.map((line) => line.trim())
					.filter((line) => !/^(?:[> ]*Keep capture|More evidence|Delete (?:capture|retired)|↑)/u.test(line))
					.join("")
					.replaceAll(/\s/gu, "");
				expect(displayed).toContain(String.raw`\u0020\u0020with\u0020spaces`);
				expect(displayed).toContain("Plandigest:");
				const selected = screen.frame((frame) => frame.includes("> Delete capture"));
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
			const operations = await sortedEntries(root.paths.operations);
			const added = operations.find((name) => !entries.includes(name));
			assert.ok(added !== undefined);
			const stored = await new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS).readName(added);
			expect(stored).toMatchObject({
				kind: "capture-cleanup",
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
		const { paths, command } = await seed();
		const snapshot = async () => ({
			capture: await captureState(paths.capture),
			entries: await sortedEntries(root.paths.operations),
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
			const first = screen.frame((frame) => frame.includes("> Keep capture"));
			const invocation = session.prompt(command());
			try {
				await reviewFrame(first, invocation);
				const tui = await renderer.promise;
				const selected = screen.frame((frame) => frame.includes("> Delete capture"));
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
		const { paths, command } = await seed();
		const before = await captureState(paths.capture);
		const entries = await sortedEntries(root.paths.operations);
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
			const first = screen.frame((frame) => frame.includes("> Keep capture"));
			const invocation = session.prompt(command());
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
				entries: await sortedEntries(root.paths.operations),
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
		const { copy, paths, command } = await seed();
		const before = await captureState(paths.capture);
		const entries = await sortedEntries(root.paths.operations);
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
			const first = screen.frame((frame) => frame.includes("> Keep capture"));
			const invocation = session.prompt(command());
			try {
				const review = await reviewFrame(first, invocation);
				expect(review).toContain(`COPY: ${copy.operation.operationId}`);
				expect(review).toContain("Plan digest:");
				const selected = screen.frame((frame) => frame.includes("> Delete capture"));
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
					entries: await sortedEntries(root.paths.operations),
				}).toStrictEqual({ responses: [[], [], []], capture: before, entries });
				screen.input(test.input);
				expect(responses).toStrictEqual([test.choice === "delete"]);
			} finally {
				screen.input("\u001B");
				await invocation;
			}
			const operations = await sortedEntries(root.paths.operations);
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
			notices: [["Capture kept: no usable Keep key in fullscreen Pi.", "warning"]],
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
			notices: [["Capture kept: no usable Keep key in fullscreen Pi.", "warning"]],
		},
		{
			description: "the legacy Escape byte is intercepted and no cancel is configured",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "ctrl+[", "tui.select.cancel": [] },
			notices: [["Capture kept: no usable Keep key in fullscreen Pi.", "warning"]],
		},
		{
			description: "Escape is intercepted and only an overlong cancel key is configured",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": "ctrl+shift+alt+super+backspace" },
			notices: [["Capture kept: no usable Keep key in fullscreen Pi.", "warning"]],
		},
		{
			description: "the remaining configured Keep chord has no proven legacy input",
			tuiMode: "fullscreen",
			overrides: { "tui.altScreen.search": "escape", "tui.select.cancel": "super+x" },
			notices: [["Capture kept: no usable Keep key in fullscreen Pi.", "warning"]],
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
			const { paths, command } = await seed();
			const before = await captureState(paths.capture);
			const entries = await sortedEntries(root.paths.operations);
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
				const invocation = session.prompt(command());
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
					entries: await sortedEntries(root.paths.operations),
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
			readonly movements?: readonly (readonly [input: string, choice: "Keep" | "Delete"])[];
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
			movements: [["\u001BOB", "Delete"]],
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
			movements: [["\u001BOB", "Delete"]],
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
			movements: [["\u001BOB", "Delete"]] as const,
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
			movements: [["\u001BOB", "Delete"]] as const,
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
			movements: [["\u001BOB", "Delete"]],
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
			movements: [["\u001BOB", "Delete"]],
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
			movements: [["\u001BOB", "Delete"]],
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
				["\u001BOB", "Delete"],
				["\u001BOA", "Keep"],
				["\u001BOB", "Delete"],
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
				["s", "Delete"],
				["\u001BOB", "Keep"],
				["s", "Delete"],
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
				[`\u001B[${suffix}`, "Delete"],
				["\u001BOB", "Keep"],
				[`\u001BO${suffix}`, "Delete"],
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
			movements: [["\u001BOB", "Delete"]],
			preflight: [],
			input: "\r",
			responses: [true],
			help: "↓ down · enter select · Esc keep",
			choice: "delete",
		},
		{
			binding: "a modified Return distinct from another Enter modifier",
			overrides: { "tui.select.cancel": "ctrl+enter", "tui.select.confirm": "shift+return" },
			movements: [["\u001BOB", "Delete"]],
			input: "\u001B[13;2u",
			responses: [true],
			help: "↑/↓ move · shift+return select · Esc keep",
			choice: "delete",
		},
		{
			binding: "Up configured to move down instead of up",
			overrides: { "tui.select.up": "w", "tui.select.down": "up", "tui.select.confirm": "y" },
			movements: [
				["\u001BOA", "Delete"],
				["w", "Keep"],
				["\u001BOB", "Delete"],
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
				["s", "Delete"],
				["\r", "Delete"],
				["\u001BOB", "Delete"],
				["\u001BOA", "Keep"],
				["s", "Delete"],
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
		const { paths, command } = await seed();
		const before = await captureState(paths.capture);
		const entries = await sortedEntries(root.paths.operations);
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
			const first = screen.frame((frame) => frame.includes("> Keep capture"));
			const invocation = session.prompt(command());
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
						.find((line) => /> (?:Keep|Delete) capture/u.test(line))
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
					deleteOffered: review.includes("  Delete capture"),
					paintedChoices,
					beforeConfirmation,
					responses: [...responses],
				}).toStrictEqual({
					help: test.help,
					deleteOffered: test.choice === "delete",
					paintedChoices: movements.map(([, choice]) => `> ${choice} capture`),
					beforeConfirmation: [],
					responses: test.responses,
				});
			} finally {
				screen.input("\u001B");
				await invocation;
			}
			const operations = await sortedEntries(root.paths.operations);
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
		const { paths, command } = await seed();
		const before = await captureState(paths.capture);
		const entries = await sortedEntries(root.paths.operations);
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
			const invocation = session.prompt(command());
			try {
				const firstPage = await reviewFrame(first, invocation);
				const tui = await renderer.promise;
				const repaint = () => {
					const next = screen.frame(() => true);
					tui.renderNow(true);
					return next;
				};
				const pageCount = Number(/More evidence \(1\/(?<count>\d+)\)/u.exec(firstPage)?.groups?.["count"]);
				const digestPage = pageCount - 1;
				for (let page = 2; page < digestPage; page += 1) {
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
				const pageLabel = `More evidence (${digestPage}/${pageCount})`;
				const covered = await repaint();
				const digestPrefix = /^[\da-f]{29}(?= Copied!)/mu.exec(covered)?.[0];
				assert.ok(digestPrefix !== undefined);
				assert.ok(covered.includes(pageLabel));
				screen.input("\u001B[B");
				await expect(repaint()).resolves.toContain(pageLabel);

				vi.advanceTimersByTime(flashDuration);
				const clear = await repaint();
				const digest = /^[\da-f]{38}$/mu.exec(clear)?.[0];
				expect(digest?.slice(0, 29)).toBe(digestPrefix);
				screen.input("\u001B[B");
				assert.match(await repaint(), /  Delete capture/u);

				for (const message of ["Copied!", "Copied!", "Copied!", "Copy failed: clipboard unavailable"]) {
					tui.flash(message, flashDuration);
				}
				screen.input("\u001B[B");
				const coveredSelection = await repaint();
				assert.match(coveredSelection, /^  Keep capture/mu);
				assert.ok(coveredSelection.includes("Copy failed: clipboard unavailable"));
				assert.ok(!coveredSelection.includes("> Delete capture"));
				screen.input("\r");
				vi.advanceTimersByTime(flashDuration);
				await expect(repaint()).resolves.toContain("> Delete capture");
				expect({
					capture: await captureState(paths.capture),
					entries: await sortedEntries(root.paths.operations),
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
				blocked: refusal.includes("Capture review blocked"),
				reason: refusal.includes("Inline images block safe review."),
				retry: refusal.includes("without inline images."),
				keep: refusal.includes("> Keep capture"),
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
				const selected = screen.frame((text) => text.includes("> Delete capture"));
				screen.input("\u001B[B");
				await reviewFrame(selected, invocation);
				released.setFooter(() => ({ render: () => [graphic], invalidate: noEffect }));
				const painted = await repaint();
				const aboveGraphic = stripVTControlCharacters(painted.slice(0, painted.indexOf(graphic)));
				expect(aboveGraphic).toContain("> Delete capture");
				expect(aboveGraphic).toContain("Esc keep");
				screen.input("\r");
				const blocked = await repaint();
				const refusal = stripVTControlCharacters(blocked.replace(graphic, ""));
				screen.input("\u001B[B");
				expect({
					blocked: refusal.includes("Capture review blocked"),
					explanation: refusal.includes("Inline images block safe review. Retry without inline images."),
					keep: refusal.includes("> Keep capture"),
					delete: refusal.includes("Delete capture"),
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
	])("displays the exact store safely in confirmation and receipt: $display", async ({ name, display }) => {
		const { root, session, seed, notices, tui } = await fixture(undefined, { name });
		const { copy, paths, command } = await seed();
		const original = await captureState(paths.capture);
		const entries = await sortedEntries(root.paths.operations);
		const messages: string[] = [];
		const renderedRoot = `${JSON.stringify(dirname(root.path)).slice(0, -1)}/${display}"`;
		let approve = false;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui((_title, message) => {
				messages.push(message);
				return Promise.resolve(approve);
			}),
		});

		await session.prompt(command());
		expect({
			notices,
			capture: await captureState(paths.capture),
			operations: await sortedEntries(root.paths.operations),
		}).toStrictEqual({ notices: [], capture: original, operations: entries });
		approve = true;
		await session.prompt(command());

		expect(notices).toHaveLength(1);
		const [notice] = notices;
		assert.ok(notice?.type === "info");
		const receipt: unknown = JSON.parse(notice.message);
		const stored = await cleanupReceipt(root, receipt);
		const expectedPrompt = [
			`Store: ${renderedRoot} (${root.identity.storageId})`,
			`COPY: ${copy.operation.operationId}`,
			`Payload bytes: ${stored.bytes}`,
			`Plan digest: ${stored.digest}`,
		].join("\n");
		expect({
			messages,
			renderedReceiptRoot: notice.message.split("\n").find((line) => line.startsWith('  "root": ')),
			root: stored.root,
			receipt,
			capture: await captureState(paths.capture),
		}).toStrictEqual({
			messages: [expectedPrompt, expectedPrompt],
			renderedReceiptRoot: `  "root": ${renderedRoot},`,
			root: join(dirname(root.path), name),
			receipt: { ...stored, target: copy.operation, deletion: "complete" },
			capture: { ...original, entries: ["sealed.json"] },
		});
	});

	it.each([
		{ path: "/stores/caf\u00E9", spelling: String.raw`"/stores/caf\u00e9"` },
		{ path: "/stores/cafe\u0301", spelling: String.raw`"/stores/cafe\u0301"` },
	])("shows the exact JSON code units in $spelling without opening that path", async ({ path, spelling }) => {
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
		await captureCleanupCommand(
			JSON.stringify({ copyOperationId: target.operationId }),
			session.extensionRunner.createCommandContext(),
			() => ({
				signal: new AbortController().signal,
				requireOrigin: noEffect,
				run: async (_id, confirm) => {
					await expect(confirm(plan)).resolves.toBe(plan.digest);
					return { receipt };
				},
			}),
		);
		expect(messages).toStrictEqual([
			[
				`Store: ${spelling} (${target.storageId})`,
				`COPY: ${target.operationId}`,
				`Payload bytes: ${plan.bytes}`,
				`Plan digest: ${plan.digest}`,
			].join("\n"),
		]);
		expect(notices).toStrictEqual([
			{ message: JSON.stringify(receipt, undefined, 2).replace(JSON.stringify(path), () => spelling), type: "info" },
		]);
	});

	it("reports the operation slot limit without changing the full namespace or the capture", async () => {
		const { root, session, seed, notices, tui } = await fixture({
			// Source CREATE and retired COPY already account for four slots, plus the shared staging slot.
			operationLimits: { ...DEFAULT_PUBLICATION_OPERATION_LIMITS, entries: 5 },
		});
		const { paths, copied, command } = await seed();
		const snapshot = async () => {
			const entries = await sortedEntries(root.paths.operations);
			return {
				entries,
				journals: await Promise.all(
					entries.filter((name) => name.endsWith(".json")).map((name) => readFile(join(root.paths.operations, name))),
				),
				capture: await captureState(paths.capture),
				entry: await readFile(join(paths.capture, "files", copied.binding.draft.entryFile)),
			};
		};
		const before = await snapshot();
		expect(before.journals).toHaveLength(2);
		let confirmations = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				confirmations += 1;
				return Promise.resolve(true);
			}),
		});
		await session.prompt(command());
		expect({ confirmations, state: await snapshot(), notices }).toStrictEqual({
			confirmations: 1,
			state: before,
			notices: [
				{
					message:
						"The store's operation slot limit (5) leaves no room for capture cleanup. Ask the host operator to increase the configured limit.",
					type: "error",
				},
			],
		});
	});

	it("reports the operation slot limit when recovery reopens an over-limit store", async () => {
		const operationLimits = { ...DEFAULT_PUBLICATION_OPERATION_LIMITS };
		const { root, host, session, seed, notices, tui } = await fixture({ operationLimits });
		const { copy, paths, copied, command } = await seed();
		await seed();
		const snapshot = async () => ({
			entries: await sortedEntries(root.paths.operations),
			journal: await readFile(paths.record),
			capture: await captureState(paths.capture),
			entry: await readFile(join(paths.capture, "files", copied.binding.draft.entryFile)),
		});
		const before = await snapshot();
		const previousRuntime = host.active();
		operationLimits.entries = 3;
		expect(before.entries.length).toBeGreaterThan(operationLimits.entries);
		await session.reload();
		expect(host.active()).not.toBe(previousRuntime);
		let confirmations = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				confirmations += 1;
				return Promise.resolve(true);
			}),
		});

		await session.prompt(command());
		expect({ confirmations, state: await snapshot(), notices }).toStrictEqual({
			confirmations: 0,
			state: before,
			notices: [
				{
					message:
						"The store's operation slot limit (3) leaves no room for capture cleanup. Ask the host operator to increase the configured limit.",
					type: "error",
				},
			],
		});
		const admission = host.active().admitCaptureCleanup(session.extensionRunner.createCommandContext());
		const [result] = await Promise.allSettled([
			admission.run(copy.operation.operationId, () => assert.fail("Recovery must not ask for approval")),
		]);
		assert.ok(result?.status === "rejected");
		const reason: unknown = result.reason;
		assert.ok(reason instanceof PublicationOperationLimitError);
		const { kind, maximum, cause } = reason;
		assert.ok(cause instanceof ManagedEntryLimitError);
		expect({ kind, maximum, cause }).toStrictEqual({
			kind: "entries",
			maximum: operationLimits.entries,
			cause: new ManagedEntryLimitError(root.paths.operations),
		});
	});

	it("requires fresh consent and reuses the scoped intent and reserve at capacity before the tombstone", async () => {
		const { root, session, seed, notices, tui } = await fixture({
			// Source CREATE, retired COPY and cleanup, with one shared staging slot.
			operationLimits: { ...DEFAULT_PUBLICATION_OPERATION_LIMITS, entries: 7 },
			recordIo: strandCleanupIntent(),
		});
		const { copy, paths, command } = await seed();
		const initialEntries = await sortedEntries(root.paths.operations);
		const before = await captureState(paths.capture);
		const confirmations: { readonly title: string; readonly message: string }[] = [];
		let approve = true;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui((title, message) => {
				confirmations.push({ title, message });
				return Promise.resolve(approve);
			}),
		});

		await session.prompt(command());
		const entries = await sortedEntries(root.paths.operations);
		const stageName = entries.find((name) => name.endsWith(".tmp"));
		assert.ok(stageName !== undefined);
		const stage = join(root.paths.operations, stageName);
		const bytes = await readFile(stage, "utf8");
		const staged: unknown = JSON.parse(bytes);
		const {
			operation,
			target,
			root: store,
			bytes: payloadBytes,
			captureDigest,
			digest,
			deletion,
		} = decodeCaptureCleanupRecord(staged, undefined, root.fileLimits);
		const { record } = root.operationPaths(operation);
		const reserveName = `${basename(record, ".json")}.cleanup`;
		const reserve = join(root.paths.operations, reserveName);
		const reserved = await lstat(reserve, { bigint: true });
		const [confirmation] = confirmations;
		assert.ok(confirmation);
		const failure = { message: "Retired draft COPY capture cleanup could not be completed.", type: "error" };
		expect({ target, deletion, entries, notices }).toStrictEqual({
			target: copy.operation,
			deletion: "pending",
			entries: [...initialEntries, reserveName, stageName].toSorted(),
			notices: [failure],
		});

		approve = false;
		await session.prompt(command());
		const afterDecline = await lstat(reserve, { bigint: true });
		expect({
			confirmations: confirmations.length,
			notices,
			entries: await sortedEntries(root.paths.operations),
			stage: await readFile(stage, "utf8"),
			reserve: afterDecline.ino,
			capture: await captureState(paths.capture),
		}).toStrictEqual({
			confirmations: 2,
			notices: [failure],
			entries,
			stage: bytes,
			reserve: reserved.ino,
			capture: before,
		});

		approve = true;
		await session.prompt(command());
		const receipt = {
			operation,
			target,
			root: store,
			bytes: payloadBytes,
			captureDigest,
			digest,
			deletion: "complete",
		};
		expect({
			confirmations,
			notices,
			entries: await sortedEntries(root.paths.operations),
			capture: await captureState(paths.capture),
		}).toStrictEqual({
			confirmations: [confirmation, confirmation, confirmation],
			notices: [failure, { message: JSON.stringify(receipt, undefined, 2), type: "info" }],
			entries: [...initialEntries, basename(record)].toSorted(),
			capture: { ...before, entries: ["sealed.json"] },
		});
		await expect(cleanupReceipt(root, receipt)).resolves.toStrictEqual(receipt);
		const completed = await lstat(record, { bigint: true });
		expect(completed.ino).toBe(reserved.ino);
	});

	it("reports the exact pending receipt and a working retry command at capacity after the tombstone", async () => {
		const { root, session, seed, notices, tui } = await fixture({
			operationLimits: { ...DEFAULT_PUBLICATION_OPERATION_LIMITS, entries: 7 },
			recordIo: failFirstCleanupCompletion(),
		});
		const { copy, command } = await seed();
		let confirmations = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				confirmations += 1;
				return Promise.resolve(true);
			}),
		});
		await session.prompt(command());
		assert.equal(notices.length, 1);
		const [notice] = notices;
		assert.equal(notice?.type, "warning");
		const [instruction, ...json] = notice.message.split("\n");
		expect(instruction).toBe(`Capture deletion is pending. Retry ${command()} when Pi is idle.`);
		const receipt: unknown = JSON.parse(json.join("\n"));
		const stored = await cleanupReceipt(root, receipt);
		expect({ receipt, stored }).toStrictEqual({
			receipt: stored,
			stored: { ...stored, deletion: "pending", target: copy.operation },
		});
		await session.prompt(command());
		expect({ confirmations, notices }).toStrictEqual({
			confirmations: 1,
			notices: [notice, { message: JSON.stringify({ ...stored, deletion: "complete" }, undefined, 2), type: "info" }],
		});
	});

	it.each([
		{ alsoFailsRelease: "no", releaseFailure: undefined },
		{ alsoFailsRelease: "yes", releaseFailure: new Error("Synthetic reserve release failure") },
	])(
		"reports the birth-time prerequisite when atomic intent staging fails (reserve release fails: $alsoFailsRelease)",
		async ({ releaseFailure }) => {
			const { root, notices, paths, invoke, review, unrelatedBefore, unrelatedState } =
				await cleanupStageBirthTimeFailure("intent", { releaseFailure });
			const before = await captureState(paths.capture);
			const entries = await sortedEntries(root.paths.operations);
			const {
				outcome: [observed],
				refusedBirthTime,
			} = await invoke();
			assert.ok(observed?.status === "rejected");
			const { primary, reserveEntries } = intentFailure(observed.reason, releaseFailure);
			atomicBirthTimeCause(primary, refusedBirthTime);
			expect({
				review,
				capture: await captureState(paths.capture),
				entries: await sortedEntries(root.paths.operations),
				unrelated: await unrelatedState(),
			}).toStrictEqual({
				review: { confirmations: 1 },
				capture: before,
				entries: [...entries, basename(refusedBirthTime.path), ...reserveEntries].toSorted(),
				unrelated: unrelatedBefore,
			});
			expect(notices).toStrictEqual([
				{ message: "Capture cleanup requires filesystem birth times for the checked store entries.", type: "error" },
			]);
		},
	);

	it.each([
		{ alsoFailsClose: "no", closeFailure: undefined },
		{ alsoFailsClose: "yes", closeFailure: new Error("Synthetic atomic stage close failure") },
	])(
		"keeps the birth-time prerequisite and exact pending receipt on atomic completion failure (close fails: $alsoFailsClose)",
		async ({ closeFailure }) => {
			const { root, session, notices, copy, paths, command, invoke, review, unrelatedBefore, unrelatedState } =
				await cleanupStageBirthTimeFailure("completion", { closeFailure });
			const plan = await interruptDeletion(root, copy.operation);
			const before = await captureState(paths.capture);
			const entries = await sortedEntries(root.paths.operations);
			const {
				outcome: [observed],
				refusedBirthTime,
			} = await invoke();
			assert.ok(observed?.status === "fulfilled");
			assert.ok(observed.value?.failure !== undefined);
			atomicBirthTimeCause(observed.value.failure, refusedBirthTime, closeFailure);
			const pending = { ...plan, deletion: "pending" };
			const warning = {
				message: [
					`Capture deletion is pending. Retry ${command()} when Pi is idle.`,
					"Capture cleanup requires filesystem birth times for the checked store entries.",
					JSON.stringify(pending, undefined, 2),
				].join("\n"),
				type: "warning",
			};
			expect({
				review,
				outcome: observed.value,
				stored: await cleanupReceipt(root, pending),
				capture: await captureState(paths.capture),
				entries: await sortedEntries(root.paths.operations),
				unrelated: await unrelatedState(),
			}).toStrictEqual({
				review: { confirmations: 0 },
				outcome: { receipt: pending, failure: observed.value.failure },
				stored: pending,
				capture: { ...before, entries: ["sealed.json"] },
				entries,
				unrelated: unrelatedBefore,
			});
			expect(notices).toStrictEqual([warning]);

			await session.prompt(command());
			const complete = { ...pending, deletion: "complete" };
			expect({
				review,
				notices,
				stored: await cleanupReceipt(root, complete),
				unrelated: await unrelatedState(),
			}).toStrictEqual({
				review: { confirmations: 0 },
				notices: [warning, { message: JSON.stringify(complete, undefined, 2), type: "info" }],
				stored: complete,
				unrelated: unrelatedBefore,
			});
		},
	);

	it("recovers the exact cleanup after physical deletion is interrupted before any receipt is shown", async () => {
		const { root, session, seed, notices, tui } = await fixture();
		const { copied, copy, paths, command } = await seed();
		const branch = session.sessionManager.getBranch();
		const before = await captureState(paths.capture);
		const initialEntries = await sortedEntries(root.paths.operations);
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
		await session.prompt(command());
		await session.prompt(command());
		const receipt = { ...plan, deletion: "complete" };
		const notice = { message: JSON.stringify(receipt, undefined, 2), type: "info" };
		expect({
			confirmations,
			notices,
			capture: await captureState(paths.capture),
			entries: await sortedEntries(root.paths.operations),
			branch: session.sessionManager.getBranch(),
		}).toStrictEqual({
			confirmations: 0,
			notices: [notice, notice],
			capture: { ...before, entries: ["sealed.json"] },
			entries: [...initialEntries, basename(root.operationPaths(plan.operation).record)].toSorted(),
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
			const { root, session, seed, notices, tui } = await fixture(undefined, { locks: planning.locks });
			const { copy, paths, command } = await seed();
			const unrelated = await seed();
			const unrelatedReceipt = { ...(await interruptDeletion(root, unrelated.copy.operation)), deletion: "pending" };
			const unrelatedCapture = await captureState(unrelated.paths.capture);
			const unrelatedPayload = await sortedEntries(join(unrelated.paths.capture, ".gc"));
			const entries = await sortedEntries(root.paths.operations);
			const before = await captureState(paths.capture);
			let confirmations = 0;
			const origin = tui(() => {
				confirmations += 1;
				return Promise.resolve(false);
			});
			await session.bindExtensions({ mode: "tui", uiContext: origin });
			const cleaner = await StoreRoot.open(root.path);
			planning.select(paths.lock);
			const invocation = session.prompt(command());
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
			const record = basename(root.operationPaths(plan.operation).record);
			const expectedState = {
				complete: { capture: ["sealed.json"], operations: [record] },
				pending: { capture: [".gc", "sealed.json"], operations: [record, `${basename(record, ".json")}.cleanup`] },
			}[deletion];
			const expectedNotices = {
				"active origin": [{ message: JSON.stringify(receipt, undefined, 2), type: "info" }],
				"revoked origin": [],
				"lock release failure": [
					{ message: "Retired draft COPY capture cleanup could not be completed.", type: "error" },
				],
			};
			expect({
				attempts: planning.attempts(),
				confirmations,
				notices,
				capture: await captureState(paths.capture),
				entries: await sortedEntries(root.paths.operations),
				receipt: await cleanupReceipt(root, receipt),
				unrelated: {
					capture: await captureState(unrelated.paths.capture),
					payload: await sortedEntries(join(unrelated.paths.capture, ".gc")),
					receipt: await cleanupReceipt(root, unrelatedReceipt),
				},
			}).toStrictEqual({
				attempts,
				confirmations: 0,
				notices: expectedNotices[scenario],
				capture: { ...before, entries: expectedState.capture },
				entries: [...entries, ...expectedState.operations].toSorted(),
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
			const { root, host, session, seed, tui } = await fixture(undefined, { locks: paused.locks });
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
				const entries = await sortedEntries(root.paths.operations);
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
					entries: await sortedEntries(root.paths.operations),
					receipt: await cleanupReceipt(root, { ...plan, deletion: "pending" }),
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
		const preflight = cleanupCompletionPreflight();
		const { root, host, session, seed, notices, tui } = await fixture({ recordIo: preflight.io });
		const { copy, copied, paths, command } = await seed();
		const initialEntries = await sortedEntries(root.paths.operations);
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
		const preflights: { readonly reserve: string; readonly record: Buffer }[] = [];
		const replacement = tui(() => assert.fail("Replay must not ask for approval"));
		preflight.beforeOpen = async (reserve) => {
			assert.ok(plan);
			const { record } = root.operationPaths(plan.operation);
			preflights.push({ reserve, record: await readFile(record) });
			session.extensionRunner.setUIContext(replacement, "tui");
		};
		const outcomes: (CaptureCleanupOutcome | undefined)[] = [];
		await captureCleanupCommand(JSON.stringify({ copyOperationId: copy.operation.operationId }), ctx, () => ({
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
		const { record } = root.operationPaths(plan.operation);
		const reserve = join(dirname(record), `${basename(record, ".json")}.cleanup`);
		expect({
			preflights: preflights.map((opened) => opened.reserve),
			aborted: admission.signal.aborted,
			confirmations,
			outcomes,
			notices,
			capture: await captureState(paths.capture),
			entries: await sortedEntries(root.paths.operations),
			receipt: await cleanupReceipt(root, pending),
		}).toStrictEqual({
			preflights: [reserve],
			aborted: false,
			confirmations: prompts,
			outcomes: [{ receipt: pending, failure: new AuthoringAdmissionError("stale_runtime") }],
			notices: [],
			capture: before,
			entries: [...initialEntries, basename(record), basename(reserve)].toSorted(),
			receipt: pending,
		});
		await expect(readFile(record)).resolves.toStrictEqual(preflights[0]?.record);
		await expect(payload()).resolves.toStrictEqual(beforePayload);
		await expect(readFile(reserve)).resolves.toStrictEqual(Buffer.alloc(0));

		delete preflight.beforeOpen;
		await session.prompt(command());
		const complete = { ...pending, deletion: "complete" };
		expect({
			notices,
			capture: await captureState(paths.capture),
			entries: await sortedEntries(root.paths.operations),
			receipt: await cleanupReceipt(root, complete),
			branch: session.sessionManager.getBranch(),
		}).toStrictEqual({
			notices: [{ message: JSON.stringify(complete, undefined, 2), type: "info" }],
			capture: { ...before, entries: ["sealed.json"] },
			entries: [...initialEntries, basename(record)].toSorted(),
			receipt: complete,
			branch,
		});
	});

	it.each(["foreign session", "tool consumer"] as const)("cannot resume a pending cleanup for a %s", async (scope) => {
		const { root, session, seed, notices, tui } = await fixture();
		const { copy, paths, command } = await seed(scope);
		const plan = await interruptDeletion(root, copy.operation);
		const entries = await sortedEntries(root.paths.operations);
		const before = await captureState(paths.capture);
		let confirmations = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				confirmations += 1;
				return Promise.resolve(true);
			}),
		});
		await session.prompt(command());
		expect({
			confirmations,
			notices,
			capture: await captureState(paths.capture),
			entries: await sortedEntries(root.paths.operations),
			receipt: await cleanupReceipt(root, { ...plan, deletion: "pending" }),
		}).toStrictEqual({
			confirmations: 0,
			notices: [{ message: "No eligible retired draft COPY capture in this store and session.", type: "error" }],
			capture: before,
			entries,
			receipt: { ...plan, deletion: "pending" },
		});
	});

	it.each([
		{ title: "decline", confirmations: 1 },
		{ title: "foreign session", scope: "foreign session", confirmations: 0 },
		{ title: "tool consumer", scope: "tool consumer", confirmations: 0 },
		{ title: "scope override", extra: { sessionId: "foreign-session" }, confirmations: 0 },
	] as const)("does not retire the capture on $title", async ({ scope, extra, confirmations: expected }) => {
		const { root, session, seed, tui } = await fixture();
		const { paths, command } = await seed(scope);
		const entries = await sortedEntries(root.paths.operations);
		const before = await captureState(paths.capture);
		let confirmations = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				confirmations += 1;
				return Promise.resolve(false);
			}),
		});
		await session.prompt(command(extra));
		expect({
			confirmations,
			operations: await sortedEntries(root.paths.operations),
			capture: await captureState(paths.capture),
		}).toStrictEqual({ confirmations: expected, operations: entries, capture: before });
	});

	it.each(["json", "rpc", "print"] as const)("rejects cleanup in %s mode", async (mode) => {
		const { root, session, seed } = await fixture();
		const { paths, command } = await seed();
		const operations = await sortedEntries(root.paths.operations);
		const capture = await captureState(paths.capture);
		const errors: unknown[] = [];
		const branch = session.sessionManager.getBranch();
		await session.bindExtensions({
			mode,
			onError: (error) => {
				errors.push(error);
			},
		});
		await session.prompt(command());
		expect({
			operations: await sortedEntries(root.paths.operations),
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
					error: "/artefacts cleanup capture requires the native TUI.",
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
		const entries = await sortedEntries(root.paths.operations);
		let prompts = 0;
		await session.bindExtensions({
			mode: "tui",
			uiContext: tui(() => {
				prompts += 1;
				return Promise.resolve(true);
			}),
		});
		await session.prompt(`/artefacts cleanup capture ${JSON.stringify({ copyOperationId })}`);
		expect({ prompts, entries: await sortedEntries(root.paths.operations), notices }).toStrictEqual({
			prompts: 0,
			entries,
			notices: [{ message: "No eligible retired draft COPY capture in this store and session.", type: "error" }],
		});
	});

	it.each(revocations)("does not tombstone if Pi $title after approval while intent is staged", async ({ revoke }) => {
		const stage = intentStageClose();
		const value = await fixture({ recordIo: stage.io });
		const { root, session, seed, notices, tui } = value;
		const revoked: { drained?: Promise<void> } = {};
		const { paths, command } = await seed();
		const entries = await sortedEntries(root.paths.operations);
		const before = await captureState(paths.capture);
		const origin = tui(() => {
			stage.onClose = () => {
				revoked.drained = revoke(value, () => {
					session.extensionRunner.setUIContext({ ...origin }, "tui");
				});
			};
			return Promise.resolve(true);
		});
		await session.bindExtensions({ mode: "tui", uiContext: origin });
		await session.prompt(command());
		expect({
			notices,
			entries: await sortedEntries(root.paths.operations),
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
