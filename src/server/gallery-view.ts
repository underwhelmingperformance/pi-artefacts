import { isAbsolute } from "node:path";

import { galleryStylesheet as compiledGalleryStylesheet } from "#gallery-stylesheet";

import type { Scope, VersionInfo, VersionRef } from "../api/types.ts";
import { firstGalleryPage } from "../service/gallery-reads.ts";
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
	if (input.search !== undefined) {
		params.set("search", input.search);
	}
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

function publicationDate(stamp: string): string {
	return `<time datetime="${escapeSource(stamp)}">${escapeSource(stamp.slice(0, 10))}</time>`;
}

function publicationTime(stamp: string): string {
	return `<time datetime="${escapeSource(stamp)}">${escapeSource(stamp.slice(0, -1).replace("T", " "))} UTC</time>`;
}

function artefactDetails(entry: GalleryEntry): string {
	const workspace = isAbsolute(entry.workspaceId)
		? `<dt>Workspace</dt><dd>${escapeSource(entry.workspaceId)}</dd>`
		: "";
	const status = entry.head === undefined ? "Unpublished" : `Latest version ${entry.head.version}`;
	const date = entry.publishedAt === undefined ? "" : publicationDate(entry.publishedAt);
	const published =
		entry.publishedAt === undefined ? "" : `<dt>Published</dt><dd>${publicationTime(entry.publishedAt)}</dd>`;
	return `<p>${escapeSource(entry.description)}</p>
<div class="gallery-info"><span>${status}</span>${date}
<details><summary>Artefact details</summary>
<dl><dt>Published versions</dt><dd>${entry.versionCount}</dd>${published}${workspace}</dl></details></div>`;
}

type OpenVersion = (ref: VersionRef, title: string) => string;

function versionMarkup(version: VersionInfo, open: OpenVersion): string {
	const number = version.ref.version;
	const files = version.files.length;
	const bytes = version.files.reduce((total, file) => total + BigInt(file.bytes), 0n);
	return `<li><div class="gallery-row"><h3>Version ${number}: ${galleryTitle(version.title)}</h3>${open(version.ref, version.title)}</div>
<p>${escapeSource(version.versionDescription)}</p>
<div class="gallery-info"><span>${files} ${files === 1 ? "file" : "files"}</span>${publicationDate(version.createdAt)}
<details><summary>Version ${number} details</summary>
<dl><dt>Published</dt><dd>${publicationTime(version.createdAt)}</dd>
<dt>Total file size</dt><dd>${bytes} ${bytes === 1n ? "byte" : "bytes"}</dd></dl></details></div></li>`;
}

function galleryContent(path: string, input: GalleryQuery, page: GalleryPage, open: OpenVersion): string {
	const { cursor } = input;
	const first = firstGalleryPage(input);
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
	const resultsLink = (target: string | undefined, label: string) =>
		target === undefined ? "" : `<a href="${galleryLink(path, { ...first, cursor: target })}">${label}</a>`;
	const previous = resultsLink(catalogue.previousCursor, "Previous results");
	const next = resultsLink(catalogue.nextCursor, "Next results");
	const restart = previous ? `<a href="${galleryLink(path, first)}">First results</a>` : "";
	const items = catalogue.items
		.map((item) => {
			const title = galleryTitle(item.title);
			const history = galleryLink(path, { ...listing, artefactId: item.id });
			const passage = item.passage === undefined ? "" : `<blockquote>${escapeSource(item.passage)}</blockquote>`;
			return `<li><div class="gallery-row"><h3>${title}</h3><a href="${history}" aria-label="History for ${title}">History</a>${item.head === undefined ? "" : open(item.head, item.title)}</div>${passage}${artefactDetails(item)}</li>`;
		})
		.join("");
	const navigation = next || restart ? `<nav aria-label="Search results pages">${restart}${previous}${next}</nav>` : "";
	return `<section aria-labelledby="results"><h2 id="results">Results</h2>${items ? `<ol role="list">${items}</ol>` : "<p>No matching artefacts.</p>"}${navigation}</section>`;
}

export type GalleryView =
	| GalleryPage
	| {
			readonly message: string;
			readonly restart: GalleryQuery;
			readonly action: "Start search again" | "Search titles and descriptions";
	  };

export function renderGallery(path: string, input: GalleryQuery, result: GalleryView, canOpen: boolean): string {
	const open: OpenVersion = ({ artefactId, version }, title) => {
		if (!canOpen) {
			return "";
		}
		const action = galleryLink(`${path}/open/${artefactId}/${version}`, input);
		return `<form method="post" action="${action}" target="_blank" rel="noopener"><button type="submit" aria-label="Open version ${version} of ${galleryTitle(title)}">Open version ${version}</button></form>`;
	};
	const { scope, query } = input;
	const metadata = input.search === "metadata";
	const help = metadata
		? `<p id="search-help">Search titles and descriptions only.</p><a href="${galleryLink(path, { scope, query })}">Include page text</a>`
		: '<p id="search-help">Search titles, descriptions and text in the latest published version.</p>';
	const options = Object.entries(scopes)
		.map(([value, label]) => `<option value="${value}"${value === scope ? " selected" : ""}>${label}</option>`)
		.join("");
	const content =
		"message" in result
			? `<p role="status">${escapeSource(result.message)}</p><a href="${galleryLink(path, result.restart)}">${result.action}</a>`
			: galleryContent(path, input, result, open);
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Artefact library</title><style>${galleryStylesheet}</style></head>
<body><main class="gallery"><header><h1>Artefact library</h1>
<p>Versions open read-only. Browsing leaves your selection in Pi unchanged.</p></header>
<form method="get" action="${path}">
<label>Created in<select name="scope">${options}</select></label>
<label>Search<input type="search" name="query" value="${escapeSource(query)}" maxlength="1024" aria-describedby="search-help"></label>
${metadata ? '<input type="hidden" name="search" value="metadata">' : ""}
<button type="submit">Search</button></form>
${help}
${content}</main></body></html>`;
}
