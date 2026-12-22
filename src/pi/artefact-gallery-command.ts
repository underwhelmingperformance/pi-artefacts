import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import type { Scope } from "../api/types.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import type { AdmittedGalleryLaunch, AuthoringClient, GalleryLaunchResult } from "./authoring-runtime.ts";

export type GalleryCommandClient = Pick<AuthoringClient, "signal" | "admitGalleryLaunch">;

export class ArtefactGalleryCommandError extends Error {
	override readonly name = "ArtefactGalleryCommandError";
}

export function libraryScope(scope: Scope): string {
	return { session: "this session", workspace: "this workspace", global: "all workspaces" }[scope];
}

export function galleryLaunchInstruction(scope: Scope) {
	return `In the Pi TUI, type /artefacts gallery ${scope}. A browser opener must be available.` as const;
}

export async function galleryCommand(
	args: string,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	resolve: () => GalleryCommandClient,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new ArtefactGalleryCommandError("/artefacts gallery requires the local Pi TUI.");
	}
	const { signal, ui } = ctx;
	const isCommandOriginActive = (): boolean =>
		ctx.mode === "tui" && ctx.hasUI && ctx.ui === ui && ctx.signal === signal && signal?.aborted !== true;
	const notifyFailure = (): void => {
		if (isCommandOriginActive()) {
			ui.notify("Pi could not send the library to your browser. Use /artefacts list to browse in Pi.", "error");
		}
	};
	if (signal?.aborted === true) {
		return;
	}
	if (!ctx.isIdle() && signal === undefined) {
		ui.notify("Pi is busy. Retry /artefacts gallery when Pi is idle.", "error");
		return;
	}
	const scope = args === "" ? "session" : args;
	if (scope !== "session" && scope !== "workspace" && scope !== "global") {
		ui.notify("Use /artefacts gallery [session|workspace|global].", "error");
		return;
	}
	let client: GalleryCommandClient | undefined = undefined;
	try {
		client = resolve();
	} catch (error) {
		if (!(error instanceof AuthoringCallCancelledError)) {
			notifyFailure();
		}
		return;
	}
	let admission: AdmittedGalleryLaunch | undefined = undefined;
	let launch: GalleryLaunchResult = "failed";
	try {
		admission = client.admitGalleryLaunch(scope, { signal: client.signal }, isCommandOriginActive);
		launch = await admission.launch();
	} catch (error) {
		if (error instanceof AuthoringAdmissionError || error instanceof AuthoringCallCancelledError) {
			await admission?.revoke();
			return;
		}
	}
	try {
		admission?.accept(launch);
	} catch {
		await admission?.revoke();
		return;
	}
	if (launch === "opened") {
		ui.notify(`Sent the library for ${libraryScope(scope)} to your browser.`, "info");
	} else if (launch === "unavailable") {
		ui.notify("No browser opener is configured. Use /artefacts list to browse the library in Pi.", "error");
	} else {
		notifyFailure();
	}
}
