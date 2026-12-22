import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { stdout } from "node:process";

import { copyToClipboard, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../api/identifiers.ts";
import { ArtefactSettings } from "../config/artefact-settings.ts";
import type { ArtefactSettingsContext, ArtefactSettingsIo } from "../config/artefact-settings.ts";
import { nativeArtefactSettingsIo } from "../config/native-settings-io.ts";
import type { AppDataGrantApprovalPresenter } from "../server/app-data-grant-approval.ts";
import type { LocalApprovalHost } from "../server/local-approval.ts";
import { startNodeGallery } from "../server/node-inert-preview.ts";
import { nodePreviewChecks } from "../server/node-preview-checks.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import type { StaticPreviewDependencies } from "../service/static-previews.ts";
import { ActiveUses } from "../storage/active-uses.ts";
import { nodeAppDataBackupRename } from "../storage/app-data-backup-rename.ts";
import { errorCause, LockTimeoutError } from "../storage/errors.ts";
import { StoreRoot } from "../storage/store-root.ts";
import type { StoreRootOptions } from "../storage/store-root.ts";
import { registerArtefactConfigurationCommand } from "./artefact-configuration-command.ts";
import type { BackupFileUi } from "./artefact-configuration-command.ts";
import { registerArtefactDataTool } from "./artefact-data-tool.ts";
import { registerArtefactTool } from "./artefact-tool.ts";
import type { ArtefactToolAdmission } from "./artefact-tool.ts";
import { commentAccess, openViewer, prepareReviews } from "./artefact-viewer-command.ts";
import type { ViewerAdmission } from "./artefact-viewer-command.ts";
import { registerPiAuthoringLifecycle } from "./authoring-runtime.ts";
import type { AppDataRemovalPresentation, PiAuthoringComposition, PiAuthoringRuntime } from "./authoring-runtime.ts";
import { feedbackRendering } from "./feedback-rendering.ts";
import { registerNativeReviewDraftCommand } from "./native-review-draft-command.ts";
import { nativeViewerStart } from "./native-viewer-review.ts";
import { nativeReviewCommands, privateReviewPresenter } from "./private-review-commands.ts";
import { ReplyRequests } from "./reply-requests.ts";
import { nodePiSavedPointIo } from "./saved-point-io.ts";
import { standaloneWorkspaceId } from "./standalone-workspace.ts";

const TOOL_CONSUMER = "artefact-tool";

export class ViewerCleanupError extends Error {
	override readonly name = "ViewerCleanupError";

	constructor(cause: Readonly<Error>) {
		super("Could not check for abandoned artefact viewers. Pi will try again next session.", { cause });
	}
}

export interface NativePiAuthoringOptions extends Omit<
	Parameters<typeof registerPiAuthoringLifecycle>[1],
	"composition" | "openStore" | "workspaceId"
> {
	readonly composition?: Omit<PiAuthoringComposition, "appDataBackup" | "appDataRemoval" | "staticPreview"> & {
		readonly appDataBackup?: Partial<NonNullable<PiAuthoringComposition["appDataBackup"]>>;
		readonly appDataRemoval?: Partial<NonNullable<PiAuthoringComposition["appDataRemoval"]>>;
		readonly staticPreview?: Partial<StaticPreviewDependencies>;
	};
	readonly backupUi?: BackupFileUi;
	readonly presentAppDataRemoval?: AppDataRemovalPresentation["confirm"];
	readonly presentAppDataGrant?: AppDataGrantApprovalPresenter;
	readonly viewerCommentTiming?: Pick<LocalApprovalHost, "monotonicNow" | "scheduleExpiry">;
	readonly workspaceId?: string;
	readonly columns?: () => number;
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

/** Compose the Pi tools, commands and authoring lifecycle for a native host. */
export function registerNativePiAuthoring(
	pi: Readonly<
		Pick<
			ExtensionAPI,
			"on" | "appendEntry" | "events" | "registerCommand" | "registerTool" | "registerMessageRenderer" | "sendMessage"
		>
	>,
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
	const columns = options.columns ?? (() => stdout.columns ?? 80);
	const admitViewerCommand = (ctx: Parameters<PiAuthoringRuntime["admitViewerCommand"]>[0]): ViewerAdmission => {
		const runtime = lifecycle.current();
		if (runtime === undefined || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
			throw new AuthoringAdmissionError("stale_runtime");
		}
		const admission = runtime.admitViewerCommand(ctx);
		if (
			nativeReview === undefined ||
			options.viewerCommentTiming === undefined ||
			staticPreview?.start !== undefined ||
			staticPreview?.prepareLaunch === undefined
		) {
			return admission;
		}
		return { ...admission, commentAccess: (binding) => commentAccess(ctx, runtime, binding) };
	};
	pi.registerMessageRenderer("pi-artefacts:feedback", feedbackRendering);
	const replies = new ReplyRequests(pi);
	registerArtefactConfigurationCommand(
		pi,
		replies,
		settings,
		() => activeStore?.configuredPath,
		() => lifecycle.current()?.sessionTransitioning === true,
		(ctx, consumer) => {
			const runtime = lifecycle.current();
			if (
				runtime === undefined ||
				activeStore === undefined ||
				ctx.sessionManager.getSessionId() !== activeStore.sessionId
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			const viewer =
				consumer === "artefact-catalogue-command" &&
				ctx.mode === "tui" &&
				ctx.hasUI &&
				ctx.isIdle() &&
				options.composition?.staticPreview?.prepareLaunch !== undefined
					? admitViewerCommand(ctx)
					: undefined;
			const { ui } = ctx;
			const client = runtime.connect(consumer);
			const sessionId = ctx.sessionManager.getSessionId();
			const ancestry = ctx.sessionManager.getBranch().map((entry) => entry.id);
			const { signal } = ctx;
			return {
				signal: signal === undefined ? client.signal : AbortSignal.any([client.signal, signal]),
				sessionId,
				list: client.list,
				...(viewer === undefined ? {} : { openVersion: (ref) => openViewer(ui, viewer, ref) }),
				...(viewer?.commentAccess === undefined ? {} : { prepareReviews: () => prepareReviews(ui, viewer, client) }),
				admitGalleryLaunch: client.admitGalleryLaunch,
				browse: client.browse,
				columns,
				publishedContentUsage: client.publishedContentUsage,
				dispose: client.dispose,
				isOriginActive: () => {
					const branch = ctx.sessionManager.getBranch();
					return (
						lifecycle.current() === runtime &&
						signal?.aborted !== true &&
						ctx.signal?.aborted !== true &&
						!runtime.sessionTransitioning &&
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
		(ctx, source) => {
			const runtime = lifecycle.current();
			if (runtime === undefined || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.admitCaptureCleanup(
				ctx,
				source === "publication" ? { consumerId: TOOL_CONSUMER, newOperationId } : undefined,
			);
		},
		admitViewerCommand,
		(ctx) => {
			const runtime = lifecycle.current();
			if (runtime === undefined || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.admitAgentRevocation(ctx);
		},
		options.backupUi ?? { hyperlinks: () => getCapabilities().hyperlinks, copyPath: copyToClipboard },
		columns,
	);
	const staticPreview = options.composition?.staticPreview;
	const presentPrivateReviewForm = privateReviewPresenter(pi);
	const nativeReview =
		options.composition?.nativeReview ??
		(presentPrivateReviewForm === undefined ? undefined : { pointIo: nodePiSavedPointIo });
	const lifecycle = registerPiAuthoringLifecycle(pi, {
		workspaceId: options.workspaceId ?? standaloneWorkspaceId,
		...(options.readCloneParent === undefined ? {} : { readCloneParent: options.readCloneParent }),
		...(options.createOptions === undefined ? {} : { createOptions: options.createOptions }),
		composition: {
			...options.composition,
			checks: options.composition?.checks ?? nodePreviewChecks(tmpdir()),
			...(nativeReview === undefined ? {} : { nativeReview: { ...nativeReview, replies } }),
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
					nativeViewerStart(
						() => context,
						() => lifecycle.current(),
						nativeReview === undefined ? undefined : options.viewerCommentTiming,
						columns,
					),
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
			try {
				await root.run((scope) => new ActiveUses(root).reapAbandoned(scope));
			} catch (error) {
				if (!(error instanceof LockTimeoutError && error.waitMs === 0)) {
					await Promise.allSettled([
						Promise.try(() => options.onDiagnostic?.(new ViewerCleanupError(errorCause(error)))),
					]);
				}
			}
			activeStore = { configuredPath: selected.storageRoot, storageId: root.identity.storageId, sessionId };
			return root;
		},
	});
	let admission: ArtefactToolAdmission | undefined = undefined;
	registerArtefactTool(pi, {
		check(ctx, input, signal) {
			const runtime = lifecycle.current();
			if (!runtime || activeStore?.sessionId !== ctx.sessionManager.getSessionId()) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.check(TOOL_CONSUMER, input, signal);
		},
		answer(ctx, operation, input, signal) {
			const runtime = lifecycle.current();
			if (
				!runtime ||
				activeStore?.sessionId !== ctx.sessionManager.getSessionId() ||
				operation.storageId !== activeStore.storageId
			) {
				throw new AuthoringAdmissionError("stale_runtime");
			}
			return runtime.answer(ctx, operation, input, signal);
		},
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
		columns,
		admitViewerCommand,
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
