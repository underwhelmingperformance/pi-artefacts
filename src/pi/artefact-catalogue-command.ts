import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import pMap from "p-map";

import type { ArtefactSummary, Page, Scope, VersionInfo, VersionRef } from "../api/types.ts";
import { InputValidationError, requireWellFormedText } from "../domain/input-errors.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { firstGalleryPage } from "../service/gallery-reads.ts";
import type { GalleryEntry, GalleryQuery, GalleryPage } from "../service/gallery-reads.ts";
import type { CatalogueResults } from "../storage/artefact-catalogue.ts";
import { CatalogueCursorError } from "../storage/artefact-catalogue.ts";
import { HeadTextLimitError, normaliseCatalogueText } from "../storage/catalogue-head-text.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import { VersionCursorError } from "../storage/version-pages.ts";
import type { VersionHistory } from "../storage/version-pages.ts";
import { hidePrivateLinks, terminalDetail } from "./artefact-terminal-text.ts";
import { boundedTitle, labelChoices } from "./artefact-title.ts";
import { validateArtefactToolOutput, validateGalleryPage } from "./artefact-tool-schema.ts";
import type { AuthoringClient } from "./authoring-runtime.ts";

class CataloguePresentationError extends Error {
	override readonly name = "CataloguePresentationError";
}

export type CatalogueReview = (() => Promise<void>) | "Multiple entries" | "Read-only" | "Access unknown";
type ReviewLookup = (ref: VersionRef) => Promise<CatalogueReview>;

export type CatalogueClient = Pick<AuthoringClient, "signal" | "list" | "browse" | "dispose"> & {
	readonly sessionId: string;
	readonly isOriginActive: () => boolean;
	readonly columns: () => number;
	readonly openVersion?: (ref: VersionRef) => Promise<void>;
	readonly prepareReviews?: () => ReviewLookup;
};
type CatalogueUi = Pick<ExtensionUIContext, "select" | "input" | "notify">;
type Selection = Pick<GalleryQuery, "scope" | "query" | "search" | "cursor">;

const selectorPadding = 4;
const passagePadding = visibleWidth(" · “”");
const minimumPassage = 6;
const scopes: Readonly<Record<Scope, string>> = {
	session: "This session",
	workspace: "This workspace",
	global: "All workspaces",
};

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
	return terminalDetail(hidePrivateLinks(value));
}

function clip(text: string, cells: number): string {
	return stripVTControlCharacters(truncateToWidth(text, cells, "…"));
}

function titleText(title: string): string {
	return title.trim() === "" ? "Untitled artefact" : terminalText(title);
}

function utcTime(createdAt: string, precise = false): string {
	const stamp = precise ? createdAt.replace(/(?:\.000)?Z$/u, "") : createdAt.slice(0, 19);
	return `${stamp.replace("T", " ")} UTC`;
}

function sessionStart(sessionId: string): string | undefined {
	const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
	if (!uuidV7.test(sessionId)) {
		return undefined;
	}
	const milliseconds = Number.parseInt(sessionId.slice(0, 13).replace("-", ""), 16);
	return utcTime(new Date(milliseconds).toISOString());
}

function draftStatus(sessionId: string, currentSession: string | undefined, width: number): string {
	if (currentSession === undefined) {
		return " · unpublished";
	}
	if (sessionId === currentSession) {
		return " · Draft · This session";
	}
	const start = sessionStart(sessionId);
	if (start === undefined) {
		return " · Draft · Another session";
	}
	const full = ` · Draft · Session started ${start}`;
	return width >= visibleWidth(full) + 12 ? full : ` · Draft · ${start.slice(5, 16)} UTC`;
}

function draftInstructions(sessionId: string, currentSession: string): string {
	const branch = "Use /tree if you need to find the branch. Ask Pi to continue the draft there.";
	if (sessionId === currentSession) {
		return `This session. ${branch}`;
	}
	const start = sessionStart(sessionId);
	const origin = start === undefined ? "Another session" : `Session started ${start}`;
	const term = start === undefined ? sessionId : sessionId.slice(-8);
	const search = /^[a-z0-9._-]+$/iu.test(term) ? ` for “${term}”` : "";
	return `${origin}. In /resume, search all folders${search}. Check the conversation before resuming. ${branch}`;
}

function passageText(text: string, query: string, cells: number): string {
	const width = visibleWidth(text);
	if (width <= cells) {
		return text;
	}
	const term = terminalText(normaliseCatalogueText(query));
	const folded = text.toLowerCase();
	const match = folded.indexOf(term);
	if (match <= 0) {
		return clip(text, cells);
	}
	const before = visibleWidth(folded.slice(0, match));
	const context = Math.max(0, Math.floor((cells - visibleWidth(term) - 2) / 2));
	const start = Math.min(before - context, width - cells + 1);
	return start <= 0 ? clip(text, cells) : clip(`…${sliceByColumn(text, start, width, true)}`, cells);
}

function rowLabel(
	cells: number,
	prefix: string,
	title: string,
	status: string,
	publishedAt?: string,
	result?: {
		readonly query: string;
		readonly passage: string | undefined;
		readonly precise: boolean;
	},
): string {
	const available = cells - visibleWidth(prefix + status);
	const stamp = publishedAt === undefined ? "" : ` · ${utcTime(publishedAt)}`;
	const date = publishedAt === undefined ? "" : ` · ${publishedAt.slice(0, 10)}`;
	const times = result?.passage !== undefined && !result.precise ? [date] : [stamp, date];
	if (result?.precise === true && publishedAt !== undefined) {
		times.unshift(` · ${utcTime(publishedAt, true)}`);
	}
	const name = titleText(title);
	const passage = result?.passage === undefined ? undefined : terminalText(result.passage);
	const minimum =
		passage === undefined
			? 0
			: Math.min(visibleWidth(name), passagePadding + minimumPassage) +
				passagePadding +
				Math.min(visibleWidth(passage), minimumPassage);
	const reserved = result?.precise === true ? 0 : minimum;
	const timeBudget = Math.min(available / 2, available - reserved);
	const time = times.find((value) => visibleWidth(value) <= timeBudget) ?? "";
	const space = available - visibleWidth(time);
	if (passage === undefined || result === undefined || space < minimum) {
		return prefix + clip(name, space) + status + time;
	}
	const reserve = Math.min(24, Math.floor(space / 2), visibleWidth(passage) + passagePadding);
	const label = boundedTitle(name, space - reserve);
	const excerpt = passageText(passage, result.query, space - visibleWidth(label) - passagePadding);
	return `${prefix}${label}${status}${time} · “${excerpt}”`;
}

function summaryText(item: GalleryEntry, scope: Scope): string {
	const title = titleText(item.title);
	const lines = [item.head ? `${title} · v${item.head.version}` : `${title} · Unpublished`];
	if (item.description) {
		lines.push(terminalText(item.description));
	}
	if (item.passage !== undefined) {
		lines.push(`“${terminalText(item.passage)}”`);
	}
	if (item.head) {
		const count = item.versionCount;
		const time = item.publishedAt === undefined ? "" : ` · ${utcTime(item.publishedAt, true)}`;
		lines.push(`${count} published ${count === 1 ? "version" : "versions"}${time}`);
	}
	if (scope === "global" && isAbsolute(item.workspaceId)) {
		lines.push(`Workspace · ${terminalText(item.workspaceId)}`);
	}
	return lines.join("\n");
}

type DetailExit = "Back" | "Close";

async function readInteractive(client: CatalogueClient, input: GalleryQuery): Promise<GalleryPage> {
	checkOrigin(client);
	try {
		const page = await client.browse(input, { signal: client.signal });
		checkOrigin(client);
		validateGalleryPage(page);
		return page;
	} catch (error) {
		if (error instanceof InputValidationError) {
			throw new CataloguePresentationError("The library returned an invalid page", { cause: error });
		}
		throw errorCause(error);
	}
}

async function readVersionsPage(client: CatalogueClient, input: GalleryQuery): Promise<VersionHistory> {
	const page = await readInteractive(client, input);
	if (page.kind === "missing") {
		throw new CatalogueCursorError();
	}
	if (page.kind !== "detail" || page.artefact.id !== input.artefactId) {
		throw new CataloguePresentationError("The library returned a different artefact");
	}
	const { items, nextCursor, previousCursor } = page.versions;
	if (
		items.some(
			({ ref }, index) =>
				ref.artefactId !== input.artefactId || ref.version >= (items[index - 1]?.ref.version ?? Infinity),
		) ||
		[nextCursor, previousCursor].some(
			(cursor) => cursor !== undefined && (cursor === "" || cursor === input.versionCursor || items.length === 0),
		) ||
		(nextCursor !== undefined && nextCursor === previousCursor)
	) {
		throw new CataloguePresentationError("The library returned inconsistent version history");
	}
	return page.versions;
}

async function reviewFor(
	client: CatalogueClient,
	lookup: ReviewLookup | undefined,
	ref: VersionRef,
): Promise<CatalogueReview> {
	checkOrigin(client);
	try {
		return (await lookup?.(ref)) ?? "Read-only";
	} catch (error) {
		checkOrigin(client);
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

async function detailAction(
	client: CatalogueClient,
	ui: CatalogueUi,
	title: string,
	ref: VersionRef | undefined,
	history: boolean,
): Promise<DetailExit | "Version history"> {
	const actions = new Map<string, () => Promise<void>>();
	let heading = title;
	const { openVersion } = client;
	if (ref !== undefined && openVersion !== undefined) {
		const review = await reviewFor(client, client.prepareReviews?.(), ref);
		if (review === "Access unknown") {
			heading = `${title}\nPi could not check comment access. You can still open v${ref.version} read-only.`;
		}
		checkOrigin(client);
		if (review === "Multiple entries") {
			heading = `${title}\nMultiple entries for v${ref.version}. Check comment access in /artefacts.`;
		}
		if (typeof review === "function") {
			actions.set(`Open for review · v${ref.version}`, review);
		}
		actions.set(`Open v${ref.version} read-only`, () => openVersion(ref));
	}
	const options = [...actions.keys(), "Back", ...(history ? ["Version history"] : []), "Close"];
	checkOrigin(client);
	const action = await ui.select(heading, options, { signal: client.signal });
	checkOrigin(client);
	if (action === "Back" || (history && action === "Version history")) {
		return action;
	}
	if (action !== undefined) {
		await actions.get(action)?.();
	}
	return "Close";
}

async function showVersion(client: CatalogueClient, version: VersionInfo, ui: CatalogueUi): Promise<DetailExit> {
	const fileCount = version.files.length;
	const declaredBytes = version.files.reduce((bytes, file) => bytes + BigInt(file.bytes), 0n);
	checkOrigin(client);
	ui.notify(
		[
			`${titleText(version.title)} · v${version.ref.version}`,
			terminalText(version.versionDescription),
			`${utcTime(version.createdAt)} · ${fileCount} ${fileCount === 1 ? "file" : "files"} · ${declaredBytes} bytes`,
		].join("\n"),
		"info",
	);
	const action = await detailAction(client, ui, "Version details · PgUp/PgDn to scroll", version.ref, false);
	return action === "Back" ? "Back" : "Close";
}

async function browseVersions(
	client: CatalogueClient,
	first: GalleryQuery,
	ui: CatalogueUi,
	versionCursor?: string,
	currentPage?: VersionHistory,
): Promise<DetailExit> {
	let page = currentPage;
	if (page === undefined) {
		try {
			page = await readVersionsPage(client, versionCursor === undefined ? first : { ...first, versionCursor });
		} catch (error) {
			checkOrigin(client);
			if (!(error instanceof VersionCursorError) || versionCursor === undefined) {
				throw error;
			}
			ui.notify("The history changed. Showing the newest versions.", "warning");
			return browseVersions(client, first, ui);
		}
	}
	checkOrigin(client);
	const cells = client.columns() - selectorPadding;
	const labels = page.items.map((version) =>
		rowLabel(cells, `v${version.ref.version} · `, version.title, "", version.createdAt),
	);
	const options = [
		...labels,
		...(page.nextCursor === undefined ? [] : ["Older versions"]),
		...(page.previousCursor === undefined ? [] : ["Newer versions"]),
		"Back",
		"Close",
	];
	const action = await ui.select(page.items.length === 0 ? "No published versions" : "Version history", options, {
		signal: client.signal,
	});
	checkOrigin(client);
	const version = action === undefined ? undefined : page.items[labels.indexOf(action)];
	if (version !== undefined) {
		return (await showVersion(client, version, ui)) === "Back"
			? browseVersions(client, first, ui, versionCursor, page)
			: "Close";
	}
	if (action === "Older versions" && page.nextCursor !== undefined) {
		return browseVersions(client, first, ui, page.nextCursor);
	}
	if (action === "Newer versions" && page.previousCursor !== undefined) {
		return browseVersions(client, first, ui, page.previousCursor);
	}
	return action === "Back" ? "Back" : "Close";
}

async function browseArtefactDetail(
	client: CatalogueClient,
	selection: Selection,
	item: GalleryEntry,
	ui: CatalogueUi,
): Promise<DetailExit> {
	checkOrigin(client);
	ui.notify(summaryText(item, selection.scope), "info");
	const title = "Details · PgUp/PgDn to scroll";
	const heading = item.head ? title : `${title}\n${draftInstructions(item.sessionId, client.sessionId)}`;
	const action = await detailAction(client, ui, heading, item.head, item.head !== undefined);
	if (action !== "Version history" || item.head === undefined) {
		return action === "Back" ? "Back" : "Close";
	}
	return (await browseVersions(client, { ...selection, artefactId: item.id }, ui)) === "Back"
		? browseArtefactDetail(client, selection, item, ui)
		: "Close";
}

async function readResults(client: CatalogueClient, selection: Selection): Promise<CatalogueResults> {
	const page = await readInteractive(client, selection);
	if (
		page.kind !== "listing" ||
		page.catalogue.items.some((entry) => entry.head !== undefined && entry.head.artefactId !== entry.id)
	) {
		throw new CataloguePresentationError("The library returned inconsistent results");
	}
	return page.catalogue;
}

async function browse(
	client: CatalogueClient,
	selection: Selection,
	ui: CatalogueUi,
	currentPage?: CatalogueResults,
): Promise<void> {
	try {
		await showResults(client, selection, ui, currentPage);
	} catch (error) {
		checkOrigin(client);
		if (!(error instanceof HeadTextLimitError) || selection.search === "metadata") {
			throw error;
		}
		const { scope, query } = selection;
		const context = clip(`${scopes[scope]} · ${terminalText(query)}`, client.columns() - selectorPadding);
		const retry = "Search titles and descriptions";
		const action = await ui.select(`Page text search exceeded its limit.\n${context}`, [retry, "Close"], {
			signal: client.signal,
		});
		checkOrigin(client);
		if (action === retry) {
			return browse(client, { scope, query, search: "metadata" }, ui);
		}
	}
}

function resultHint(client: CatalogueClient, page: CatalogueResults, searching: boolean, cells: number): string {
	if (page.items.length === 0) {
		return searching ? "No matches. Try another search." : "No artefacts yet.";
	}
	if (!page.items.some((item) => item.head !== undefined)) {
		return "Choose a draft to see how to resume.";
	}
	if (!client.openVersion) {
		return "Version history only · No comments";
	}
	if (!client.prepareReviews) {
		return "Published · Open read-only · History";
	}
	const actions = "Open read-only, review where shown or see version history.";
	return visibleWidth(actions) <= cells ? actions : "Open · Review where shown · History";
}

async function resultLabels(
	items: readonly GalleryEntry[],
	cells: number,
	selection: Selection,
	client: CatalogueClient,
) {
	const { query, scope } = selection;
	const lookup = client.prepareReviews?.();
	const access = await pMap(
		items,
		async ({ head }) => {
			if (!head || !client.openVersion) {
				return void 0;
			}
			const review = await reviewFor(client, lookup, head);
			return typeof review === "function" ? "Can comment" : review;
		},
		{ concurrency: 1 },
	);
	return labelChoices(access, (statuses, compact) => {
		const separator = compact ? " " : " · ";
		const rows = items.map((item, index) => {
			const prefix = `${index + 1}. `;
			const width = cells - visibleWidth(prefix);
			const state = statuses[index];
			const status = item.head
				? `${separator}v${item.head.version}${state === undefined ? "" : separator + state}`
				: draftStatus(item.sessionId, scope === "session" ? undefined : client.sessionId, width);
			const precise = items.some(
				(other) =>
					other.title === item.title &&
					other.head?.version === item.head?.version &&
					other.publishedAt !== item.publishedAt &&
					other.publishedAt?.slice(0, 10) === item.publishedAt?.slice(0, 10),
			);
			const format = (passage?: string) =>
				rowLabel(width, "", item.title, status, item.publishedAt, { query, passage, precise });
			return { prefix, label: format(compact ? undefined : item.passage), format };
		});
		return rows.map((row) => {
			const duplicate = rows.some((other) => other !== row && other.label === row.label);
			return row.prefix + (duplicate ? row.format() : row.label);
		});
	});
}

async function showResults(
	client: CatalogueClient,
	initial: Selection,
	ui: CatalogueUi,
	currentPage?: CatalogueResults,
): Promise<void> {
	let selection = initial;
	let page = currentPage;
	checkOrigin(client);
	if (page === undefined) {
		try {
			page = await readResults(client, selection);
		} catch (error) {
			checkOrigin(client);
			if (!(error instanceof CatalogueCursorError)) {
				throw error;
			}
			ui.notify("The results changed. Showing the first page.", "warning");
			selection = firstGalleryPage(selection);
			page = await readResults(client, selection);
		}
	}
	const cells = client.columns() - selectorPadding;
	const { labels, shared, legend } = await resultLabels(page.items, cells, selection, client);
	const origin = selection.scope === "global" ? "any workspace" : scopes[selection.scope].toLowerCase();
	const title = [`Library · Created in ${origin}`, "See branch selections in /artefacts"];
	const metadata = selection.search === "metadata";
	if (metadata) {
		title.push("Titles and descriptions only");
	}
	const searching = selection.query.trim() !== "";
	if (searching) {
		title.push(clip(`Search · ${terminalText(selection.query)}`, cells));
	}
	title.push(
		legend ?? (shared === undefined ? resultHint(client, page, searching, cells) : `Published · ${shared} · History`),
	);
	const navigation = [
		...(page.previousCursor === undefined ? [] : ["Previous page"]),
		...(page.nextCursor === undefined ? [] : ["Next page"]),
	];
	if (metadata) {
		navigation.push("Include page text");
	}
	checkOrigin(client);
	const action = await ui.select(
		title.join("\n"),
		[...labels, ...navigation, "Search", "Change scope", "Refresh", "Close"],
		{ signal: client.signal },
	);
	checkOrigin(client);
	if (action === undefined || action === "Close") {
		return;
	}
	const index = labels.indexOf(action);
	const item = page.items[index];
	if (item) {
		if ((await browseArtefactDetail(client, selection, item, ui)) === "Back") {
			return browse(client, selection, ui, page);
		}
		return;
	}
	if (action === "Previous page" && page.previousCursor !== undefined) {
		return browse(client, { ...selection, cursor: page.previousCursor }, ui);
	}
	if (action === "Next page" && page.nextCursor !== undefined) {
		return browse(client, { ...selection, cursor: page.nextCursor }, ui);
	} else if (action === "Include page text" && metadata) {
		return browse(client, { scope: selection.scope, query: selection.query }, ui);
	} else if (action === "Refresh") {
		return browse(client, firstGalleryPage(selection), ui);
	} else if (action === "Search") {
		const prompt = metadata ? "Search titles and descriptions" : "Search titles, descriptions and page text";
		const query = await ui.input(prompt, selection.query, {
			signal: client.signal,
		});
		checkOrigin(client);
		if (query !== undefined) {
			let searched: Selection | undefined = undefined;
			try {
				searched = parseSelection(JSON.stringify({ scope: selection.scope, query }));
			} catch (error) {
				if (!(error instanceof InputValidationError)) {
					throw errorCause(error);
				}
				ui.notify("Use up to 1024 UTF-8 bytes for your search.", "error");
			}
			if (searched !== undefined) {
				return browse(client, { ...firstGalleryPage(selection), ...searched }, ui);
			}
		}
	} else if (action === "Change scope") {
		const choice = await ui.select("Where was the artefact created?", Object.values(scopes), { signal: client.signal });
		checkOrigin(client);
		const scope = Object.entries(scopes).find(([, label]) => label === choice)?.[0];
		if (scope === "session" || scope === "workspace" || scope === "global") {
			return browse(client, { ...firstGalleryPage(selection), scope }, ui);
		}
	}
	return browse(client, selection, ui, page);
}

async function readPage(client: CatalogueClient, selection: Selection): Promise<Page<ArtefactSummary>> {
	checkOrigin(client);
	const page = await client.list({ ...selection, limit: 20 }, { signal: client.signal });
	checkOrigin(client);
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
			const messages = {
				invalid_input:
					"Use /artefacts open for a literal workspace search of up to 1024 UTF-8 bytes. /artefacts list accepts a JSON object with scope, query and cursor.",
				stale_cursor: "The results changed. Search again.",
				stale_runtime: "Pi is changing sessions. Reopen /artefacts list when Pi is ready.",
				unavailable: "Pi could not read the library. Try again later.",
				session_busy: "Close the current library view first.",
			};
			ui.notify(messages[result.error.code], "error");
			return;
		}
		present(result);
	} finally {
		client?.dispose();
	}
}
