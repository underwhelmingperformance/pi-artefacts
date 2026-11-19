import { resolve } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ArtefactSettings } from "../config/artefact-settings.ts";
import type { ArtefactSettingsContext, ArtefactSettingsIo } from "../config/artefact-settings.ts";
import { nativeArtefactSettingsIo } from "../config/native-settings-io.ts";
import { StoreRoot } from "../storage/store-root.ts";
import type { StoreRootOptions } from "../storage/store-root.ts";
import { registerArtefactConfigurationCommand } from "./artefact-configuration-command.ts";
import { registerPiAuthoringLifecycle } from "./authoring-runtime.ts";

export interface NativePiAuthoringOptions extends Omit<
	Parameters<typeof registerPiAuthoringLifecycle>[1],
	"openStore"
> {
	readonly storageRoot?: string;
	readonly getAgentDir?: () => string;
	readonly settingsIo?: ArtefactSettingsIo;
	readonly storeOptions?: StoreRootOptions;
	readonly openStore?: (storageRoot: string) => Promise<StoreRoot>;
}

/** Internal composition only; the installable extension and tool entrypoint are not advertised here. */
export function registerNativePiAuthoring(
	pi: Readonly<Pick<ExtensionAPI, "on" | "appendEntry" | "registerCommand" | "sendMessage">>,
	options: NativePiAuthoringOptions,
): ReturnType<typeof registerPiAuthoringLifecycle> {
	const settings = new ArtefactSettings({
		agentDir: resolve((options.getAgentDir ?? getAgentDir)()),
		io: options.settingsIo ?? nativeArtefactSettingsIo,
		...(options.storageRoot === undefined ? {} : { storageRoot: options.storageRoot }),
	});
	let context: ArtefactSettingsContext | undefined = undefined;
	let activeStorageRoot: string | undefined = undefined;
	// The lifecycle's registry context is deliberately narrower than the SDK's settings/trust context.
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
	});
	registerArtefactConfigurationCommand(pi, settings, () => activeStorageRoot);
	return registerPiAuthoringLifecycle(pi, {
		workspaceId: options.workspaceId,
		...(options.createOptions === undefined ? {} : { createOptions: options.createOptions }),
		...(options.composition === undefined ? {} : { composition: options.composition }),
		...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
		openStore: async () => {
			if (context === undefined) {
				throw new Error("Pi authoring has no session-start configuration context.");
			}
			const selected = await settings.resolve(context);
			const root = await (options.openStore?.(selected.storageRoot) ??
				StoreRoot.open(selected.storageRoot, options.storeOptions));
			activeStorageRoot = selected.storageRoot;
			return root;
		},
	});
}
