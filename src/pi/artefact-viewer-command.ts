import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import { ViewerCloseError } from "../service/static-previews.ts";
import type { OpenViewer } from "../service/static-previews.ts";
import type { PiAuthoringRuntime } from "./authoring-runtime.ts";

type ViewerClose = Readonly<ReturnType<PiAuthoringRuntime["admitViewerClose"]>>;
type ViewerUi = Readonly<Pick<ExtensionUIContext, "select" | "notify">>;
const pageSize = 10;

class ViewerCommandError extends Error {
	override readonly name = "ViewerCommandError";
}

function label({ port, target }: OpenViewer, index: number): string {
	const description = typeof target === "string" ? `Gallery (${target})` : `Version ${target.version}`;
	return `${index + 1}. ${port === "" ? "" : `Port ${port} · `}${description}`;
}

async function chooseViewer(ui: ViewerUi, admission: ViewerClose, offset = 0): Promise<void> {
	const { signal, requireOrigin } = admission;
	requireOrigin();
	const page = admission
		.viewers()
		.drop(offset)
		.take(pageSize + 1)
		.toArray();
	if (page.length === 0) {
		if (offset > 0) {
			return chooseViewer(ui, admission);
		}
		ui.notify("No viewers available to close.", "info");
		return;
	}
	const labels = page.slice(0, pageSize).map((viewer, index) => label(viewer, offset + index));
	const choices = [...labels];
	if (page.length > pageSize) {
		choices.push("Next page");
	}
	if (offset > 0) {
		choices.push("Previous page");
	}
	const selected = await ui.select("Choose a viewer to close", choices, { signal });
	requireOrigin();
	if (selected === undefined) {
		return;
	}
	if (selected === "Next page" && page.length > pageSize) {
		return chooseViewer(ui, admission, offset + pageSize);
	}
	if (selected === "Previous page" && offset > 0) {
		return chooseViewer(ui, admission, offset - pageSize);
	}
	const viewer = page[labels.indexOf(selected)];
	if (!viewer) {
		return;
	}
	const decision = await ui.select(
		`Close this viewer?\n${selected}\nAll tabs using this URL will lose access. Save or copy any unfinished comments first.`,
		["Keep open", "Close viewer"],
		{ signal, blockedKind: "permission" },
	);
	if (decision !== "Close viewer") {
		return;
	}
	try {
		const closed = await admission.close(viewer);
		requireOrigin();
		ui.notify(closed ? "Viewer closed." : "This viewer is no longer open.", "info");
	} catch (error) {
		requireOrigin();
		if (!(error instanceof ViewerCloseError)) {
			throw error;
		}
		if (error.retryable) {
			const retry = admission.viewers().some((candidate) => candidate === viewer)
				? "Retry /artefacts close."
				: "Pi will retry during shutdown.";
			ui.notify(`Could not close the viewer. ${retry}`, "error");
			return;
		}
		const cleanup = typeof viewer.target === "string" ? "" : " Any remaining version pins need separate cleanup.";
		ui.notify(`Viewer closed, but cleanup failed. Restart Pi to release the store lease.${cleanup}`, "error");
	}
}

export async function closeViewerCommand(
	args: string,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	admit: () => ViewerClose,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new ViewerCommandError("/artefacts close requires the local Pi TUI.");
	}
	if (ctx.signal?.aborted === true) {
		return;
	}
	const { ui } = ctx;
	if (args !== "") {
		ui.notify("Use /artefacts close to select a viewer.", "error");
		return;
	}
	if (!ctx.isIdle()) {
		ui.notify("Pi is busy. Retry /artefacts close when Pi is idle.", "error");
		return;
	}
	try {
		await chooseViewer(ui, admit());
	} catch (error) {
		if (!(error instanceof AuthoringAdmissionError)) {
			throw error;
		}
	}
}
