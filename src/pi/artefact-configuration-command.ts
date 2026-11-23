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
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { AppDataAuthorityError, appDataInspectionSelection } from "../service/app-data-service.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import { catalogueCommand } from "./artefact-catalogue-command.ts";
import type { CatalogueClient, CatalogueResult } from "./artefact-catalogue-command.ts";
import { galleryCommand } from "./artefact-gallery-command.ts";
import type { GalleryCommandClient } from "./artefact-gallery-command.ts";
import type { AppDataInspectionPresentation } from "./authoring-runtime.ts";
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
	if (text === "" || text === "config") {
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
		selection = validateInput(() => {
			if (Buffer.byteLength(requireWellFormedText(args), "utf8") > 512) {
				throw new InputValidationError("Application data command input exceeds its limit.");
			}
			return appDataInspectionSelection(JSON.parse(args) as unknown);
		});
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

export function registerArtefactConfigurationCommand(
	pi: Readonly<Pick<ExtensionAPI, "registerCommand" | "sendMessage">>,
	settings: ArtefactSettings,
	activeStorageRoot: () => string | undefined,
	resolveCommandClient: (
		ctx: ReadonlyDeep<ExtensionCommandContext>,
		consumer: "artefact-catalogue-command" | "artefact-gallery-command",
	) => CatalogueClient & PublishedContentUsageClient & GalleryCommandClient,
	inspectAppData: (
		ctx: ReadonlyDeep<ExtensionCommandContext>,
		input: unknown,
		present: AppDataInspectionPresentation,
	) => Promise<void>,
): void {
	let browsing = false;
	pi.registerCommand("artefacts", {
		description:
			"Open the read-only browser gallery: /artefacts gallery [session|workspace|global] (TUI only); inspect application data metadata: /artefacts data <JSON bindingId, expectedBindingGeneration, ref> (native TUI, originating binding only); artefact content usage: /artefacts usage [JSON scope]; browse metadata: /artefacts list [JSON selection]; view configuration: /artefacts config; save agent storageRoot: /artefacts config storageRoot <absolute path> (reload to apply; JSON/RPC or TUI only)",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (text === "gallery" || text.startsWith("gallery ")) {
				await galleryCommand(text.slice(7).trim(), ctx, () => resolveCommandClient(ctx, "artefact-gallery-command"));
				return;
			}
			if (text === "data" || text.startsWith("data ")) {
				await appDataCommand(text.slice(4).trim(), ctx, (input, present) => inspectAppData(ctx, input, present));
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
				if (ctx.signal?.aborted === true || (!ctx.isIdle() && ctx.signal === undefined)) {
					return;
				}
				const present = (result: CatalogueResult | PublishedContentUsageResult): void => {
					const content = JSON.stringify(result, undefined, 2);
					if (ctx.mode === "tui") {
						ctx.ui.notify(content, result.ok ? "info" : "error");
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
					const command = usage ? publishedContentUsageCommand : catalogueCommand;
					await command(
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
			const content = JSON.stringify(result, undefined, 2);
			if (ctx.mode === "tui") {
				ctx.ui.notify(content, result.ok ? "info" : "error");
				return;
			}
			pi.sendMessage(
				{ customType: "pi-artefacts:configuration", content, display: true, details: result },
				{ triggerTurn: false },
			);
		},
	});
}
