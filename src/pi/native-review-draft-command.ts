import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, isKeyRepeat, matchesKey, Text } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";

import type { OperationId } from "../api/types.ts";
import { exactReviewSelection } from "../domain/exact-review-draft.ts";
import type { DraftRequestAuthority, ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import type { PrivateReviewFormPresenter, PrivateReviewFormRequest } from "../server/private-review-form.ts";
import { reviewPairingCodeLength } from "../server/private-review-pairing.ts";
import type {
	ConfirmReviewPairing,
	ConfirmViewerReviewPairing,
	ViewerReviewPairingResult,
} from "../server/private-review-pairing.ts";
import { completeReview } from "./artefact-command-help.ts";
import { choosePublication } from "./artefact-viewer-command.ts";
import type { PiAuthoringRuntime } from "./authoring-runtime.ts";
import type { ExactReviewSession } from "./exact-review-session.ts";
import { canSelectPointDirectly, ReviewSavedPointUnavailableError } from "./review-saved-points.ts";
import { PiSavedPointError } from "./saved-point.ts";

class PrivateReviewCommandError extends Error {
	override readonly name = "PrivateReviewCommandError";
}

interface PrivateReviewCommand {
	readonly columns: () => number;
	readonly admitViewerCommand: PiAuthoringRuntime["admitViewerCommand"];
	readonly run: (
		ctx: ReadonlyDeep<ExtensionCommandContext>,
		selection: ExactReviewDraftSelection,
		isCurrentUi: () => boolean,
		use: (session: ExactReviewSession) => Promise<void>,
	) => Promise<void>;
	readonly newOperationId: () => OperationId;
	readonly present: PrivateReviewFormPresenter;
}

interface ReviewInvocation {
	readonly initial: PrivateReviewFormRequest["initial"];
	readonly selection: ExactReviewDraftSelection;
}

const reviewHeadings = {
	edit: "Choose an artefact to edit a private draft",
	discard: "Choose an artefact to discard a private draft",
	annotate: "Choose a version to comment on the whole artefact",
};

function commandSelection(args: string): {
	readonly initial: ReviewInvocation["initial"];
	readonly selection?: ExactReviewDraftSelection;
} {
	if (args.length > 1024) {
		throw new InputValidationError("Private draft selection is too long.");
	}
	const text = args.trim();
	const initial =
		(["discard", "annotate"] as const).find((mode) => text === mode || text.startsWith(`${mode} `)) ?? "edit";
	const selection = initial === "edit" ? text : text.slice(initial.length).trim();
	if (selection === "") {
		return { initial };
	}
	try {
		const input: unknown = JSON.parse(selection);
		return { initial, selection: exactReviewSelection(input) };
	} catch (error) {
		throw new InputValidationError("Invalid private draft selection.", { cause: error });
	}
}

export function currentReviewRecipient(
	ctx: ReadonlyDeep<Pick<ExtensionContext, "mode" | "hasUI" | "ui" | "signal" | "isIdle" | "sessionManager">>,
	ui: ReadonlyDeep<ExtensionUIContext>,
): () => boolean {
	const { signal } = ctx;
	const sessionId = ctx.sessionManager.getSessionId();
	const leaf = ctx.sessionManager.getLeafId();
	return () => {
		try {
			return (
				ctx.mode === "tui" &&
				ctx.hasUI &&
				ctx.ui === ui &&
				ctx.signal === signal &&
				signal?.aborted !== true &&
				ctx.isIdle() &&
				ctx.sessionManager.getSessionId() === sessionId &&
				ctx.sessionManager.getLeafId() === leaf
			);
		} catch {
			return false;
		}
	};
}

const activeDialogs = new WeakSet<object>();

type DialogPairing = ConfirmReviewPairing | ConfirmViewerReviewPairing;
type PairingShortcut =
	| "waiting"
	| "manual"
	| { readonly code: string; readonly comparing: boolean; displayed: boolean };
type OpenBrowserReview = (
	signal: Readonly<AbortSignal>,
	onPairing: (confirm: DialogPairing) => () => void,
	onOffer: (code: string | undefined) => void,
) => Promise<void>;

export async function withBrowserReviewDialog(
	ui: ReadonlyDeep<ExtensionUIContext>,
	origin: Readonly<AbortSignal>,
	open: OpenBrowserReview,
	pairingMode: "once" | "renewable" = "once",
	isCurrentRecipient: () => boolean = () => true,
): Promise<void> {
	if (activeDialogs.has(ui)) {
		throw new ReviewConflictError("authority");
	}
	activeDialogs.add(ui);
	try {
		await browserReviewDialog(ui, origin, open, pairingMode, isCurrentRecipient);
	} finally {
		activeDialogs.delete(ui);
	}
}

function pastedPairingCode(input: string): string | undefined {
	const start = "\u001B[200~";
	const end = "\u001B[201~";
	if (!input.startsWith(start) || !input.endsWith(end)) {
		return undefined;
	}
	const value = input.slice(start.length, -end.length);
	return value.length === reviewPairingCodeLength && /^[a-fA-F0-9]+$/u.test(value) ? value.toLowerCase() : "";
}

async function browserReviewDialog(
	ui: ReadonlyDeep<ExtensionUIContext>,
	origin: Readonly<AbortSignal>,
	open: OpenBrowserReview,
	pairingMode: "once" | "renewable",
	isCurrentRecipient: () => boolean,
): Promise<void> {
	const lifetime = new AbortController();
	const signal = AbortSignal.any([origin, lifetime.signal]);
	const cancel = () => {
		lifetime.abort(new ReviewConflictError("authority"));
	};
	let confirm: DialogPairing | undefined = undefined;
	const pending: { confirmation?: Promise<void> } = {};
	const onPairing = (confirmCode: DialogPairing) => {
		confirm = confirmCode;
		return () => {
			confirm = undefined;
		};
	};
	const mounted = Promise.withResolvers<{ done: () => void; onOffer: (code: string | undefined) => void }>();
	// Pi's inline custom UI dismisses the active selector; viewer pairing must leave it in place.
	const options =
		pairingMode === "renewable" ? { overlay: true, overlayOptions: { width: "100%" as const } } : undefined;
	const dialog = ui.custom<void>((tui, theme, _keys, done) => {
		let code = "";
		let shortcut: PairingShortcut = pairingMode === "renewable" ? "waiting" : "manual";
		const onOffer = (candidate: string | undefined) => {
			if (signal.aborted || shortcut === "manual" || (shortcut !== "waiting" && shortcut.code === candidate)) {
				return;
			}
			shortcut =
				shortcut === "waiting" && candidate !== undefined
					? { code: candidate, comparing: false, displayed: false }
					: "manual";
			tui.requestRender();
		};
		const instructions = "Paste or type the browser code, then press Enter.";
		let message = instructions;
		let paired = false;
		const showResult = (result: boolean | undefined) => {
			paired = result === true;
			if (result === undefined) {
				message = instructions;
				return;
			}
			message = paired ? "Browser paired. Continue in the browser." : "Code not matched. Try again.";
			if (paired && pairingMode === "renewable") {
				message += "\nTo pair another tab or a reloaded tab, enter its code here.";
			}
		};
		const complete = async (result: Promise<ViewerReviewPairingResult>, confirmCode: DialogPairing | undefined) => {
			try {
				const accepted = await result;
				if (!signal.aborted && confirm === confirmCode && isCurrentRecipient()) {
					showResult(typeof accepted === "object" ? accepted.isCurrent() || undefined : accepted);
					tui.requestRender();
				}
			} catch (error) {
				lifetime.abort(error);
			} finally {
				delete pending.confirmation;
			}
		};
		// The renewable prompt can close while open and confirmation still hold the native review.
		if (pairingMode === "renewable") {
			const dismiss = () => {
				done();
			};
			if (signal.aborted) {
				dismiss();
			} else {
				signal.addEventListener("abort", dismiss, { once: true });
			}
		}
		mounted.resolve({ done, onOffer });
		return {
			render: (width) => {
				const { rows } = tui.terminal;
				const title = "Private review in browser";
				const close = "Esc or Ctrl+C to close";
				const padding = width >= 54 ? 2 : 0;
				const gap = width - 2 * padding - title.length - close.length;
				const heading =
					theme.style(title, { fg: "customMessageLabel", bold: true }) +
					(gap >= 2 ? " ".repeat(gap) : "\n") +
					theme.fg("customMessageText", close);
				const background = (line: string) => theme.bg("customMessageBg", line);
				const panel = (primary: string, secondary: string) => {
					const detail = secondary === "" ? "" : `\n${theme.fg("customMessageText", secondary)}`;
					const lines = new Text(`${heading}\n${primary}${detail}`, padding, 0, background).render(width);
					if (pairingMode === "once" || lines.length + 2 > rows) {
						return lines;
					}
					const blank = background(" ".repeat(width));
					return [blank, ...lines, blank];
				};
				if (typeof shortcut === "object") {
					const offer = panel(
						theme.style("Press F8 to compare the code in your browser tab.", { fg: "text", bold: true }),
						`No F8 key? ${instructions}`,
					);
					const highlighted = theme.style(shortcut.code, { bold: true, inverse: true });
					const comparison = panel(
						theme.fg("text", `Press Enter only if your tab shows ${highlighted}.`),
						"If the codes differ, press Escape.",
					);
					shortcut.displayed = Math.max(offer.length, comparison.length) <= rows;
					if (shortcut.displayed) {
						return shortcut.comparing ? comparison : offer;
					}
				}
				const progress = paired ? "" : `Pairing code: ${code.length} of ${reviewPairingCodeLength} characters entered`;
				return panel(theme.fg(paired ? "success" : "text", message), progress);
			},
			invalidate: () => {},
			handleInput: (input) => {
				if (matchesKey(input, "escape") || matchesKey(input, "ctrl+c")) {
					cancel();
					return;
				}
				if (
					(paired && pairingMode === "once") ||
					signal.aborted ||
					pending.confirmation !== undefined ||
					!isCurrentRecipient()
				) {
					return;
				}
				if (matchesKey(input, "f8")) {
					if (typeof shortcut === "object" && !shortcut.comparing && shortcut.displayed && !isKeyRepeat(input)) {
						shortcut = { code: shortcut.code, comparing: true, displayed: false };
						tui.requestRender();
					}
					return;
				}
				if (matchesKey(input, "enter")) {
					if (
						shortcut === "waiting" ||
						(typeof shortcut === "object" && (!shortcut.comparing || !shortcut.displayed || isKeyRepeat(input)))
					) {
						return;
					}
					const submitted = typeof shortcut === "object" ? shortcut.code : code;
					shortcut = "manual";
					const confirmCode = confirm;
					const result = submitted.length === reviewPairingCodeLength ? (confirmCode?.(submitted) ?? false) : false;
					code = "";
					if (typeof result === "boolean") {
						showResult(result);
					} else {
						message = "Checking pairing code…";
						pending.confirmation = complete(result, confirmCode);
					}
				} else if (matchesKey(input, "backspace")) {
					shortcut = "manual";
					code = code.slice(0, -1);
				} else {
					const paste = pastedPairingCode(input);
					const character = decodePrintableKey(input) ?? input;
					if (paste !== undefined) {
						shortcut = "manual";
						paired = false;
						code = paste;
						message = code === "" ? "Paste the complete eight-character code from the browser." : instructions;
					} else if (code.length < reviewPairingCodeLength && /^[a-fA-F0-9]$/u.test(character)) {
						shortcut = "manual";
						paired = false;
						message = instructions;
						code += character.toLowerCase();
					}
				}
				tui.requestRender();
			},
			dispose: cancel,
		};
	}, options);
	const prompt = await Promise.race([mounted.promise, dialog]);
	try {
		if (prompt !== undefined && !signal.aborted) {
			await open(signal, onPairing, prompt.onOffer);
		}
	} finally {
		cancel();
		await pending.confirmation;
		if (pairingMode === "once") {
			prompt?.done();
		}
		await dialog;
	}
}

function browserRequest(
	session: ExactReviewSession,
	invocation: ReviewInvocation,
	operationId: OperationId,
	{ signal, onPairing }: Pick<PrivateReviewFormRequest, "signal" | "onPairing">,
): PrivateReviewFormRequest {
	const { selection } = invocation;
	const { ref, expectedBindingGeneration } = selection;
	const bind = (access: DraftRequestAuthority): DraftRequestAuthority => ({
		signal: AbortSignal.any([signal, access.signal]),
		requireCurrent: () => {
			signal.throwIfAborted();
			access.requireCurrent();
		},
	});
	return {
		...invocation,
		signal,
		onPairing,
		requireCurrent: () => {
			signal.throwIfAborted();
			session.requireDelivery();
		},
		presentDraft: async (effect, access) => {
			await session.read(bind(access), effect);
		},
		presentAnnotations: async (input, effect, access) => {
			await session.documentAnnotations(input, bind(access), effect);
		},
		present: (effect, access) => session.present(effect, bind(access)),
		commit: async (action, expectedRevision, access) => {
			if (action.kind === "annotate") {
				await session.submitDocument({ operationId, expectedRevision, userComment: action.userComment }, bind(access));
				return;
			}
			const input = { operationId, expectedRevision, expectedBindingGeneration, ref };
			const mutation =
				action.kind === "save"
					? {
							action: "save",
							input: { ...input, userComment: action.userComment },
							...(action.target && { target: action.target }),
						}
					: { action: "discard", input };
			await session.mutate(mutation, bind(access));
		},
	};
}

async function runPrivateReview(
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	args: string,
	dependencies: PrivateReviewCommand,
): Promise<void> {
	if (ctx.signal?.aborted === true) {
		return;
	}
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new PrivateReviewCommandError(
			"Open the Pi terminal and run /artefacts-review to pair the separate browser form.",
		);
	}
	const { ui } = ctx;
	if (!ctx.isIdle()) {
		ui.notify("Pi is busy. Retry /artefacts-review when Pi is idle.", "error");
		return;
	}
	const isCurrent = currentReviewRecipient(ctx, ui);
	const { present } = dependencies;
	let request: ReturnType<typeof commandSelection> | undefined = undefined;
	try {
		request = commandSelection(args);
	} catch {
		ui.notify(
			"Use /artefacts-review, /artefacts-review discard or /artefacts-review annotate to choose a published artefact.",
			"error",
		);
		return;
	}
	const { initial } = request;
	let { selection } = request;
	if (selection === undefined) {
		try {
			const admission = dependencies.admitViewerCommand(ctx);
			selection = await choosePublication(reviewHeadings[initial], ui, admission, dependencies.columns);
			admission.requireOrigin();
		} catch {
			if (isCurrent()) {
				ui.notify("Pi could not list artefacts on this branch. Check /artefacts config and try again.", "error");
			}
			return;
		}
		if (selection === undefined) {
			return;
		}
	}
	const retry = initial === "edit" ? "/artefacts-review" : `/artefacts-review ${initial}`;
	if (initial !== "annotate" && !canSelectPointDirectly(ctx.sessionManager.getLeafEntry())) {
		ui.notify(
			`Select the original conversation point in /tree and retry ${retry}. Use the all filter to see more entries.`,
			"error",
		);
		return;
	}
	const invocation = { initial, selection };
	try {
		await dependencies.run(ctx, selection, isCurrent, async (session) => {
			session.requireRecipient();
			if (invocation.initial === "annotate") {
				session.requireAnnotationSelection();
			}
			const operationId = dependencies.newOperationId();
			await withBrowserReviewDialog(ui, session.signal, (signal, onPairing) =>
				present(browserRequest(session, invocation, operationId, { signal, onPairing })),
			);
		});
	} catch (error) {
		if (!isCurrent()) {
			return;
		}
		const unsafePath =
			error instanceof ReviewSavedPointUnavailableError &&
			error.cause instanceof PiSavedPointError &&
			error.cause.kind === "unsafe-path";
		ui.notify(
			unsafePath
				? `Reopen the Pi session using an absolute path without symbolic links. Then retry ${retry}.`
				: "Private review is unavailable. Return to the original conversation point and try again.",
			"error",
		);
	}
}

export function registerNativeReviewDraftCommand(
	pi: Readonly<Pick<ExtensionAPI, "registerCommand">>,
	dependencies: PrivateReviewCommand,
): void {
	let running = false;
	pi.registerCommand("artefacts-review", {
		description: "Edit a private draft in a separate browser form without scripts",
		getArgumentCompletions: completeReview,
		handler: async (args, ctx) => {
			if (running) {
				return;
			}
			running = true;
			try {
				await runPrivateReview(ctx, args, dependencies);
			} finally {
				running = false;
			}
		},
	});
}
