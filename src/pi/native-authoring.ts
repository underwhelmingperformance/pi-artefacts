import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../api/identifiers.ts";
import { ArtefactSettings } from "../config/artefact-settings.ts";
import type { ArtefactSettingsContext, ArtefactSettingsIo } from "../config/artefact-settings.ts";
import { nativeArtefactSettingsIo } from "../config/native-settings-io.ts";
import type { ExactReviewDraftSelection } from "../domain/exact-review-draft.ts";
import type { AppDataGrantApprovalPresenter } from "../server/app-data-grant-approval.ts";
import type { LocalApprovalHost } from "../server/local-approval.ts";
import {
	startNodeGallery,
	startNodeInertPreview,
	startNodeReviewableInertPreview,
} from "../server/node-inert-preview.ts";
import type { RunViewerComments } from "../server/viewer-comments.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import type { StaticPreviewDependencies } from "../service/static-previews.ts";
import { nodeAppDataBackupRename } from "../storage/app-data-backup-rename.ts";
import { errorCause } from "../storage/errors.ts";
import { StoreRoot } from "../storage/store-root.ts";
import type { StoreRootOptions } from "../storage/store-root.ts";
import { registerArtefactConfigurationCommand } from "./artefact-configuration-command.ts";
import { registerArtefactDataTool } from "./artefact-data-tool.ts";
import { registerArtefactTool } from "./artefact-tool.ts";
import type { ArtefactToolAdmission } from "./artefact-tool.ts";
import { registerPiAuthoringLifecycle } from "./authoring-runtime.ts";
import type { AppDataRemovalPresentation, PiAuthoringComposition, PiAuthoringRuntime } from "./authoring-runtime.ts";
import {
	currentReviewRecipient,
	registerNativeReviewDraftCommand,
	withBrowserReviewDialog,
} from "./native-review-draft-command.ts";
import { nativeReviewCommands, privateReviewPresenter } from "./private-review-commands.ts";
import { ReviewSavedPointUnavailableError } from "./review-saved-points.ts";
import { nodePiSavedPointIo } from "./saved-point-io.ts";
import { standaloneWorkspaceId } from "./standalone-workspace.ts";

const TOOL_CONSUMER = "artefact-tool";

export interface NativePiAuthoringOptions extends Omit<
	Parameters<typeof registerPiAuthoringLifecycle>[1],
	"composition" | "openStore" | "workspaceId"
> {
	readonly composition?: Omit<PiAuthoringComposition, "appDataBackup" | "appDataRemoval" | "staticPreview"> & {
		readonly appDataBackup?: Partial<NonNullable<PiAuthoringComposition["appDataBackup"]>>;
		readonly appDataRemoval?: Partial<NonNullable<PiAuthoringComposition["appDataRemoval"]>>;
		readonly staticPreview?: Partial<StaticPreviewDependencies>;
	};
	readonly presentAppDataRemoval?: AppDataRemovalPresentation["confirm"];
	readonly presentAppDataGrant?: AppDataGrantApprovalPresenter;
	readonly viewerCommentTiming?: Pick<LocalApprovalHost, "monotonicNow" | "scheduleExpiry">;
	readonly workspaceId?: string;
	readonly storageRoot?: string;
	readonly getAgentDir?: () => string;
	readonly settingsIo?: ArtefactSettingsIo;
	/**
	 * For application data commands, custom lock providers, including those on stores supplied by `openStore`,
	 * must expose `KernelLock.ownedFileIdentity` on both `locks/app-data-<artefactId>.lock` and `locks/operations.lock`.
	 * It must identify the held descriptor, not the current pathname; without it, these commands fail.
	 */
	readonly storeOptions?: StoreRootOptions;
	readonly openStore?: (storageRoot: string) => Promise<StoreRoot>;
}

function viewerReviewRunner(
	ctx: ReadonlyDeep<ExtensionContext>,
	runtime: Readonly<PiAuthoringRuntime>,
	selection: ExactReviewDraftSelection,
): RunViewerComments {
	// Bind to the opening UI without pinning the conversation point until review starts.
	const { ui } = ctx;
	return (signal, use) => {
		signal.throwIfAborted();
		if (ctx.mode !== "tui" || !ctx.hasUI || ctx.ui !== ui) {
			throw new ReviewSavedPointUnavailableError();
		}
		const current = currentReviewRecipient(ctx, ui);
		return nativeReviewCommands(runtime).run(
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
							async (dialogSignal, onPairing) => {
								// Join the short fence before offering pairing, without holding it across the dialog.
								await checked;
								dialogSignal.throwIfAborted();
								session.requireDelivery();
								await use({ session, signal: dialogSignal, onPairing });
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
	};
}

/** Compose the Pi tools, commands and authoring lifecycle for a native host. */
export function registerNativePiAuthoring(
	pi: Readonly<Pick<ExtensionAPI, "on" | "appendEntry" | "registerCommand" | "registerTool" | "sendMessage">>,
	options: NativePiAuthoringOptions = {},
): ReturnType<typeof registerPiAuthoringLifecycle> {
	const settings = new ArtefactSettings({
		agentDir: resolve((options.getAgentDir ?? getAgentDir)()),
		io: options.settingsIo ?? nativeArtefactSettingsIo,
		...(options.storageRoot === undefined ? {} : { storageRoot: options.storageRoot }),
	});
	let context: (ReadonlyDeep<ExtensionContext> & ArtefactSettingsContext) | undefined = undefined;
	let activeStore:
		| { readonly configuredPath: string; readonly storageId: string; readonly sessionId: string }
		| undefined = undefined;
	// The lifecycle's registry context is deliberately narrower than the SDK's settings/trust context.
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
	});
	const { appDataBackup, appDataRemoval } = options.composition ?? {};
	registerArtefactConfigurationCommand(
		pi,
		settings,
		() => activeStore?.configuredPath,
		(ctx, consumer) => {
			const runtime = lifecycle.current();
			if (
				runtime === undefined ||
				activeStore === undefined ||
				ctx.sessionManager.getSessionId() !== activeStore.sessionId
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const client = runtime.connect(consumer);
			const sessionId = ctx.sessionManager.getSessionId();
			const ancestry = ctx.sessionManager.getBranch().map((entry) => entry.id);
			const { signal } = ctx;
			return {
				signal: signal === undefined ? client.signal : AbortSignal.any([client.signal, signal]),
				list: client.list,
				admitGalleryLaunch: client.admitGalleryLaunch,
				versions: client.versions,
				publishedContentUsage: client.publishedContentUsage,
				dispose: client.dispose,
				isOriginActive: () => {
					// Descendant navigation can preserve this prefix before lifecycle handlers run.
					// A busy host without a run signal is transitioning, not an admitted active run.
					const branch = ctx.sessionManager.getBranch();
					return (
						lifecycle.current() === runtime &&
						signal?.aborted !== true &&
						ctx.signal?.aborted !== true &&
						(ctx.isIdle() || ctx.signal !== undefined) &&
						ctx.sessionManager.getSessionId() === sessionId &&
						ancestry.every((id, index) => branch[index]?.id === id)
					);
				},
			};
		},
		(ctx, input, present) => {
			const runtime = lifecycle.current();
			if (runtime === undefined) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.inspectAppData(ctx, input, present);
		},
		(ctx, input, present) => {
			const runtime = lifecycle.current();
			if (runtime === undefined) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.backupAppData(ctx, input, present);
		},
		(ctx, input, present) => {
			const runtime = lifecycle.current();
			if (runtime === undefined || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.removeAppData(ctx, input, present);
		},
		options.presentAppDataRemoval,
		(ctx, input, present) => {
			const runtime = lifecycle.current();
			if (runtime === undefined || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.grantAgentAppData(ctx, input, present);
		},
		options.presentAppDataGrant,
		(ctx) => {
			const runtime = lifecycle.current();
			if (runtime === undefined || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.admitCaptureCleanup(ctx);
		},
	);
	const staticPreview = options.composition?.staticPreview;
	const presentPrivateReviewForm = privateReviewPresenter(pi);
	const nativeReview =
		options.composition?.nativeReview ??
		(presentPrivateReviewForm === undefined ? undefined : { pointIo: nodePiSavedPointIo });
	const lifecycle = registerPiAuthoringLifecycle(pi, {
		workspaceId: options.workspaceId ?? standaloneWorkspaceId,
		...(options.createOptions === undefined ? {} : { createOptions: options.createOptions }),
		composition: {
			...options.composition,
			...(nativeReview === undefined ? {} : { nativeReview }),
			appDataBackup: {
				...appDataBackup,
				rename: appDataBackup?.rename ?? nodeAppDataBackupRename,
				newOperationId: appDataBackup?.newOperationId ?? newOperationId,
			},
			appDataRemoval: {
				...appDataRemoval,
				newOperationId: appDataRemoval?.newOperationId ?? newOperationId,
			},
			staticPreview: {
				...staticPreview,
				start:
					staticPreview?.start ??
					((ref, reader, previous, selection) => {
						const { viewerCommentTiming } = options;
						const runtime = lifecycle.current();
						if (
							selection === undefined ||
							context?.mode !== "tui" ||
							!context.hasUI ||
							// Pi can allocate a session file path before writing the file.
							context.sessionManager.getSessionFile() === undefined ||
							runtime === undefined ||
							nativeReview === undefined ||
							viewerCommentTiming === undefined
						) {
							return startNodeInertPreview(ref, reader, previous);
						}
						return startNodeReviewableInertPreview(ref, reader, {
							...viewerCommentTiming,
							newOperationId,
							run: viewerReviewRunner(context, runtime, selection),
						});
					}),
				startGallery: staticPreview?.startGallery ?? startNodeGallery,
				viewerId: staticPreview?.viewerId ?? randomUUID,
			},
		},
		...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
		openStore: async (registry) => {
			if (context === undefined) {
				throw new Error("Pi authoring has no session-start configuration context.");
			}
			const sessionId = registry.sessionManager.getSessionId();
			const selected = await settings.resolve(context);
			const root = await (options.openStore?.(selected.storageRoot) ??
				StoreRoot.open(selected.storageRoot, options.storeOptions));
			activeStore = { configuredPath: selected.storageRoot, storageId: root.identity.storageId, sessionId };
			return root;
		},
	});
	let admission: ArtefactToolAdmission | undefined = undefined;
	registerArtefactTool(pi, {
		resolve(ctx) {
			const runtime = lifecycle.current();
			const sessionId = ctx.sessionManager.getSessionId();
			if (runtime === undefined || activeStore === undefined || sessionId !== activeStore.sessionId) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			if (admission === undefined || admission.client.signal.aborted) {
				admission = {
					client: runtime.connect(TOOL_CONSUMER),
					scope: { storageId: activeStore.storageId, sessionId, consumerId: TOOL_CONSUMER },
				};
			}
			return admission;
		},
	});
	registerArtefactDataTool(pi, (ctx) => {
		const runtime = lifecycle.current();
		if (runtime === undefined || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		return runtime;
	});
	if (presentPrivateReviewForm === undefined) {
		return lifecycle;
	}
	registerNativeReviewDraftCommand(pi, {
		newOperationId,
		present: presentPrivateReviewForm,
		run: (ctx, input, isCurrentUi, use) => {
			const runtime = lifecycle.current();
			if (runtime === undefined || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return nativeReviewCommands(runtime).run(ctx, input, isCurrentUi, use);
		},
	});
	return lifecycle;
}
