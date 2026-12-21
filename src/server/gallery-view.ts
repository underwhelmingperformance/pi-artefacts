import { galleryStylesheet as compiledGalleryStylesheet } from "#gallery-stylesheet";

import type { Scope, VersionInfo, VersionRef } from "../api/types.ts";
import type { GalleryEntry, GalleryPage, GalleryQuery } from "../service/gallery-reads.ts";
import { escapeSource, sourceStylesheet } from "./source-highlighting.ts";

export const galleryStylesheet = `${sourceStylesheet}\n${compiledGalleryStylesheet}`;

const scopes: Readonly<Record<Scope, string>> = {
	session: "This session",
	workspace: "This workspace",
	global: "All workspaces",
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

function artefactDetails(entry: GalleryEntry): string {
	const status = entry.head === undefined ? "Unpublished" : `Latest version ${entry.head.version}`;
	const time =
		entry.publishedAt === undefined
			? ""
			: `<time datetime="${escapeSource(entry.publishedAt)}">${escapeSource(entry.publishedAt.slice(0, 19).replace("T", " "))} UTC</time>`;
	return `<p>${escapeSource(entry.description)}</p>
<div class="gallery-info"><span>${status}</span>${time}
<details><summary>Artefact details</summary>
<dl><dt>Published versions</dt><dd>${entry.versionCount}</dd>
<dt>Workspace</dt><dd>${escapeSource(entry.workspaceId)}</dd>
<dt>Session ID</dt><dd><code>${escapeSource(entry.sessionId)}</code></dd>
<dt>Artefact ID</dt><dd><code>${escapeSource(entry.id)}</code></dd></dl></details></div>`;
}

type OpenVersion = (ref: VersionRef) => string;

function versionMarkup(version: VersionInfo, open: OpenVersion): string {
	const created = escapeSource(version.createdAt);
	const number = version.ref.version;
	const files = version.files.length;
	return `<li><div class="gallery-row"><h3>Version ${number}: ${galleryTitle(version.title)}</h3>${open(version.ref)}</div>
<p>${escapeSource(version.versionDescription)}</p>
<div class="gallery-info"><span>${files} ${files === 1 ? "file" : "files"}</span>
<details><summary>Version ${number} details</summary>
<dl><dt>Published</dt><dd><time datetime="${created}">${created}</time></dd>
<dt>Version digest</dt><dd><code>${escapeSource(version.sha256)}</code></dd>
<dt>Library bundle</dt><dd><code>${escapeSource(version.libraryBundleId)}</code></dd></dl></details></div></li>`;
}

function galleryContent(path: string, input: GalleryQuery, page: GalleryPage, open: OpenVersion): string {
	const { scope, query, cursor } = input;
	const first = { scope, query };
	const listing = { ...first, ...(cursor === undefined ? {} : { cursor }) };
	if (page.kind === "missing") {
		return `<p>This artefact isn’t on this page of results.</p><a href="${galleryLink(path, listing)}">Back to results</a>`;
	}
	if (page.kind === "detail") {
		const { artefact, versions } = page;
		const detail = { ...listing, artefactId: artefact.id };
		const historyLink = (versionCursor: string | undefined, label: string) =>
			versionCursor === undefined ? "" : `<a href="${galleryLink(path, { ...detail, versionCursor })}">${label}</a>`;
		return `<section aria-labelledby="artefact"><h2 id="artefact">${galleryTitle(artefact.title)}</h2>
${artefactDetails(artefact)}</section>
<section aria-labelledby="versions"><h2 id="versions">Published versions</h2>
${versions.items.length === 0 ? "<p>No published versions.</p>" : `<ol role="list">${versions.items.map((entry) => versionMarkup(entry, open)).join("")}</ol>`}</section>
<nav aria-label="Version navigation">
<a href="${galleryLink(path, listing)}">Back to results</a>${historyLink(versions.previousCursor, "Newer versions")}${historyLink(versions.nextCursor, "Older versions")}</nav>`;
	}
	const { catalogue } = page;
	const next =
		catalogue.nextCursor === undefined
			? ""
			: `<a href="${galleryLink(path, { ...first, cursor: catalogue.nextCursor })}">Next results</a>`;
	const restart = cursor === undefined ? "" : `<a href="${galleryLink(path, first)}">First results</a>`;
	const items = catalogue.items
		.map((item) => {
			const history = galleryLink(path, { ...listing, artefactId: item.id });
			const passage = item.passage === undefined ? "" : `<blockquote>${escapeSource(item.passage)}</blockquote>`;
			return `<li><div class="gallery-row"><h3><a href="${history}">${galleryTitle(item.title)}</a></h3>${item.head === undefined ? "" : open(item.head)}</div>${passage}${artefactDetails(item)}</li>`;
		})
		.join("");
	const navigation = next || restart ? `<nav aria-label="Search results pages">${restart}${next}</nav>` : "";
	return `<section aria-labelledby="results"><h2 id="results">Results</h2>${items ? `<ol role="list">${items}</ol>` : "<p>No matching artefacts.</p>"}${navigation}</section>`;
}

export type GalleryView = GalleryPage | { readonly message: string; readonly restartQuery: string };

export function renderGallery(path: string, input: GalleryQuery, result: GalleryView, canOpen: boolean): string {
	const open: OpenVersion = ({ artefactId, version }) => {
		if (!canOpen) {
			return "";
		}
		const action = galleryLink(`${path}/open/${artefactId}/${version}`, input);
		return `<form method="post" action="${action}" target="_blank" rel="noopener"><button type="submit">Open version ${version}</button></form>`;
	};
	const { scope, query } = input;
	const options = Object.entries(scopes)
		.map(([value, label]) => `<option value="${value}"${value === scope ? " selected" : ""}>${label}</option>`)
		.join("");
	const content =
		"message" in result
			? `<p role="status">${escapeSource(result.message)}</p><a href="${galleryLink(path, { scope, query: result.restartQuery })}">Start search again</a>`
			: galleryContent(path, input, result, open);
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Artefact gallery</title><style>${galleryStylesheet}</style></head>
<body><main class="gallery"><header><h1>Artefact gallery</h1>
<p>Browse version history without changing your selection in Pi.</p></header>
<form method="get" action="${path}">
<label>Created in<select name="scope">${options}</select></label>
<label>Search<input type="search" name="query" value="${escapeSource(query)}" maxlength="1024" aria-describedby="search-help"></label>
<button type="submit">Search</button></form>
<p id="search-help">Search titles, descriptions and text in the latest published version.</p>
${content}</main></body></html>`;
}
