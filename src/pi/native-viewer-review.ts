import { tmpdir } from "node:os";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../api/identifiers.ts";
import type { ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import { startInteractivePreview } from "../server/interactive-preview.ts";
import type { LocalApprovalHost } from "../server/local-approval.ts";
import { startNodeInertPreview, startNodeReviewableInertPreview } from "../server/node-inert-preview.ts";
import { nodeRenderExport } from "../server/node-render-export.ts";
import { UnsafeReviewSessionPathError } from "../server/viewer-comments.ts";
import type { RunViewerComments } from "../server/viewer-comments.ts";
import { AppDataAuthorityError } from "../service/app-data-service.ts";
import type { StaticPreviewDependencies } from "../service/static-previews.ts";
import { errorCause } from "../storage/errors.ts";
import { confirmationLabel } from "./artefact-title.ts";
import type { PiAuthoringRuntime } from "./authoring-runtime.ts";
import { currentReviewRecipient, withBrowserReviewDialog } from "./native-review-draft-command.ts";
import { nativeReviewCommands } from "./private-review-commands.ts";
import { ReviewSavedPointUnavailableError } from "./review-saved-points.ts";
import { PiSavedPointError } from "./saved-point.ts";

function viewerReviewRunner(
	ctx: ReadonlyDeep<ExtensionContext>,
	runtime: Readonly<PiAuthoringRuntime>,
	selection: ExactReviewDraftSelection,
): RunViewerComments {
	// Bind to the opening UI without pinning the conversation point until review starts.
	const { ui } = ctx;
	return async (signal, use) => {
		signal.throwIfAborted();
		if (ctx.mode !== "tui" || !ctx.hasUI || ctx.ui !== ui) {
			throw new ReviewSavedPointUnavailableError();
		}
		const current = currentReviewRecipient(ctx, ui);
		const review = nativeReviewCommands(runtime).run(
			ctx,
			selection,
			current,
			async (session) => {
				const owned: { dialog?: Promise<[PromiseSettledResult<void>]> } = {};
				const checked = session.admitAnnotationReview(() => {
					owned.dialog = Promise.allSettled([
						withBrowserReviewDialog(
							ui,
							session.signal,
							async (dialogSignal, onPairing, onOffer) => {
								// Join the short fence before offering pairing, without holding it across the dialog.
								await checked;
								dialogSignal.throwIfAborted();
								session.requireDelivery();
								await use({ session, signal: dialogSignal, onPairing, onOffer });
							},
							"renewable",
							current,
						),
					]);
				});
				try {
					await checked;
				} catch (error) {
					await owned.dialog;
					throw error;
				}
				const [result] = (await owned.dialog) ?? [];
				if (result?.status === "rejected") {
					throw errorCause(result.reason);
				}
			},
			signal,
		);
		try {
			await review;
		} catch (error) {
			if (
				error instanceof ReviewSavedPointUnavailableError &&
				error.cause instanceof PiSavedPointError &&
				error.cause.kind === "unsafe-path"
			) {
				throw new UnsafeReviewSessionPathError(error);
			}
			throw error;
		}
	};
}

export function nativeViewerStart(
	currentContext: () => ReadonlyDeep<ExtensionContext> | undefined,
	currentRuntime: () => PiAuthoringRuntime | undefined,
	timing: Pick<LocalApprovalHost, "monotonicNow" | "scheduleExpiry"> | undefined,
	columns: () => number = () => 80,
): StaticPreviewDependencies["start"] {
	return (ref, publication, previous, selection) => {
		const reader = { ...publication, startInteractivePreview, renderExport: nodeRenderExport(tmpdir()) };
		const context = currentContext();
		const runtime = currentRuntime();
		if (
			selection === undefined ||
			context?.mode !== "tui" ||
			!context.hasUI ||
			// Pi can allocate a session file path before writing the file.
			context.sessionManager.getSessionFile() === undefined ||
			runtime === undefined ||
			timing === undefined
		) {
			return startNodeInertPreview(ref, reader, previous);
		}
		const { ui } = context;
		const isCurrentUi = () =>
			currentRuntime() === runtime &&
			currentContext() === context &&
			context.mode === "tui" &&
			context.hasUI &&
			context.ui === ui;
		return startNodeReviewableInertPreview(ref, reader, {
			...timing,
			newOperationId,
			run: viewerReviewRunner(context, runtime, selection),
			grantPageData: (signal) => {
				if (!isCurrentUi()) {
					throw new AppDataAuthorityError();
				}
				return runtime.grantPageData(
					context,
					selection,
					isCurrentUi,
					async ({ ref: page }, cancellation, display) => {
						const allow = "Allow for this run";
						const choice = await ui.select(
							`${confirmationLabel(display, page.version, ui, columns())}\nAllow this page to read, change and delete its local documents?\nClosing this run, changing branch or reloading Pi ends access. Save before publishing an update or selecting a version for this copy. Saved changes persist. The agent gets no access from this choice.`,
							["Don’t allow", allow],
							{ signal: cancellation, blockedKind: "permission" },
						);
						return choice === allow;
					},
					signal,
				);
			},
		});
	};
}
