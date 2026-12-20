import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { ViewerCloseError } from "../service/static-previews.ts";
import type { OpenViewer } from "../service/static-previews.ts";
import type { PiAuthoringRuntime } from "./authoring-runtime.ts";

type ViewerAdmission = Readonly<ReturnType<PiAuthoringRuntime["admitViewerCommand"]>>;
type ViewerUi = Readonly<Pick<ExtensionUIContext, "select" | "notify">>;
const pageSize = 10;

class ViewerCommandError extends Error {
	override readonly name = "ViewerCommandError";
}

function label({ port, target }: OpenViewer, index: number): string {
	const description = typeof target === "string" ? `Gallery (${target})` : `Version ${target.version}`;
	return `${index + 1}. ${port === "" ? "" : `Port ${port} · `}${description}`;
}

async function chooseViewer(ui: ViewerUi, admission: ViewerAdmission, offset = 0): Promise<void> {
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
		ui.notify("Viewer closed, but cleanup failed. Restart Pi to release any remaining file locks.", "error");
	}
}

const publishedPageSize = 5;

function previewTitle(title: string): string {
	const text = title.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
	let preview = "";
	for (const { segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
		if (preview.length + segment.length > 35) {
			return `${preview}…`;
		}
		preview += segment;
	}
	return preview || "Untitled artefact";
}

async function chooseArtefact(ui: ViewerUi, admission: ViewerAdmission, offset = 0): Promise<void> {
	const { signal, requireOrigin } = admission;
	const { entries, more } = await admission.published(offset, publishedPageSize);
	requireOrigin();
	if (entries.length === 0) {
		ui.notify("No published artefacts on this branch.", "info");
		return;
	}
	const labels = entries.map(
		({ binding, title, version }, index) =>
			`${offset + index + 1}. ${previewTitle(title)} · v${version} · ${binding.id.slice(-8)}`,
	);
	const choices = [...labels];
	if (more) {
		choices.push("Next page");
	}
	if (offset > 0) {
		choices.push("Previous page");
	}
	const selected = await ui.select("Choose a published artefact to open", choices, { signal });
	requireOrigin();
	if (selected === undefined) {
		return;
	}
	if (selected === "Next page" && more) {
		return chooseArtefact(ui, admission, offset + publishedPageSize);
	}
	if (selected === "Previous page" && offset > 0) {
		return chooseArtefact(ui, admission, offset - publishedPageSize);
	}
	const entry = entries[labels.indexOf(selected)];
	if (entry === undefined) {
		return;
	}
	const preview = admission.open(entry.binding);
	if (preview === undefined) {
		ui.notify("No browser opener is configured for artefacts.", "error");
		return;
	}
	let accepted = false;
	try {
		const receipt = await preview.receipt;
		if (receipt.launch === "opened") {
			preview.accept();
			accepted = true;
		}
	} finally {
		if (!accepted) {
			await Promise.allSettled([preview.revoke()]);
		}
	}
	requireOrigin();
	if (accepted) {
		ui.notify("Sent the artefact to your browser.", "info");
		return;
	}
	ui.notify("Could not open the artefact in your browser.", "error");
}

export async function viewerCommand(
	action: "open" | "close",
	args: string,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	admit: () => ViewerAdmission,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new ViewerCommandError(`/artefacts ${action} requires the local Pi TUI.`);
	}
	if (ctx.signal?.aborted === true) {
		return;
	}
	const { ui } = ctx;
	if (args !== "") {
		ui.notify(
			action === "open"
				? "Use /artefacts open to choose a published artefact."
				: "Use /artefacts close to select a viewer.",
			"error",
		);
		return;
	}
	if (!ctx.isIdle()) {
		ui.notify(`Pi is busy. Retry /artefacts ${action} when Pi is idle.`, "error");
		return;
	}
	try {
		const admission = admit();
		if (action === "close") {
			await chooseViewer(ui, admission);
			return;
		}
		try {
			await chooseArtefact(ui, admission);
		} catch (error) {
			admission.requireOrigin();
			if (!(error instanceof AuthoringAdmissionError || error instanceof AuthoringCallCancelledError)) {
				ui.notify("Could not open the artefact in your browser.", "error");
			}
		}
	} catch (error) {
		if (!(error instanceof AuthoringAdmissionError)) {
			throw error;
		}
	}
}
