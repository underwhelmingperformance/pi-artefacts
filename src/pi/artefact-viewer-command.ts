import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import pMap from "p-map";
import type { ReadonlyDeep } from "type-fest";

import type { BindingSnapshot, VersionRef } from "../api/types.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import { sameReference } from "../domain/retained-reference.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { ViewerCloseError } from "../service/static-previews.ts";
import type { OpenViewer } from "../service/static-previews.ts";
import { LockCancelledError } from "../storage/errors.ts";
import type { CatalogueReview } from "./artefact-catalogue-command.ts";
import { libraryScope } from "./artefact-gallery-command.ts";
import { boundedTitle, labelChoices, previewTitle, publicationDisplay } from "./artefact-title.ts";
import type { AuthoringClient, PiAuthoringRuntime } from "./authoring-runtime.ts";
import { nativeReviewCommands } from "./private-review-commands.ts";
import type { PiRegistryContext } from "./registry-append.ts";

type CommentAccess = "Can comment" | "Read-only" | "Access unknown";
export type ViewerAdmission = Readonly<ReturnType<PiAuthoringRuntime["admitViewerCommand"]>> & {
	readonly commentAccess?: (binding: BindingSnapshot) => Promise<CommentAccess>;
};
type ViewerUi = Readonly<Pick<ExtensionUIContext, "select" | "notify" | "input">>;
const pageSize = 10;

class ViewerCommandError extends Error {
	override readonly name = "ViewerCommandError";
}

function viewerLabel({ target, openedAt }: OpenViewer, index: number): string {
	const description =
		typeof target === "string"
			? `Library (${libraryScope(target)})`
			: `${previewTitle(target.title)} · v${target.version}`;
	const opened = openedAt.slice(0, 19).replace("T", " ");
	return `${index + 1}. ${description} · opened ${opened} UTC`;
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
	const labels = page.slice(0, pageSize).map((viewer, index) => viewerLabel(viewer, offset + index));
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
		`Close this viewer?\n${selected}\nAll tabs using this URL will lose access. Loaded pages may stay visible.\nSave or copy unfinished comments first.`,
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
const examplePrompt = "Make an artefact to explain a solar eclipse";
const insertPrompt = "Insert example prompt";

type PickerCommand = "config" | "help" | "gallery workspace" | "close" | "list" | `list ${string}`;
type ChooseCommand = (command: PickerCommand) => Promise<void>;

const pickerActions = new Map<string, PickerCommand>([
	["Browse history", "list"],
	["Library in browser · this workspace", "gallery workspace"],
	["Close a viewer", "close"],
	["Settings", "config"],
	["Help", "help"],
]);

type PublishedEntry = Awaited<ReturnType<ViewerAdmission["published"]>>["entries"][number];

function publishedLabel(
	entry: Readonly<PublishedEntry>,
	ordinal: number,
	columns: number,
	access?: string,
	keyed = false,
): string {
	const { version, createdAt, reference } = entry;
	const prefix = `${ordinal + 1}. `;
	const compact = keyed || (access !== undefined && reference !== undefined && columns < 60);
	const separator = compact ? " " : " · ";
	const referenceLabel = compact ? "Ref" : "Reference";
	const suffix =
		reference === undefined
			? ""
			: separator + (reference === "original" ? "Original" : `${referenceLabel} ${reference}`);
	const display = publicationDisplay(entry);
	const status = `${separator}v${version}${access === undefined ? "" : separator + access}`;
	const available = columns - 4 - visibleWidth(prefix + status + suffix);
	const titleSpace = Math.min(visibleWidth(display.title), 20, Math.floor(available / 2));
	const time =
		[` · ${display.publishedAt}`, ` · ${createdAt.slice(0, 10)}`, ""].find(
			(value) => visibleWidth(value) <= available - titleSpace,
		) ?? "";
	return prefix + boundedTitle(display.title, available - visibleWidth(time)) + status + time + suffix;
}

function publishedOptions(
	entries: readonly Readonly<PublishedEntry>[],
	more: boolean,
	offset: number,
	columns: number,
	access: readonly CommentAccess[] = [],
) {
	const { labels, shared, legend } = labelChoices(access, (statuses, keyed) =>
		entries.map((entry, index) => publishedLabel(entry, offset + index, columns, statuses[index], keyed)),
	);
	const choices = [...labels];
	if (more) {
		choices.push("Next page");
	}
	if (offset > 0) {
		choices.push("Previous page");
	}
	return { labels, choices, shared, legend };
}

const dataHeadings = {
	data: "Choose an artefact to inspect its local documents",
	"data-backup": "Choose an artefact to back up its local documents",
	"data-remove": "Choose an artefact to review removal of all its local documents",
	"data-grant": "Choose an artefact to review agent read access",
};

type DataAction = keyof typeof dataHeadings;

function publicationSelection(binding: BindingSnapshot | undefined) {
	return binding?.selectedVersion === undefined
		? undefined
		: { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: binding.selectedVersion };
}

export function chooseAppData(
	action: DataAction,
	ui: ViewerUi,
	admission: ViewerAdmission,
	columns: () => number,
): Promise<AppDataSelection | undefined> {
	return choosePublication(dataHeadings[action], ui, admission, columns, "original");
}

export async function choosePublication(
	heading: string,
	ui: ViewerUi,
	admission: ViewerAdmission,
	columns: () => number,
	filter?: "original",
	offset = 0,
): Promise<ReturnType<typeof publicationSelection>> {
	const { signal, requireOrigin } = admission;
	const { entries, more } = await admission.published(offset, publishedPageSize, filter);
	requireOrigin();
	if (entries.length === 0) {
		ui.notify(
			filter === "original"
				? "No original publications on this branch. Open the conversation where you published the artefact."
				: "No published artefacts on this branch. Return to the branch with the publication or ask Pi to publish an artefact.",
			"info",
		);
		return undefined;
	}
	const { labels, choices } = publishedOptions(entries, more, offset, columns());
	const selected = await ui.select(heading, choices, { signal });
	requireOrigin();
	if (selected === undefined) {
		return undefined;
	}
	if (selected === "Next page" && more) {
		return choosePublication(heading, ui, admission, columns, filter, offset + publishedPageSize);
	}
	if (selected === "Previous page" && offset > 0) {
		return choosePublication(heading, ui, admission, columns, filter, offset - publishedPageSize);
	}
	return publicationSelection(entries[labels.indexOf(selected)]?.binding);
}

async function chooseArtefact(
	ui: ViewerUi & Pick<ExtensionUIContext, "pasteToEditor">,
	admission: ViewerAdmission,
	picker: boolean,
	run: ChooseCommand,
	columns: () => number,
	offset = 0,
): Promise<void> {
	const { signal, requireOrigin } = admission;
	const { entries, more } = await admission.published(offset, publishedPageSize);
	requireOrigin();
	const access = await pMap(entries, ({ binding }) => admission.commentAccess?.(binding) ?? "Read-only", {
		concurrency: 1,
	});
	requireOrigin();
	const { labels, choices, shared, legend } = publishedOptions(entries, more, offset, columns(), access);
	if (entries.length === 0) {
		choices.push(insertPrompt);
	}
	choices.push("Search workspace");
	if (picker) {
		choices.push(...pickerActions.keys());
	}
	const hint = legend ?? (shared === undefined ? "" : `All entries · ${shared}`);
	const heading =
		entries.length === 0
			? `No published artefacts on this branch.\nAsk Pi to create one, for example “${examplePrompt}”.`
			: `Selected on this branch${hint === "" ? "" : `\n${hint}`}`;
	const selected = await ui.select(heading, choices, { signal });
	requireOrigin();
	if (selected === undefined) {
		return;
	}
	if (selected === insertPrompt && entries.length === 0) {
		ui.pasteToEditor(examplePrompt);
		return;
	}
	if (selected === "Next page" && more) {
		return chooseArtefact(ui, admission, picker, run, columns, offset + publishedPageSize);
	}
	if (selected === "Previous page" && offset > 0) {
		return chooseArtefact(ui, admission, picker, run, columns, offset - publishedPageSize);
	}
	if (selected === "Search workspace") {
		const query = await ui.input("Search this workspace", "Title, description or page text", {
			signal,
		});
		requireOrigin();
		if (query !== undefined) {
			await run(`list ${JSON.stringify({ scope: "workspace", query })}`);
		}
		return;
	}
	const command = pickerActions.get(selected);
	if (picker && command !== undefined) {
		await run(command);
		return;
	}
	const index = labels.indexOf(selected);
	const entry = entries[index];
	if (entry === undefined) {
		return;
	}
	await openSelection(ui, admission, entry.binding, access[index]);
}

export async function commentAccess(
	ctx: PiRegistryContext,
	runtime: Readonly<PiAuthoringRuntime>,
	binding: BindingSnapshot,
): Promise<CommentAccess> {
	if (ctx.sessionManager.getSessionFile() === undefined) {
		return "Read-only";
	}
	try {
		const session = await nativeReviewCommands(runtime).admit(ctx, publicationSelection(binding));
		session.requireAnnotationSelection();
		return "Can comment";
	} catch (error) {
		if (
			error instanceof AuthoringAdmissionError ||
			error instanceof AuthoringCallCancelledError ||
			error instanceof LockCancelledError
		) {
			throw error;
		}
		return "Access unknown";
	}
}

async function openSelection(
	ui: ViewerUi,
	admission: ViewerAdmission,
	binding: BindingSnapshot,
	expected: CommentAccess | undefined,
): Promise<void> {
	admission.requireOrigin();
	if (admission.commentAccess !== undefined) {
		const current = await admission.commentAccess(binding);
		admission.requireOrigin();
		if (current !== expected) {
			ui.notify("Comment access changed. Reopen /artefacts to check this version.", "warning");
			return;
		}
	}
	return openViewer(ui, admission, binding);
}

export function prepareReviews(
	ui: ViewerUi,
	admission: ViewerAdmission,
	client: Readonly<Pick<AuthoringClient, "bindings">>,
) {
	let page: ReturnType<AuthoringClient["bindings"]> | undefined = void 0;
	return async (ref: VersionRef): Promise<CatalogueReview> => {
		admission.requireOrigin();
		page ??= client.bindings({ signal: admission.signal });
		const bindings = await page;
		admission.requireOrigin();
		const [binding, other] = bindings
			.values()
			.filter(({ selectedVersion }) => selectedVersion !== undefined && sameReference(selectedVersion, ref))
			.take(2);
		if (other !== undefined) {
			return "Multiple entries";
		}
		if (binding === undefined || admission.commentAccess === undefined) {
			return "Read-only";
		}
		const access = await admission.commentAccess(binding);
		admission.requireOrigin();
		return access === "Can comment" ? () => openSelection(ui, admission, binding, access) : access;
	};
}

export async function openViewer(
	ui: ViewerUi,
	admission: ViewerAdmission,
	selection: BindingSnapshot | VersionRef,
): Promise<void> {
	const { requireOrigin } = admission;
	try {
		const preview = admission.open(selection);
		if (preview === undefined) {
			ui.notify("No browser opener is configured for artefacts.", "error");
			return;
		}
		let accepted = false;
		try {
			const receipt = await preview.receipt;
			const { viewer } = preview;
			if (receipt.launch === "opened" && viewer !== undefined && typeof viewer.target !== "string") {
				preview.accept();
				accepted = true;
				requireOrigin();
				const mode = viewer.access === "comment-controls" ? "comment controls" : "read-only";
				const { title, version } = viewer.target;
				ui.notify(`Sent to your browser · ${previewTitle(title)} · v${version} · ${mode}`, "info");
				return;
			}
		} finally {
			if (!accepted) {
				await Promise.allSettled([preview.revoke()]);
			}
		}
		requireOrigin();
	} catch (error) {
		if (error instanceof AuthoringAdmissionError || error instanceof AuthoringCallCancelledError) {
			return;
		}
		requireOrigin();
	}
	ui.notify("Could not open the artefact in your browser.", "error");
}

export async function viewerCommand(
	action: "open" | "close" | "picker",
	args: string,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	admit: () => ViewerAdmission,
	run: ChooseCommand,
	columns: () => number,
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
		ui.notify(`Pi is busy. Retry /artefacts${action === "picker" ? "" : ` ${action}`} when Pi is idle.`, "error");
		return;
	}
	try {
		const admission = admit();
		if (action === "close") {
			await chooseViewer(ui, admission);
			return;
		}
		try {
			await chooseArtefact(ui, admission, action === "picker", run, columns);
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
