import { galleryStylesheet as compiledGalleryStylesheet } from "#gallery-stylesheet";

import type { ArtefactSummary, Scope, VersionInfo } from "../api/types.ts";
import type { GalleryPage, GalleryQuery } from "../service/gallery-reads.ts";
import { escapeSource, sourceStylesheet } from "./source-highlighting.ts";

export const galleryStylesheet = `${sourceStylesheet}\n${compiledGalleryStylesheet}`;

const scopes: Readonly<Record<Scope, string>> = {
	session: "This session",
	workspace: "This workspace",
	global: "Global",
};

function galleryLink(path: string, input: GalleryQuery): string {
	const { scope, query, cursor, artefactId, versionCursor } = input;
	const params = new URLSearchParams({ scope, query });
	if (cursor !== undefined) {
		params.set("cursor", cursor);
	}
	if (artefactId !== undefined) {
		params.set("artefactId", artefactId);
	}
	if (versionCursor !== undefined) {
		params.set("versionCursor", versionCursor);
	}
	return escapeSource(`${path}?${params.toString()}`);
}

function galleryTitle(title: string): string {
	return title.trim() === "" ? "Untitled artefact" : escapeSource(title);
}

function provenance(entry: ArtefactSummary): string {
	return `<dl><dt>Session</dt><dd>${escapeSource(entry.sessionId)}</dd><dt>Workspace</dt><dd>${escapeSource(entry.workspaceId)}</dd><dt>Published versions</dt><dd>${entry.versionCount}</dd><dt>Head</dt><dd>${entry.head === undefined ? "Unpublished" : `Version ${entry.head.version}`}</dd></dl>`;
}

function versionMarkup(version: VersionInfo): string {
	const created = escapeSource(version.createdAt);
	return `<li><h3>Version ${version.ref.version}: ${escapeSource(version.title)}</h3><p>${escapeSource(version.versionDescription)}</p><dl><dt>Published</dt><dd><time datetime="${created}">${created}</time></dd><dt>Files</dt><dd>${version.files.length}</dd><dt>Version digest</dt><dd><code>${escapeSource(version.sha256)}</code></dd><dt>Library bundle</dt><dd><code>${escapeSource(version.libraryBundleId)}</code></dd></dl></li>`;
}

function galleryContent(path: string, input: GalleryQuery, page: GalleryPage): string {
	const { scope, query, cursor } = input;
	const first = { scope, query };
	const listing = { ...first, ...(cursor === undefined ? {} : { cursor }) };
	if (page.kind === "missing") {
		return `<p>This artefact is not on the current catalogue page.</p><a href="${galleryLink(path, listing)}">Back to results</a>`;
	}
	if (page.kind === "detail") {
		const { artefact, versions } = page;
		const detail = { ...listing, artefactId: artefact.id };
		const next =
			versions.nextCursor === undefined
				? ""
				: `<a href="${galleryLink(path, { ...detail, versionCursor: versions.nextCursor })}">Next versions</a>`;
		const restart =
			input.versionCursor === undefined ? "" : `<a href="${galleryLink(path, detail)}">First versions</a>`;
		return `<section aria-labelledby="artefact"><h2 id="artefact">${galleryTitle(artefact.title)}</h2><p>${escapeSource(artefact.description)}</p>${provenance(artefact)}<p>Artefact ID: <code>${escapeSource(artefact.id)}</code></p></section><section aria-labelledby="versions"><h2 id="versions">Published versions</h2>${versions.items.length === 0 ? "<p>No published versions.</p>" : `<ol>${versions.items.map(versionMarkup).join("")}</ol>`}</section><nav aria-label="Version navigation"><a href="${galleryLink(path, listing)}">Back to results</a>${restart}${next}</nav>`;
	}
	const { catalogue } = page;
	const next =
		catalogue.nextCursor === undefined
			? ""
			: `<a href="${galleryLink(path, { ...first, cursor: catalogue.nextCursor })}">Next results</a>`;
	const restart = cursor === undefined ? "" : `<a href="${galleryLink(path, first)}">First results</a>`;
	const items = catalogue.items
		.map(
			(item) =>
				`<li><h3><a href="${galleryLink(path, { ...listing, artefactId: item.id })}">${galleryTitle(item.title)}</a></h3><p>${escapeSource(item.description)}</p>${provenance(item)}</li>`,
		)
		.join("");
	const navigation = next || restart ? `<nav aria-label="Catalogue pages">${restart}${next}</nav>` : "";
	return `<section aria-labelledby="results"><h2 id="results">Results</h2>${items ? `<ol>${items}</ol>` : "<p>No matching artefacts.</p>"}${navigation}</section>`;
}

export type GalleryView = GalleryPage | { readonly message: string; readonly restartQuery: string };

export function renderGallery(path: string, input: GalleryQuery, result: GalleryView): string {
	const { scope, query } = input;
	const options = Object.entries(scopes)
		.map(([value, label]) => `<option value="${value}"${value === scope ? " selected" : ""}>${label}</option>`)
		.join("");
	const content =
		"message" in result
			? `<p role="status">${escapeSource(result.message)}</p><a href="${galleryLink(path, { scope, query: result.restartQuery })}">Start search again</a>`
			: galleryContent(path, input, result);
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Artefact gallery</title><style>${galleryStylesheet}</style></head><body><main><h1>Artefact gallery</h1><p>Read-only catalogue. Scope follows original provenance, not current bindings.</p><form method="get" action="${path}"><label>Provenance scope<select name="scope">${options}</select></label><label>Search<input type="search" name="query" value="${escapeSource(query)}" maxlength="1024" aria-describedby="search-help"></label><button type="submit">Search</button></form><p id="search-help">Search titles, descriptions and checked text from current published heads.</p>${content}</main></body></html>`;
}
