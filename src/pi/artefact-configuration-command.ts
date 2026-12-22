/// <reference lib="esnext.string" />

import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";

import { ArtefactConfigurationError, MAX_STORAGE_ROOT_BYTES } from "../config/artefact-settings.ts";
import type {
	ArtefactConfiguration,
	ArtefactSettings,
	ArtefactSettingsContext,
	ResolvedArtefactSettings,
} from "../config/artefact-settings.ts";
import { appDataInspectionSelection, appDataOperationRequest } from "../domain/app-data-selection.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import { AppDataConflictError } from "../domain/app-data.ts";
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import type { AppDataGrantApprovalPresenter } from "../server/app-data-grant-approval.ts";
import { AppDataAuthorityError } from "../service/app-data-service.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import { AppDataRemovalBusyError, AppDataRemovalUncertainError } from "../storage/app-data-store.ts";
import { errorCause } from "../storage/errors.ts";
import { catalogueCommand } from "./artefact-catalogue-command.ts";
import type { CatalogueClient, CatalogueResult } from "./artefact-catalogue-command.ts";
import { commandHelp, completeArtefacts, showHelp } from "./artefact-command-help.ts";
import { galleryCommand } from "./artefact-gallery-command.ts";
import type { GalleryCommandClient } from "./artefact-gallery-command.ts";
import { boundedTitle, confirmationLabel, displayTitle, publicationLabel } from "./artefact-title.ts";
import { chooseAppData, viewerCommand } from "./artefact-viewer-command.ts";
import { AppDataRemovalAuthorityUnavailableError, AppDataRemovalCancelledError } from "./authoring-runtime.ts";
import type {
	AppDataBackupPresentation,
	AppDataGrantPresentation,
	AppDataInspectionPresentation,
	AppDataRemovalPresentation,
	PiAuthoringRuntime,
} from "./authoring-runtime.ts";
import { captureCleanupCommand } from "./capture-cleanup-command.ts";
import type { AdmittedCaptureCleanup } from "./capture-cleanup.ts";
import { publishedContentUsageCommand } from "./published-content-usage-command.ts";
import type { PublishedContentUsageClient, PublishedContentUsageResult } from "./published-content-usage-command.ts";
import type { ReplyRequests } from "./reply-requests.ts";

interface ConfigurationView {
	readonly agentFile: string;
	readonly agent: ArtefactConfiguration;
	readonly effective: ResolvedArtefactSettings;
	readonly activeStorageRoot?: string;
	readonly reloadRequired: boolean;
}

type ConfigurationResult =
	| {
			readonly schemaVersion: 1;
			readonly ok: true;
			readonly action: "view" | "save";
			readonly configuration: ConfigurationView;
	  }
	| {
			readonly schemaVersion: 1;
			readonly ok: false;
			readonly error: { readonly code: "invalid_input" | "io" | "unavailable"; readonly message: string };
	  };

type ConfigurationCommand = { readonly action: "view" } | { readonly action: "save"; readonly storageRoot: string };

export class ArtefactConfigurationCommandError extends Error {
	override readonly name = "ArtefactConfigurationCommandError";
}

function parseCommand(args: string): ConfigurationCommand {
	if (
		typeof args !== "string" ||
		!args.isWellFormed() ||
		Buffer.byteLength(args, "utf8") > MAX_STORAGE_ROOT_BYTES + 64
	) {
		throw new ArtefactConfigurationCommandError("Configuration command input exceeds its limit.");
	}
	const text = args.trim();
	if (text === "config") {
		return { action: "view" };
	}
	const prefix = "config storageRoot ";
	if (text.startsWith(prefix)) {
		return { action: "save", storageRoot: text.slice(prefix.length) };
	}
	throw new ArtefactConfigurationCommandError(
		"Use /artefacts config or /artefacts config storageRoot <absolute path>.",
	);
}

function failure(error: unknown): ConfigurationResult {
	if (error instanceof ArtefactConfigurationCommandError) {
		return { schemaVersion: 1, ok: false, error: { code: "invalid_input", message: error.message } };
	}
	if (error instanceof ArtefactConfigurationError) {
		return {
			schemaVersion: 1,
			ok: false,
			error:
				error.kind === "invalid"
					? { code: "invalid_input", message: "Artefact configuration is invalid." }
					: { code: "io", message: "Artefact configuration could not be read or saved." },
		};
	}
	return {
		schemaVersion: 1,
		ok: false,
		error: { code: "unavailable", message: "Artefact configuration is unavailable." },
	};
}

async function configurationResult(
	settings: ArtefactSettings,
	ctx: ArtefactSettingsContext,
	args: string,
	activeStorageRoot: string | undefined,
): Promise<ConfigurationResult> {
	try {
		const command = parseCommand(args);
		// A save must not mask invalid selected project or agent settings.
		await settings.resolve(ctx);
		const agent =
			command.action === "save" ? await settings.saveStorageRoot(command.storageRoot) : await settings.agent();
		const effective = await settings.resolve(ctx);
		return {
			schemaVersion: 1,
			ok: true,
			action: command.action,
			configuration: {
				agentFile: settings.agentFile,
				agent,
				effective,
				...(activeStorageRoot === undefined ? {} : { activeStorageRoot }),
				reloadRequired: activeStorageRoot !== effective.storageRoot,
			},
		};
	} catch (error) {
		return failure(error);
	}
}

function terminalPath(path: string): string {
	return path.replaceAll(
		/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		(character) => `\\u{${character.codePointAt(0)?.toString(16)}}`,
	);
}

function settingsText({
	configuration: { effective, agent, activeStorageRoot, reloadRequired },
	action,
}: Extract<ConfigurationResult, { ok: true }>): string {
	const lines = [`Artefact storage (${effective.source})`, terminalPath(effective.storageRoot)];
	if (agent.storageRoot !== undefined && agent.storageRoot !== effective.storageRoot) {
		lines.push(`Agent setting overridden by ${effective.source} settings: ${terminalPath(agent.storageRoot)}`);
	}
	if (activeStorageRoot === undefined) {
		if (action === "save" && effective.source === "agent") {
			lines.push("Run /reload to open this directory.");
			return lines.join("\n");
		}
		lines.push(
			effective.source === "agent" || effective.source === "default"
				? "No store is open. Set a directory with /artefacts config storageRoot <absolute path> and run /reload."
				: `No store is open. Check the ${effective.source} storage directory and run /reload.`,
		);
		return lines.join("\n");
	}
	if (reloadRequired) {
		lines.push(
			`Currently using ${terminalPath(activeStorageRoot)}`,
			"Run /reload to switch stores. Existing files stay in place.",
			"Save private comments first. Reloading revokes viewer URLs and data permissions.",
		);
	} else if (effective.source === "agent" || effective.source === "default") {
		lines.push("Change with /artefacts config storageRoot <absolute path>.");
	}
	return lines.join("\n");
}

function dataLabel(title: string, selection: AppDataSelection, columns?: number) {
	const text = displayTitle(title);
	return `${columns === undefined ? text : boundedTitle(text, columns - 4)} · v${selection.ref.version}`;
}

export interface BackupFileUi {
	readonly hyperlinks: () => boolean;
	readonly copyPath: (path: string) => Promise<void>;
}

function parseAppDataCommandInput<Value>(args: string | AppDataSelection, parse: (input: unknown) => Value): Value {
	if (typeof args !== "string") {
		return parse(args);
	}
	if (Buffer.byteLength(requireWellFormedText(args), "utf8") > 512) {
		throw new InputValidationError("Application data command input exceeds its limit.");
	}
	return parse(JSON.parse(args) as unknown);
}

async function appDataCommand(
	args: string | AppDataSelection,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	inspect: (input: unknown, present: AppDataInspectionPresentation) => Promise<void>,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new ArtefactConfigurationCommandError("/artefacts data requires the native TUI.");
	}
	// Pi custom messages enter session history; inspection output stays in the captured native UI.
	const { ui } = ctx;
	const isCurrentUi = () => ctx.mode === "tui" && ctx.hasUI && ctx.ui === ui;
	const presentFailure = (error: unknown): void => {
		if (error instanceof AuthoringAdmissionError || !isCurrentUi()) {
			return;
		}
		ui.notify(
			error instanceof AppDataAuthorityError ? error.message : "Application data could not be inspected.",
			"error",
		);
	};
	let selection: ReturnType<typeof appDataInspectionSelection> | undefined = undefined;
	try {
		selection = validateInput(() => parseAppDataCommandInput(args, appDataInspectionSelection));
	} catch {
		ui.notify("Use /artefacts data to choose an artefact on this branch.", "error");
		return;
	}
	try {
		await inspect(selection, {
			failure: presentFailure,
			success: (value, title) => {
				if (!isCurrentUi()) {
					return;
				}
				const count = value.status === "missing" ? 0 : value.documentCount;
				const documents =
					count === 0 ? "No local documents yet." : `${count} local ${count === 1 ? "document" : "documents"}.`;
				ui.notify(`${dataLabel(title, selection)}\n${documents}`, "info");
			},
		});
	} catch (error) {
		if (!(error instanceof AuthoringAdmissionError)) {
			throw error;
		}
	}
}

async function appDataBackupCommand(
	args: string | AppDataSelection,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	backup: (input: unknown, present: AppDataBackupPresentation) => Promise<void>,
	files: BackupFileUi,
	columns: () => number,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new ArtefactConfigurationCommandError("/artefacts data-backup requires the native TUI.");
	}
	const { ui } = ctx;
	const isCurrentUi = () => ctx.mode === "tui" && ctx.hasUI && ctx.ui === ui;
	let request: ReturnType<typeof appDataOperationRequest> | undefined = undefined;
	try {
		request = validateInput(() => parseAppDataCommandInput(args, appDataOperationRequest));
	} catch {
		ui.notify("Use /artefacts data-backup to choose an artefact on this branch.", "error");
		return;
	}
	try {
		const { selection, operationId } = request;
		await backup(
			{ ...selection, ...(operationId === undefined ? {} : { operationId }) },
			{
				isCurrentUi,
				failure: (error) => {
					if (error instanceof AuthoringAdmissionError || !isCurrentUi()) {
						return;
					}
					let message = "Application data could not be backed up.";
					if (error instanceof AppDataAuthorityError) {
						({ message } = error);
					} else if (error instanceof AppDataConflictError) {
						message =
							error.kind === "operation"
								? "An installed application data backup already uses this operation ID for a different selection."
								: "Application data changed during backup. Retry to save the latest revision.";
					}
					ui.notify(message, "error");
				},
				success: async (receipt, title, { signal, requireOrigin }) => {
					if (!isCurrentUi()) {
						return;
					}
					const label = dataLabel(title, selection);
					if (!receipt) {
						ui.notify(`${label}\nNo local data yet. No backup created.`, "info");
						return;
					}
					const { documentCount, path } = receipt;
					const open = "Open backup";
					const link = files.hyperlinks() ? hyperlink(open, pathToFileURL(path).href) : open;
					const directory = terminalPath(dirname(path));
					const summaryAt = (location: string) =>
						[
							label,
							`Backed up ${documentCount} ${documentCount === 1 ? "document" : "documents"}.`,
							location,
							"Keep this file private. Open a copy in a text editor to read the documents. There is no restore command.",
						].join("\n");
					const summary = summaryAt(link === open ? directory : `${link} in ${directory}`);
					ui.notify(summary, "info");
					if (link !== open) {
						return;
					}
					const copy = "Copy backup path";
					const show = "Show backup path";
					const prompt = dataLabel(title, selection, columns());
					const options = { signal, blockedKind: "permission" } as const;
					const selected = await ui.select(`${prompt}\nFind the backup file`, ["Done", copy, show], options);
					requireOrigin();
					if (selected === show) {
						ui.notify(summaryAt(terminalPath(path)), "info");
						return;
					}
					if (selected !== copy) {
						return;
					}
					try {
						await files.copyPath(path);
					} catch {
						requireOrigin();
						const reveal = await ui.select("Backup saved, but Pi could not copy its path.", ["Done", show], options);
						requireOrigin();
						if (reveal === show) {
							ui.notify(summaryAt(terminalPath(path)), "info");
						}
						return;
					}
					requireOrigin();
					ui.notify(`${summary}\nBackup path copied.`, "info");
				},
			},
		);
	} catch (error) {
		if (!(error instanceof AuthoringAdmissionError)) {
			throw error;
		}
	}
}

function appDataRemovalFailure(error: unknown): string {
	if (error instanceof AppDataAuthorityError) {
		return error.message;
	}
	if (error instanceof AppDataRemovalBusyError) {
		return "Application data is busy. Retry removal when it is idle.";
	}
	if (error instanceof AppDataRemovalUncertainError) {
		return "Pi could not verify removal. Choose the same artefact in /artefacts data-remove to check the result before starting another review.";
	}
	if (error instanceof AppDataRemovalAuthorityUnavailableError) {
		return "Pi could not verify removal. Choose the same artefact in /artefacts data-remove to check for a recorded removal.";
	}
	if (error instanceof AppDataConflictError) {
		return error.kind === "operation"
			? "An application data removal already uses this operation ID for a different selection."
			: "Application data changed. Request a new review before removing it.";
	}
	return "Application data could not be removed.";
}

async function appDataRemovalCommand(
	args: string | AppDataSelection,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	remove: (input: unknown, present: AppDataRemovalPresentation) => Promise<void>,
	present: AppDataRemovalPresentation["confirm"] | undefined,
	columns: () => number,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new ArtefactConfigurationCommandError("/artefacts data-remove requires the native TUI.");
	}
	const { ui, signal } = ctx;
	if (signal?.aborted === true) {
		return;
	}
	if (!ctx.isIdle()) {
		ui.notify("Pi is busy. Retry /artefacts data-remove when Pi is idle.", "error");
		return;
	}
	const isCurrentUi = (): boolean => {
		try {
			return ctx.mode === "tui" && ctx.hasUI && ctx.ui === ui && ctx.signal === signal && ctx.isIdle();
		} catch {
			// Released Pi invalidates context getters when it disposes the extension runner.
			return false;
		}
	};
	let request: ReturnType<typeof appDataOperationRequest> | undefined = undefined;
	try {
		request = validateInput(() => parseAppDataCommandInput(args, appDataOperationRequest));
	} catch {
		ui.notify("Use /artefacts data-remove to choose an artefact on this branch.", "error");
		return;
	}
	const presentFailure = (error: unknown) => {
		if (!(error instanceof AuthoringAdmissionError) && isCurrentUi()) {
			ui.notify(appDataRemovalFailure(error), "error");
		}
	};
	const { selection, operationId } = request;
	const reviewPrevious: NonNullable<AppDataRemovalPresentation["reviewPrevious"]> = async ({
		title,
		removedAt,
		documentCount,
		canReview,
		signal: active,
	}) => {
		const when = new Date(removedAt).toISOString().slice(0, 19).replace("T", " ");
		const review = "Review current documents for removal";
		const selected = await ui.select(
			[
				dataLabel(title, selection, columns()),
				`Last removal for this selection in this session · ${when} UTC`,
				`Documents removed: ${documentCount}. All publications and backups remain.`,
			].join("\n"),
			canReview ? ["Done", review] : ["Done"],
			{ signal: active, blockedKind: "permission" },
		);
		return selected === review;
	};
	const cancellation = new AbortController();
	const dismissal = new AbortController();
	const dialogSignal = signal === undefined ? dismissal.signal : AbortSignal.any([signal, dismissal.signal]);
	let terminal: Promise<Readonly<Error> | undefined> = Promise.resolve(void 0);
	try {
		await remove(
			{ ...selection, ...(operationId === undefined ? {} : { operationId }) },
			{
				isCurrentUi,
				cancellation: cancellation.signal,
				...(typeof args === "string" ? {} : { reviewPrevious }),
				confirm: (approval) => {
					if (present === undefined) {
						throw new ArtefactConfigurationCommandError(
							"No browser opener is configured for application data removal.",
						);
					}
					// The terminal control outlives the browser form and its listener.
					terminal = (async () => {
						try {
							await ui.select(
								`${confirmationLabel(approval.display, selection.ref.version, ui, columns())}\nReview application data removal in your browser`,
								["Cancel removal"],
								{
									signal: dialogSignal,
									blockedKind: "permission",
								},
							);
						} catch (error) {
							if (dialogSignal.aborted && error === dialogSignal.reason) {
								return void 0;
							}
							const selectorFailure = errorCause(error);
							if (!dismissal.signal.aborted) {
								cancellation.abort(selectorFailure);
							}
							return selectorFailure;
						}
						if (!dialogSignal.aborted) {
							cancellation.abort(new AppDataRemovalCancelledError());
						}
						return void 0;
					})();
					return present(approval);
				},
				drainTerminal: () => {
					dismissal.abort();
					return terminal;
				},
				failure: presentFailure,
				success: (outcome, title) => {
					if (!isCurrentUi()) {
						return;
					}
					const label = dataLabel(title, selection);
					if (typeof outcome === "string") {
						const message = {
							missing: "No local data to remove.",
							expired: "Review expired. No data removed.",
							"not-removed": "The earlier request did not remove any data. Start a new review to remove it.",
						}[outcome];
						ui.notify(`${label}\n${message}`, "info");
						return;
					}
					const message =
						outcome.status === "removed"
							? "Application data removed."
							: "Application data removal already committed for this operation.";
					ui.notify(
						`${label}\n${message}\nDocuments removed: ${outcome.receipt.documentCount}. All publications and backups remain.`,
						"info",
					);
				},
			},
		);
	} catch (error) {
		presentFailure(error);
	}
}

async function appDataGrantCommand(
	args: string | AppDataSelection,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	grant: (input: unknown, present: AppDataGrantPresentation) => Promise<boolean>,
	confirm: AppDataGrantApprovalPresenter | undefined,
	columns: () => number,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new ArtefactConfigurationCommandError("/artefacts data-grant requires the native TUI.");
	}
	const { ui, signal } = ctx;
	if (signal?.aborted === true) {
		return;
	}
	if (!ctx.isIdle()) {
		ui.notify("Pi is busy. Retry /artefacts data-grant when Pi is idle.", "error");
		return;
	}
	const isCurrentUi = (): boolean => {
		try {
			return ctx.mode === "tui" && ctx.hasUI && ctx.ui === ui && ctx.signal === signal && ctx.isIdle();
		} catch {
			return false;
		}
	};
	let selection: ReturnType<typeof appDataInspectionSelection> | undefined = undefined;
	try {
		selection = validateInput(() => parseAppDataCommandInput(args, appDataInspectionSelection));
	} catch {
		ui.notify("Use /artefacts data-grant to choose an artefact on this branch.", "error");
		return;
	}
	if (confirm === undefined) {
		ui.notify("No browser opener is configured for application data approval.", "error");
		return;
	}
	const cancellation = new AbortController();
	const cancelled = new DOMException("Application data grant cancelled", "AbortError");
	try {
		let label = "";
		const granted = await grant(selection, {
			isCurrentUi,
			cancellation: cancellation.signal,
			confirm: async (approval) => {
				approval.requireCurrent();
				label = publicationLabel(approval.display, selection.ref.version);
				const prompt = confirmationLabel(approval.display, selection.ref.version, ui, columns());
				const dismissal = new AbortController();
				const dialogSignal = AbortSignal.any([approval.signal, dismissal.signal]);
				const terminal = (async () => {
					try {
						await ui.select(`${prompt}\nReview application data access in your browser`, ["Cancel grant"], {
							signal: dialogSignal,
							blockedKind: "permission",
						});
					} catch (error) {
						if (dialogSignal.aborted && error === dialogSignal.reason) {
							return {};
						}
						const selectorFailure = errorCause(error);
						cancellation.abort(selectorFailure);
						return { selectorFailure };
					}
					if (!dialogSignal.aborted) {
						cancellation.abort(cancelled);
					}
					return {};
				})();
				const [decision] = await Promise.allSettled([Promise.try(() => confirm(approval))]);
				dismissal.abort();
				const { selectorFailure: terminalFailure } = await terminal;
				if (decision.status === "rejected") {
					const reviewFailure = errorCause(decision.reason);
					if (terminalFailure !== undefined && reviewFailure !== terminalFailure) {
						throw new AggregateError([reviewFailure, terminalFailure], "Grant review and terminal control failed", {
							cause: reviewFailure,
						});
					}
					throw reviewFailure;
				}
				if (terminalFailure !== undefined) {
					throw terminalFailure;
				}
				return decision.value;
			},
		});
		if (granted && isCurrentUi()) {
			ui.notify(`${label}\nThe agent can read local documents. Revoke access with /artefacts data-grant.`, "info");
		}
	} catch (error) {
		if (!isCurrentUi() || error === cancelled || error instanceof AuthoringAdmissionError) {
			return;
		}
		ui.notify(
			error instanceof AppDataAuthorityError ? error.message : "Application data access could not be granted.",
			"error",
		);
	}
}

export function registerArtefactConfigurationCommand(
	pi: Readonly<Pick<ExtensionAPI, "registerCommand" | "sendMessage">>,
	replies: ReplyRequests,
	settings: ArtefactSettings,
	activeStorageRoot: () => string | undefined,
	sessionTransitioning: () => boolean,
	resolveCommandClient: (
		ctx: ReadonlyDeep<ExtensionCommandContext>,
		consumer: "artefact-catalogue-command" | "artefact-gallery-command",
	) => CatalogueClient & PublishedContentUsageClient & GalleryCommandClient,
	inspectAppData: (
		ctx: ReadonlyDeep<ExtensionCommandContext>,
		input: unknown,
		present: AppDataInspectionPresentation,
	) => Promise<void>,
	backupAppData: (
		ctx: ReadonlyDeep<ExtensionCommandContext>,
		input: unknown,
		present: AppDataBackupPresentation,
	) => Promise<void>,
	removeAppData: (
		ctx: ReadonlyDeep<ExtensionCommandContext>,
		input: unknown,
		present: AppDataRemovalPresentation,
	) => Promise<void>,
	presentAppDataRemoval: AppDataRemovalPresentation["confirm"] | undefined,
	grantAppData: (
		ctx: ReadonlyDeep<ExtensionCommandContext>,
		input: unknown,
		present: AppDataGrantPresentation,
	) => Promise<boolean>,
	presentAppDataGrant: AppDataGrantApprovalPresenter | undefined,
	admitCaptureCleanup: (ctx: ReadonlyDeep<ExtensionCommandContext>, source?: "publication") => AdmittedCaptureCleanup,
	admitViewerCommand: PiAuthoringRuntime["admitViewerCommand"],
	admitAgentRevocation: PiAuthoringRuntime["admitAgentRevocation"],
	backupUi: BackupFileUi,
	columns: () => number,
): void {
	let browsing = false;
	const command = {
		description: "Find and open local artefacts",
		getArgumentCompletions: completeArtefacts,
		handler: async (args: string, ctx: ReadonlyDeep<ExtensionCommandContext>): Promise<void> => {
			const text = args.trim();
			replies.commandStarted(ctx);
			const interactive = ctx.mode === "tui" && ctx.hasUI;
			if (interactive && (text === "help" || text.startsWith("help "))) {
				await showHelp(text.slice(4).trim(), ctx);
				return;
			}
			const help = commandHelp(text, interactive);
			if (help !== undefined) {
				const { message, ok } = help;
				if (ctx.mode === "print" || (ctx.mode === "tui" && !ctx.hasUI)) {
					throw new ArtefactConfigurationCommandError(
						ctx.mode === "print"
							? "Use the artefact list tool in plain print mode. Open the Pi terminal for the interactive picker."
							: message,
					);
				}
				if (ctx.mode === "tui") {
					ctx.ui.notify(message, ok ? "info" : "error");
					return;
				}
				const details = ok
					? { schemaVersion: 1, ok: true, action: "help", message }
					: { schemaVersion: 1, ok: false, error: { code: "invalid_input", message } };
				pi.sendMessage(
					{ customType: "pi-artefacts:help", content: message, display: true, details },
					{ triggerTurn: false },
				);
				return;
			}
			const [action] = text.split(" ", 1);
			const dataAction =
				action === "data" || action === "data-backup" || action === "data-remove" || action === "data-grant";
			const dataPicker = dataAction && action === text && ctx.mode === "tui" && ctx.hasUI;
			if ((text === "" || dataPicker) && activeStorageRoot() === undefined) {
				if (ctx.signal?.aborted !== true && !sessionTransitioning() && (!dataPicker || ctx.isIdle())) {
					ctx.ui.notify(
						"Artefact storage is unavailable. Check /artefacts config, correct the storage directory and run /reload. Use /artefacts help for commands.",
						"error",
					);
				}
				return;
			}
			if ((action === "open" || action === "list") && ctx.mode === "tui" && ctx.hasUI) {
				const query = text.slice(action.length).trim();
				if (query !== "" && (action === "open" || !query.startsWith("{"))) {
					await command.handler(`list ${JSON.stringify({ scope: "workspace", query })}`, ctx);
					return;
				}
			}
			if (action === "" || action === "open" || action === "close") {
				await viewerCommand(
					action === "" ? "picker" : action,
					text.slice(action.length).trim(),
					ctx,
					() => admitViewerCommand(ctx),
					(next) => command.handler(next, ctx),
					columns,
				);
				return;
			}
			if (text === "gallery" || text.startsWith("gallery ")) {
				await galleryCommand(text.slice(7).trim(), ctx, () => resolveCommandClient(ctx, "artefact-gallery-command"));
				return;
			}
			if (dataAction) {
				let input: string | AppDataSelection = text.slice(action.length).trim();
				if (input === "" && ctx.mode === "tui" && ctx.hasUI) {
					if (ctx.signal?.aborted === true) {
						return;
					}
					const { ui } = ctx;
					try {
						const access = action === "data-grant" ? await admitAgentRevocation(ctx) : undefined;
						if (access) {
							const choose = "Review another artefact";
							const revoke = "Revoke agent access";
							const idle = ctx.isIdle();
							const status = access.verified ? "Agent read permission" : "Unverified agent read permission";
							const choice = await ui.select(
								`${status} · ${confirmationLabel(access, access.version, ui, columns())}`,
								idle ? [revoke, choose] : [revoke],
								{ signal: access.signal, blockedKind: "permission" },
							);
							access.requireOrigin();
							if (choice === revoke) {
								access.revoke();
								ui.notify("Agent read access revoked. Previously shared values may remain in the transcript.", "info");
								return;
							}
							if (!idle || choice !== choose) {
								return;
							}
						}
						if (!ctx.isIdle()) {
							ui.notify(`Pi is busy. Retry /artefacts ${action} when Pi is idle.`, "error");
							return;
						}
						const admission = admitViewerCommand(ctx);
						try {
							const selection = await chooseAppData(action, ui, admission, columns);
							admission.requireOrigin();
							if (!selection) {
								return;
							}
							input = selection;
						} catch (error) {
							admission.requireOrigin();
							if (!(error instanceof AuthoringAdmissionError)) {
								ui.notify("Pi could not list artefacts on this branch.", "error");
							}
							return;
						}
					} catch (error) {
						if (error instanceof AuthoringAdmissionError) {
							return;
						}
						throw error;
					}
				}
				switch (action) {
					case "data": {
						return appDataCommand(input, ctx, (selection, present) => inspectAppData(ctx, selection, present));
					}
					case "data-backup": {
						return appDataBackupCommand(
							input,
							ctx,
							(selection, present) => backupAppData(ctx, selection, present),
							backupUi,
							columns,
						);
					}
					case "data-remove": {
						return appDataRemovalCommand(
							input,
							ctx,
							(selection, present) => removeAppData(ctx, selection, present),
							presentAppDataRemoval,
							columns,
						);
					}
					case "data-grant": {
						return appDataGrantCommand(
							input,
							ctx,
							(selection, present) => grantAppData(ctx, selection, present),
							presentAppDataGrant,
							columns,
						);
					}
				}
			}
			if (action === "cleanup") {
				const source = text.slice(action.length).trim();
				if (source !== "" && source !== "publications") {
					const message =
						"Use /artefacts cleanup for temporary draft copies or /artefacts cleanup publications for staging files.";
					if (ctx.mode !== "tui" || !ctx.hasUI) {
						throw new ArtefactConfigurationCommandError(message);
					}
					ctx.ui.notify(message, "error");
					return;
				}
				await captureCleanupCommand(source === "publications" ? "publication" : "draft", ctx, (kind) =>
					admitCaptureCleanup(ctx, kind),
				);
				return;
			}
			const list = text === "list" || text.startsWith("list ");
			const usage = text === "usage" || text.startsWith("usage ");
			if (ctx.mode === "print" && usage) {
				throw new ArtefactConfigurationCommandError(
					"/artefacts usage does not support plain print mode. Use TUI, JSON or RPC.",
				);
			}
			if (ctx.mode === "print") {
				throw new ArtefactConfigurationCommandError(
					list
						? "/artefacts list does not support plain print mode. Use the artefact list tool, TUI, JSON or RPC."
						: "/artefacts configuration does not support plain print mode. Use TUI, JSON or RPC.",
				);
			}
			if (list || usage) {
				if (ctx.signal?.aborted === true || sessionTransitioning()) {
					return;
				}
				const present = (result: CatalogueResult | PublishedContentUsageResult): void => {
					const content = JSON.stringify(result, undefined, 2);
					if (ctx.mode === "tui") {
						ctx.ui.notify(result.ok ? content : result.error.message, result.ok ? "info" : "error");
						return;
					}
					pi.sendMessage(
						{
							customType: usage ? "pi-artefacts:published-content-usage" : "pi-artefacts:catalogue",
							content,
							display: true,
							details: result,
						},
						{ triggerTurn: false },
					);
				};
				if (browsing) {
					present({
						schemaVersion: 1,
						ok: false,
						error: {
							code: "session_busy",
							message: "A library command is already open. Close it before trying again.",
						},
					});
					return;
				}
				browsing = true;
				try {
					const browse = usage ? publishedContentUsageCommand : catalogueCommand;
					await browse(
						text.slice(usage ? 5 : 4).trim(),
						() => resolveCommandClient(ctx, "artefact-catalogue-command"),
						present,
						ctx.mode === "tui" ? ctx.ui : undefined,
					);
				} finally {
					browsing = false;
				}
				return;
			}
			const result = await configurationResult(settings, ctx, args, activeStorageRoot());
			if (ctx.mode === "tui") {
				ctx.ui.notify(result.ok ? settingsText(result) : result.error.message, result.ok ? "info" : "error");
				return;
			}
			const content = JSON.stringify(result, undefined, 2);
			pi.sendMessage(
				{ customType: "pi-artefacts:configuration", content, display: true, details: result },
				{ triggerTurn: false },
			);
		},
	};
	pi.registerCommand("artefacts", command);
}
