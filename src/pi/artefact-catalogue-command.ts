import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import type { ArtefactSummary, Page, Scope } from "../api/types.ts";
import { InputValidationError, requireWellFormedText } from "../domain/input-errors.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { CatalogueCursorError } from "../storage/artefact-catalogue.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import { validateArtefactToolOutput } from "./artefact-tool-schema.ts";
import type { AuthoringClient } from "./authoring-runtime.ts";

class CataloguePresentationError extends Error {
	override readonly name = "CataloguePresentationError";
}

export type CatalogueClient = Pick<AuthoringClient, "signal" | "list" | "dispose"> & {
	readonly isOriginActive: () => boolean;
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

async function browse(
	client: CatalogueClient,
	initial: Selection,
	ui: CatalogueUi,
	currentPage?: Page<ArtefactSummary>,
	offset = 0,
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
	// Pi 1.5's native selector renders every option without scrolling. Keep its whole dock within 24 rows.
	const visible = page.items.slice(offset, offset + 4);
	const more = offset + visible.length < page.items.length;
	const labels = visible.map((item, index) =>
		terminalPreview(
			`${offset + index + 1}. ${terminalPreview(item.title, 14)} — ${item.head ? `v${item.head.version}` : "unpublished"}`,
			34,
		),
	);
	const emptyState =
		selection.query === "" ? "No artefacts in this origin scope." : "No matching titles or descriptions.";
	const state =
		page.items.length === 0 ? emptyState : `Items ${offset + 1}–${offset + visible.length}: select for metadata`;
	const navigation: string[] = [];
	if (offset > 0) {
		navigation.push("Previous artefacts");
	}
	if (more) {
		navigation.push("More artefacts");
	} else if (page.nextCursor !== undefined) {
		navigation.push("Next page");
	}
	checkOrigin(client);
	const action = await ui.select(
		`Artefacts — ${selection.scope} origins\n${selection.query === "" ? "All titles/descriptions" : `Search: ${terminalPreview(selection.query, 24)}`}\n${state}`,
		[...labels, ...navigation, "Refresh / first page", "Search titles/descriptions", "Change origin scope", "Close"],
		{ signal: client.signal },
	);
	checkOrigin(client);
	if (action === undefined || action === "Close") {
		return;
	}
	const index = labels.indexOf(action);
	const item = visible[index];
	if (item) {
		ui.notify(summaryText(item), "info");
		const detailAction = await ui.select("Details · PgUp/PgDn to scroll", ["Back", "Close"], {
			signal: client.signal,
		});
		checkOrigin(client);
		if (detailAction === "Back") {
			return browse(client, selection, ui, page, offset);
		}
		return;
	}
	if (action === "More artefacts" && more) {
		return browse(client, selection, ui, page, offset + 4);
	} else if (action === "Previous artefacts" && offset > 0) {
		return browse(client, selection, ui, page, offset - 4);
	} else if (action === "Next page" && page.nextCursor !== undefined) {
		return browse(client, { ...selection, cursor: page.nextCursor }, ui);
	} else if (action === "Refresh / first page") {
		return browse(client, { scope: selection.scope, query: selection.query }, ui);
	} else if (action === "Search titles/descriptions") {
		const query = await ui.input("Case-insensitive title/description search (empty clears)", selection.query, {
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
	return browse(client, selection, ui, page, offset);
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
