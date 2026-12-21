import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import type { ArtefactSummary, Page, Scope, VersionInfo, VersionRef } from "../api/types.ts";
import { InputValidationError, requireWellFormedText } from "../domain/input-errors.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { CatalogueCursorError } from "../storage/artefact-catalogue.ts";
import { HeadTextLimitError } from "../storage/catalogue-head-text.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import { VersionCursorError } from "../storage/version-pages.ts";
import { validateArtefactToolOutput } from "./artefact-tool-schema.ts";
import type { AuthoringClient } from "./authoring-runtime.ts";

class CataloguePresentationError extends Error {
	override readonly name = "CataloguePresentationError";
}

export type CatalogueClient = Pick<AuthoringClient, "signal" | "list" | "versions" | "dispose"> & {
	readonly isOriginActive: () => boolean;
	readonly openVersion?: (ref: VersionRef) => Promise<void>;
};
type CatalogueUi = Pick<ExtensionUIContext, "select" | "input" | "notify">;
interface Selection {
	readonly scope: Scope;
	readonly query: string;
	readonly cursor?: string;
}
export type CatalogueResult =
	| {
			readonly schemaVersion: 1;
			readonly ok: true;
			readonly action: "list";
			readonly selection: { readonly scope: Scope; readonly query: string };
			readonly value: Page<ArtefactSummary>;
	  }
	| {
			readonly schemaVersion: 1;
			readonly ok: false;
			readonly error: {
				readonly code: "invalid_input" | "stale_cursor" | "stale_runtime" | "unavailable" | "session_busy";
				readonly message: string;
			};
	  };

function parseSelection(args: string): Selection {
	try {
		if (Buffer.byteLength(requireWellFormedText(args)) > 8192) {
			throw new InputValidationError("Invalid catalogue command");
		}
		const value: unknown = args.trim() === "" ? {} : JSON.parse(args);
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new InputValidationError("Invalid catalogue selection");
		}
		const fields = new Map(Object.entries(value));
		const scope: unknown = fields.has("scope") ? fields.get("scope") : "session";
		const query: unknown = fields.has("query") ? fields.get("query") : "";
		const cursor: unknown = fields.get("cursor");
		if (
			Object.keys(value).some((key) => !["scope", "query", "cursor"].includes(key)) ||
			(scope !== "session" && scope !== "workspace" && scope !== "global") ||
			typeof query !== "string" ||
			Buffer.byteLength(requireWellFormedText(query)) > 1024 ||
			(fields.has("cursor") &&
				(typeof cursor !== "string" || cursor.length === 0 || Buffer.byteLength(requireWellFormedText(cursor)) > 1024))
		) {
			throw new InputValidationError("Invalid catalogue selection");
		}
		return { scope, query, ...(typeof cursor === "string" ? { cursor } : {}) };
	} catch (error) {
		throw new InputValidationError("Invalid catalogue command", { cause: error });
	}
}

function failure(error: unknown): CatalogueResult {
	if (error instanceof InputValidationError) {
		return {
			schemaVersion: 1,
			ok: false,
			error: {
				code: "invalid_input",
				message: "Use /artefacts list [JSON object with scope, query and cursor]; query is at most 1024 UTF-8 bytes.",
			},
		};
	}
	if (error instanceof HeadTextLimitError) {
		return { schemaVersion: 1, ok: false, error: { code: "unavailable", message: error.message } };
	}
	if (error instanceof CatalogueCursorError) {
		return {
			schemaVersion: 1,
			ok: false,
			error: { code: "stale_cursor", message: "Catalogue changed or cursor is invalid. Refresh without a cursor." },
		};
	}
	if (
		error instanceof AuthoringAdmissionError ||
		error instanceof AuthoringCallCancelledError ||
		error instanceof LockCancelledError
	) {
		return {
			schemaVersion: 1,
			ok: false,
			error: { code: "stale_runtime", message: "Catalogue origin is no longer active. Reopen /artefacts list." },
		};
	}
	return {
		schemaVersion: 1,
		ok: false,
		error: { code: "unavailable", message: "Catalogue could not be read. No empty result has been substituted." },
	};
}

function checkOrigin(client: CatalogueClient): void {
	if (client.signal.aborted || !client.isOriginActive()) {
		throw new AuthoringAdmissionError("stale_runtime");
	}
}

function terminalText(value: string): string {
	return Array.from(value, (character) => {
		const code = character.codePointAt(0) ?? 0;
		return code < 32 || (code >= 127 && code <= 159) ? `\\u${code.toString(16).padStart(4, "0")}` : character;
	}).join("");
}

// Non-ASCII code points may occupy two terminal cells; overestimating keeps native rows bounded without host APIs.
function terminalPreview(value: string, cells: number): string {
	let preview = "";
	let width = 0;
	for (const character of terminalText(value)) {
		const size = (character.codePointAt(0) ?? 0) < 127 ? 1 : 2;
		if (width + size > cells - 1) {
			return `${preview}…`;
		}
		preview += character;
		width += size;
	}
	return preview;
}

function summaryText(item: ArtefactSummary): string {
	return `${terminalText(item.title)}\n${terminalText(item.description)}\nArtefact: ${item.id}\nFormat: ${item.format}\nOrigin session: ${terminalText(item.sessionId)}\nOrigin workspace: ${terminalText(item.workspaceId)}\nVersions: ${item.versionCount}\n${item.head ? `Published catalogue head: v${item.head.version} (not a binding selection)\nCatalogue head artefact: ${item.head.artefactId}` : "Unpublished; no catalogue head"}`;
}

const VERSION_PAGE_LIMIT = 4;
type DetailExit = "Back" | "Close";

async function readVersionsPage(
	client: CatalogueClient,
	artefactId: ArtefactSummary["id"],
	cursor: string | undefined,
): Promise<Page<VersionInfo>> {
	checkOrigin(client);
	try {
		const page = await client.versions(
			{ artefactId, limit: VERSION_PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) },
			{ signal: client.signal },
		);
		checkOrigin(client);
		validateArtefactToolOutput({ schemaVersion: 1, ok: true, action: "versions", value: page });
		if (
			page.items.length > VERSION_PAGE_LIMIT ||
			page.items.some(
				({ ref }, index) => ref.artefactId !== artefactId || ref.version <= (page.items[index - 1]?.ref.version ?? 0),
			) ||
			(page.nextCursor !== undefined &&
				(page.nextCursor === "" || page.nextCursor === cursor || page.items.length === 0))
		) {
			throw new CataloguePresentationError("Version history returned inconsistent pagination");
		}
		return page;
	} catch (error) {
		if (error instanceof InputValidationError) {
			throw new CataloguePresentationError("Version history could not be checked", { cause: error });
		}
		throw errorCause(error);
	}
}

async function detailAction(
	client: CatalogueClient,
	ui: CatalogueUi,
	title: string,
	ref: VersionRef | undefined,
	history: boolean,
): Promise<DetailExit | "Version history"> {
	const open = ref === undefined || client.openVersion === undefined ? undefined : `Open v${ref.version} read-only`;
	const options = [...(open === undefined ? [] : [open]), "Back", ...(history ? ["Version history"] : []), "Close"];
	checkOrigin(client);
	const action = await ui.select(title, options, { signal: client.signal });
	checkOrigin(client);
	if (action === "Back" || (history && action === "Version history")) {
		return action;
	}
	if (open !== undefined && action === open && ref !== undefined) {
		await client.openVersion?.(ref);
	}
	return "Close";
}

async function showVersion(client: CatalogueClient, version: VersionInfo, ui: CatalogueUi): Promise<DetailExit> {
	const fileCount = version.files.length;
	const declaredBytes = version.files.reduce((bytes, file) => bytes + BigInt(file.bytes), 0n);
	checkOrigin(client);
	ui.notify(
		[
			`Immutable ref: ${version.ref.artefactId} v${version.ref.version}`,
			`Title: ${terminalText(version.title)}`,
			`Version description: ${terminalText(version.versionDescription)}`,
			`Published at: ${version.createdAt}`,
			`Declared inventory: ${fileCount} file${fileCount === 1 ? "" : "s"}`,
			`Declared logical payload bytes: ${declaredBytes}`,
		].join("\n"),
		"info",
	);
	const action = await detailAction(client, ui, "Version details · PgUp/PgDn to scroll", version.ref, false);
	return action === "Back" ? "Back" : "Close";
}

async function browseVersions(
	client: CatalogueClient,
	artefactId: ArtefactSummary["id"],
	ui: CatalogueUi,
	cursor?: string,
	currentPage?: Page<VersionInfo>,
): Promise<DetailExit> {
	let page = currentPage;
	if (page === undefined) {
		try {
			page = await readVersionsPage(client, artefactId, cursor);
		} catch (error) {
			checkOrigin(client);
			if (!(error instanceof VersionCursorError) || cursor === undefined) {
				throw error;
			}
			ui.notify("Version cursor is invalid or stale; restarting from the first page.", "warning");
			return browseVersions(client, artefactId, ui);
		}
	}
	const labels = page.items.map((version) => terminalPreview(`v${version.ref.version} — ${version.title}`, 34));
	const options = [
		...labels,
		...(page.nextCursor === undefined ? [] : ["Next page"]),
		...(cursor === undefined ? [] : ["First page"]),
		"Back",
		"Close",
	];
	checkOrigin(client);
	const action = await ui.select(
		page.items.length === 0 ? "No published versions" : "Version history · select for metadata",
		options,
		{ signal: client.signal },
	);
	checkOrigin(client);
	const version = action === undefined ? undefined : page.items[labels.indexOf(action)];
	if (version !== undefined) {
		return (await showVersion(client, version, ui)) === "Back"
			? browseVersions(client, artefactId, ui, cursor, page)
			: "Close";
	}
	if (action === "Next page" && page.nextCursor !== undefined) {
		return browseVersions(client, artefactId, ui, page.nextCursor);
	}
	if (action === "First page" && cursor !== undefined) {
		return browseVersions(client, artefactId, ui);
	}
	return action === "Back" ? "Back" : "Close";
}

async function browseArtefactDetail(
	client: CatalogueClient,
	item: ArtefactSummary,
	ui: CatalogueUi,
): Promise<DetailExit> {
	checkOrigin(client);
	ui.notify(summaryText(item), "info");
	const action = await detailAction(client, ui, "Details · PgUp/PgDn to scroll", item.head, item.head !== undefined);
	if (action !== "Version history" || item.head === undefined) {
		return action === "Back" ? "Back" : "Close";
	}
	return (await browseVersions(client, item.id, ui)) === "Back" ? browseArtefactDetail(client, item, ui) : "Close";
}

async function browse(
	client: CatalogueClient,
	initial: Selection,
	ui: CatalogueUi,
	currentPage?: Page<ArtefactSummary>,
): Promise<void> {
	let selection = initial;
	let page = currentPage;
	checkOrigin(client);
	if (page === undefined) {
		try {
			page = await readPage(client, selection);
		} catch (error) {
			checkOrigin(client);
			if (!(error instanceof CatalogueCursorError)) {
				throw error;
			}
			ui.notify("Catalogue changed or cursor is invalid. Refreshing from the first page.", "warning");
			selection = { scope: selection.scope, query: selection.query };
			page = await readPage(client, selection);
		}
	}
	const labels = page.items.map((item, index) =>
		terminalPreview(
			`${index + 1}. ${terminalPreview(item.title, 14)} — ${item.head ? `v${item.head.version}` : "unpublished"}`,
			34,
		),
	);
	const emptyState =
		selection.query.trim() === "" ? "No artefacts in this origin scope." : "No matching catalogue text.";
	const instruction = client.openVersion === undefined ? "select for metadata" : "select to open or inspect";
	const state = page.items.length === 0 ? emptyState : `Items 1–${page.items.length}: ${instruction}`;
	const navigation = page.nextCursor === undefined ? [] : ["Next page"];
	checkOrigin(client);
	const action = await ui.select(
		`Artefacts — ${selection.scope} origins\n${selection.query.trim() === "" ? "All artefacts" : `Search: ${terminalPreview(selection.query, 24)}`}\n${state}`,
		[...labels, ...navigation, "Refresh / first page", "Search catalogue text", "Change origin scope", "Close"],
		{ signal: client.signal },
	);
	checkOrigin(client);
	if (action === undefined || action === "Close") {
		return;
	}
	const index = labels.indexOf(action);
	const item = page.items[index];
	if (item) {
		if ((await browseArtefactDetail(client, item, ui)) === "Back") {
			return browse(client, selection, ui, page);
		}
		return;
	}
	if (action === "Next page" && page.nextCursor !== undefined) {
		return browse(client, { ...selection, cursor: page.nextCursor }, ui);
	} else if (action === "Refresh / first page") {
		return browse(client, { scope: selection.scope, query: selection.query }, ui);
	} else if (action === "Search catalogue text") {
		const query = await ui.input("Title, description or static head body text (empty clears)", selection.query, {
			signal: client.signal,
		});
		checkOrigin(client);
		if (query !== undefined) {
			let searched: Selection | undefined = undefined;
			try {
				searched = parseSelection(JSON.stringify({ scope: selection.scope, query }));
			} catch (error) {
				const result = failure(error);
				if (!result.ok) {
					ui.notify(result.error.message, "error");
				}
			}
			if (searched !== undefined) {
				return browse(client, searched, ui);
			}
		}
	} else if (action === "Change origin scope") {
		const scope = await ui.select(
			"Origin provenance, not active bindings or access control",
			["session", "workspace", "global"],
			{ signal: client.signal },
		);
		checkOrigin(client);
		if (scope === "session" || scope === "workspace" || scope === "global") {
			return browse(client, { scope, query: selection.query }, ui);
		}
	}
	return browse(client, selection, ui, page);
}

async function readPage(client: CatalogueClient, selection: Selection): Promise<Page<ArtefactSummary>> {
	checkOrigin(client);
	const page = await client.list({ ...selection, limit: 20 }, { signal: client.signal });
	checkOrigin(client);
	// Reuse the checked list DTO at the native presentation boundary as well as at the tool boundary.
	try {
		validateArtefactToolOutput({ schemaVersion: 1, ok: true, action: "list", value: page });
	} catch (error) {
		throw new CataloguePresentationError("Catalogue returned an invalid page", { cause: errorCause(error) });
	}
	if (page.items.length > 20) {
		throw new CataloguePresentationError("Catalogue exceeded the command page limit");
	}
	return page;
}

export async function catalogueCommand(
	args: string,
	resolve: () => CatalogueClient,
	present: (result: CatalogueResult) => void,
	ui?: CatalogueUi,
): Promise<void> {
	let client: CatalogueClient | undefined = undefined;
	let presenting = false;
	try {
		const selection = parseSelection(args);
		client = resolve();
		checkOrigin(client);
		if (ui) {
			await browse(client, selection, ui);
			return;
		}
		const value = await readPage(client, selection);
		checkOrigin(client);
		presenting = true;
		present({
			schemaVersion: 1,
			ok: true,
			action: "list",
			selection: { scope: selection.scope, query: selection.query },
			value,
		});
	} catch (error) {
		if (presenting) {
			throw errorCause(error);
		}
		// Never report even a failure into a replacement branch or runtime.
		if (client !== undefined && (client.signal.aborted || !client.isOriginActive())) {
			return;
		}
		const result = failure(error);
		if (ui && !result.ok) {
			ui.notify(result.error.message, "error");
			return;
		}
		present(result);
	} finally {
		client?.dispose();
	}
}
