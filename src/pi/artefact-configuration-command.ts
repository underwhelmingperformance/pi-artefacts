import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ArtefactConfigurationError, MAX_STORAGE_ROOT_BYTES } from "../config/artefact-settings.ts";
import type {
	ArtefactConfiguration,
	ArtefactSettings,
	ArtefactSettingsContext,
	ResolvedArtefactSettings,
} from "../config/artefact-settings.ts";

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

export function registerArtefactConfigurationCommand(
	pi: Readonly<Pick<ExtensionAPI, "registerCommand" | "sendMessage">>,
	settings: ArtefactSettings,
	activeStorageRoot: () => string | undefined,
): void {
	pi.registerCommand("artefacts", {
		description:
			"View configuration, or save agent storageRoot: /artefacts config storageRoot <absolute path> (reload to apply; JSON/RPC or TUI only)",
		handler: async (args, ctx) => {
			if (ctx.mode === "print") {
				throw new ArtefactConfigurationCommandError(
					"/artefacts configuration does not support plain print mode. Use TUI, JSON or RPC.",
				);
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
