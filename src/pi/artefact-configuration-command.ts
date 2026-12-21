/// <reference lib="esnext.string" />

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { ArtefactConfigurationError, MAX_STORAGE_ROOT_BYTES } from "../config/artefact-settings.ts";
import type {
	ArtefactConfiguration,
	ArtefactSettings,
	ArtefactSettingsContext,
	ResolvedArtefactSettings,
} from "../config/artefact-settings.ts";
import { appDataInspectionSelection, appDataOperationRequest } from "../domain/app-data-selection.ts";
import { AppDataConflictError } from "../domain/app-data.ts";
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import type { AppDataGrantApprovalPresenter } from "../server/app-data-grant-approval.ts";
import { AppDataAuthorityError } from "../service/app-data-service.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import { AppDataRemovalBusyError, AppDataRemovalUncertainError } from "../storage/app-data-store.ts";
import { errorCause } from "../storage/errors.ts";
import { catalogueCommand } from "./artefact-catalogue-command.ts";
import type { CatalogueClient, CatalogueResult } from "./artefact-catalogue-command.ts";
import { commandHelp, completeArtefacts } from "./artefact-command-help.ts";
import { galleryCommand } from "./artefact-gallery-command.ts";
import type { GalleryCommandClient } from "./artefact-gallery-command.ts";
import { viewerCommand } from "./artefact-viewer-command.ts";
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

function parseAppDataCommandInput<Value>(args: string, parse: (input: unknown) => Value): Value {
	if (Buffer.byteLength(requireWellFormedText(args), "utf8") > 512) {
		throw new InputValidationError("Application data command input exceeds its limit.");
	}
	return parse(JSON.parse(args) as unknown);
}

async function appDataCommand(
	args: string,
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
		ui.notify(
			"Use /artefacts data <JSON object with bindingId, expectedBindingGeneration and ref {artefactId, version}>.",
			"error",
		);
		return;
	}
	try {
		await inspect(selection, {
			failure: presentFailure,
			success: (value) => {
				if (!isCurrentUi()) {
					return;
				}
				ui.notify(
					value.status === "missing"
						? "Application data: missing"
						: [
								"Application data: present",
								`Documents: ${value.documentCount}`,
								`Incarnation: ${value.incarnation}`,
								`Revision: ${value.revision}`,
							].join("\n"),
					"info",
				);
			},
		});
	} catch (error) {
		if (!(error instanceof AuthoringAdmissionError)) {
			throw error;
		}
	}
}

async function appDataBackupCommand(
	args: string,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	backup: (input: unknown, present: AppDataBackupPresentation) => Promise<void>,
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
		ui.notify(
			"Use /artefacts data-backup <JSON object with bindingId, expectedBindingGeneration, ref {artefactId, version}, and optional operationId>.",
			"error",
		);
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
				success: (receipt) => {
					if (!isCurrentUi()) {
						return;
					}
					ui.notify(
						receipt === undefined
							? "Application data: missing; no backup created"
							: [
									`Application data backup: ${receipt.path}`,
									`Operation: ${receipt.operationId}`,
									`Documents: ${receipt.documentCount}`,
									`Incarnation: ${receipt.incarnation}`,
									`Revision: ${receipt.revision}`,
									`Bytes: ${receipt.bytes}`,
									`SHA-256: ${receipt.sha256}`,
								].join("\n"),
						"info",
					);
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
	if (error instanceof AppDataAuthorityError || error instanceof AppDataRemovalAuthorityUnavailableError) {
		return error.message;
	}
	if (error instanceof AppDataRemovalBusyError) {
		return "Application data is busy. Retry removal when it is idle.";
	}
	if (error instanceof AppDataRemovalUncertainError) {
		return `Application data removal could not be verified. Retry the exact selection with operation ID ${error.operationId}.`;
	}
	if (error instanceof AppDataConflictError) {
		return error.kind === "operation"
			? "An application data removal already uses this operation ID for a different selection."
			: "Application data changed. Request a new review before removing it.";
	}
	return "Application data could not be removed.";
}

async function appDataRemovalCommand(
	args: string,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	remove: (input: unknown, present: AppDataRemovalPresentation) => Promise<void>,
	present: AppDataRemovalPresentation["confirm"] | undefined,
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
		ui.notify(
			"Use /artefacts data-remove <JSON object with bindingId, expectedBindingGeneration, ref {artefactId, version}, and optional operationId>.",
			"error",
		);
		return;
	}
	const presentFailure = (error: unknown) => {
		if (!(error instanceof AuthoringAdmissionError) && isCurrentUi()) {
			ui.notify(appDataRemovalFailure(error), "error");
		}
	};
	const { selection, operationId } = request;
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
				confirm: (approval) => {
					if (present === undefined) {
						throw new ArtefactConfigurationCommandError(
							"No browser opener is configured for application data removal.",
						);
					}
					// The terminal control outlives the browser form and its listener.
					terminal = (async () => {
						try {
							await ui.select("Review application data removal in your browser", ["Cancel removal"], {
								signal: dialogSignal,
								blockedKind: "permission",
							});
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
				success: (outcome) => {
					if (!isCurrentUi()) {
						return;
					}
					const status = typeof outcome === "string" ? outcome : outcome.status;
					const receipt = typeof outcome === "string" ? undefined : outcome.receipt;
					const message = {
						expired: "Application data removal review expired; nothing removed.",
						missing: "Application data: missing; nothing removed",
						removed: "Application data removed.",
						replayed: "Application data removal already committed for this operation.",
					}[status];
					ui.notify(
						receipt === undefined
							? message
							: [
									message,
									`Operation: ${receipt.operationId}`,
									`Documents: ${receipt.documentCount}`,
									`Incarnation: ${receipt.incarnation}`,
									`Revision: ${receipt.revision}`,
								].join("\n"),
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
	args: string,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	grant: (input: unknown, present: AppDataGrantPresentation) => Promise<boolean>,
	confirm: AppDataGrantApprovalPresenter | undefined,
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
		ui.notify(
			"Use /artefacts data-grant <JSON object with bindingId, expectedBindingGeneration and ref {artefactId, version}>.",
			"error",
		);
		return;
	}
	if (confirm === undefined) {
		ui.notify("No browser opener is configured for application data approval.", "error");
		return;
	}
	const cancellation = new AbortController();
	const cancelled = new DOMException("Application data grant cancelled", "AbortError");
	try {
		const granted = await grant(selection, {
			isCurrentUi,
			cancellation: cancellation.signal,
			confirm: async (approval) => {
				approval.requireCurrent();
				const dismissal = new AbortController();
				const dialogSignal = AbortSignal.any([approval.signal, dismissal.signal]);
				const terminal = (async () => {
					try {
						await ui.select("Review application data access in your browser", ["Cancel grant"], {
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
			ui.notify("Agent read access to application data granted for this version and binding.", "info");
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
): void {
	let browsing = false;
	const command = {
		description: "Find and open local artefacts",
		getArgumentCompletions: completeArtefacts,
		handler: async (args: string, ctx: ReadonlyDeep<ExtensionCommandContext>): Promise<void> => {
			const text = args.trim();
			const help = commandHelp(text, ctx.mode === "tui" && ctx.hasUI);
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
			if (text === "" && activeStorageRoot() === undefined) {
				if (ctx.signal?.aborted !== true && !sessionTransitioning()) {
					ctx.ui.notify(
						"Artefact storage is unavailable. Check /artefacts config, correct the storage directory and run /reload. Use /artefacts help for commands.",
						"error",
					);
				}
				return;
			}
			const [action] = text.split(" ", 1);
			if ((action === "open" || action === "list") && ctx.mode === "tui" && ctx.hasUI) {
				const query = text.slice(action.length).trim();
				if (query !== "" && !query.startsWith("{")) {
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
				);
				return;
			}
			if (text === "gallery" || text.startsWith("gallery ")) {
				await galleryCommand(text.slice(7).trim(), ctx, () => resolveCommandClient(ctx, "artefact-gallery-command"));
				return;
			}
			if (text === "data" || text.startsWith("data ")) {
				await appDataCommand(text.slice(4).trim(), ctx, (input, present) => inspectAppData(ctx, input, present));
				return;
			}
			if (text === "data-backup" || text.startsWith("data-backup ")) {
				await appDataBackupCommand(text.slice("data-backup".length).trim(), ctx, (input, present) =>
					backupAppData(ctx, input, present),
				);
				return;
			}
			const dataRemove = "data-remove";
			if (text === dataRemove || text.startsWith(`${dataRemove} `)) {
				await appDataRemovalCommand(
					text.slice(dataRemove.length).trim(),
					ctx,
					(input, present) => removeAppData(ctx, input, present),
					presentAppDataRemoval,
				);
				return;
			}
			const dataGrant = "data-grant";
			if (text === dataGrant || text.startsWith(`${dataGrant} `)) {
				await appDataGrantCommand(
					text.slice(dataGrant.length).trim(),
					ctx,
					(input, present) => grantAppData(ctx, input, present),
					presentAppDataGrant,
				);
				return;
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
						error: { code: "session_busy", message: "A catalogue command is already open. Close it before reopening." },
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
