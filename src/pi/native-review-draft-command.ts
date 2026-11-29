import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionUIContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";

import type { OperationId } from "../api/types.ts";
import { exactReviewSelection } from "../domain/exact-review-draft.ts";
import type { DraftRequestAuthority, ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { ReviewConflictError } from "../domain/review-journal.ts";
import type { PrivateReviewFormPresenter, PrivateReviewFormRequest } from "../server/private-review-form.ts";
import { reviewPairingCodeLength } from "../server/private-review-pairing.ts";
import type { ConfirmReviewPairing } from "../server/private-review-pairing.ts";
import type { ExactReviewSession } from "./exact-review-session.ts";

interface PrivateReviewCommand {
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

function commandSelection(args: string): ReviewInvocation {
	if (args.length > 1024) {
		throw new InputValidationError("Private draft selection is too long.");
	}
	const text = args.trim();
	const initial = (["discard", "annotate"] as const).find((mode) => text.startsWith(`${mode} `)) ?? "edit";
	try {
		const input: unknown = JSON.parse(initial === "edit" ? text : text.slice(initial.length + 1));
		return { initial, selection: exactReviewSelection(input) };
	} catch (error) {
		throw new InputValidationError("Invalid private draft selection.", { cause: error });
	}
}

function currentRecipient(
	ctx: ReadonlyDeep<ExtensionCommandContext>,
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

async function withBrowserDialog(
	ui: ReadonlyDeep<ExtensionUIContext>,
	origin: Readonly<AbortSignal>,
	open: (signal: Readonly<AbortSignal>, onPairing: PrivateReviewFormRequest["onPairing"]) => Promise<void>,
): Promise<void> {
	const lifetime = new AbortController();
	const signal = AbortSignal.any([origin, lifetime.signal]);
	const cancel = () => {
		lifetime.abort(new ReviewConflictError("authority"));
	};
	let confirm: ConfirmReviewPairing | undefined = undefined;
	const onPairing: PrivateReviewFormRequest["onPairing"] = (confirmCode) => {
		confirm = confirmCode;
		return () => {
			confirm = undefined;
		};
	};
	const mounted = Promise.withResolvers<() => void>();
	const dialog = ui.custom<void>((tui, _theme, _keys, done) => {
		let code = "";
		let message = "Enter the pairing code from the browser, then press Enter.";
		let paired = false;
		mounted.resolve(done);
		return {
			render: (width) =>
				wrapTextWithAnsi(
					`Private review in browser. Escape or Ctrl+C: Close\n${message}${paired ? "" : `\nPairing code: ${code.length} of ${reviewPairingCodeLength} characters entered`}`,
					width,
				),
			invalidate: () => {},
			handleInput: (input) => {
				if (matchesKey(input, "escape") || matchesKey(input, "ctrl+c")) {
					cancel();
					return;
				}
				if (paired || signal.aborted) {
					return;
				}
				if (matchesKey(input, "enter")) {
					paired = code.length === reviewPairingCodeLength && confirm?.(code) === true;
					message = paired ? "Browser paired. Continue in the browser." : "Code not matched. Try again.";
					code = "";
				} else if (matchesKey(input, "backspace")) {
					code = code.slice(0, -1);
				} else {
					const character = decodeKittyPrintable(input) ?? input;
					if (code.length < reviewPairingCodeLength && /^[a-fA-F0-9]$/u.test(character)) {
						code += character.toLowerCase();
					}
				}
				tui.requestRender();
			},
			dispose: cancel,
		};
	});
	const done = await Promise.race([mounted.promise, dialog]);
	try {
		if (typeof done === "function" && !signal.aborted) {
			await open(signal, onPairing);
		}
	} finally {
		cancel();
		done?.();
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
					? { action: "save", input: { ...input, userComment: action.userComment } }
					: { action: "discard", input };
			await session.mutate(mutation, bind(access));
		},
	};
}

function canSelectPointDirectly(entry: ReadonlyDeep<SessionEntry> | undefined): boolean {
	if (entry === undefined || entry.type === "usage" || entry.type === "custom_message") {
		return false;
	}
	if (entry.type !== "message") {
		return true;
	}
	const { message } = entry;
	if (message.role !== "assistant") {
		return message.role !== "user";
	}
	return (
		(Boolean(message.stopReason) && message.stopReason !== "stop" && message.stopReason !== "toolUse") ||
		message.content.some((content) => content.type === "text" && content.text.trim().length > 0)
	);
}

async function runPrivateReview(
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	args: string,
	dependencies: PrivateReviewCommand,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		return;
	}
	const { ui } = ctx;
	const isCurrent = currentRecipient(ctx, ui);
	const { present } = dependencies;
	let invocation: ReviewInvocation | undefined = undefined;
	try {
		invocation = commandSelection(args);
	} catch {
		ui.notify("Specify the binding ID, binding generation and exact published version as JSON.", "error");
		return;
	}
	if (invocation.initial !== "annotate" && !canSelectPointDirectly(ctx.sessionManager.getLeafEntry())) {
		ui.notify("Private review requires a point that Pi can select directly in its tree.", "error");
		return;
	}
	try {
		await dependencies.run(ctx, invocation.selection, isCurrent, async (session) => {
			session.requireRecipient();
			if (invocation.initial === "annotate") {
				session.requireAnnotationSelection();
			}
			const operationId = dependencies.newOperationId();
			await withBrowserDialog(ui, session.signal, (signal, onPairing) =>
				present(browserRequest(session, invocation, operationId, { signal, onPairing })),
			);
		});
	} catch {
		if (isCurrent()) {
			ui.notify("Private review is unavailable. Return to the original conversation point and try again.", "error");
		}
	}
}

export function registerNativeReviewDraftCommand(
	pi: Readonly<Pick<ExtensionAPI, "registerCommand">>,
	dependencies: PrivateReviewCommand,
): void {
	let running = false;
	pi.registerCommand("artefacts-review", {
		description:
			"Open local review: /artefacts-review [discard|annotate] <JSON bindingId, expectedBindingGeneration, ref>",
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
