/// <reference lib="esnext.error" />

import { Buffer, isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import pMap from "p-map";
import type { ReadonlyDeep } from "type-fest";

import { followingBridge } from "#following-bridge-script";
import { followingView } from "#following-view-script";
import { pageDataView } from "#page-data-view-script";
import { reviewStylesheet as commentStylesheet } from "#review-stylesheet";
import { reviewScript } from "#viewer-comments-script";
import { exportView } from "#viewer-export-script";
import { sourceViewScript } from "#viewer-script";

import { parseVersionRef } from "../api/identifiers.ts";
import type { ExecutionState, FileInfo, ReadSnapshot, VersionInfo, VersionRef } from "../api/types.ts";
import { DEFAULT_FILE_INPUT_LIMITS, inspectByteView } from "../domain/owned-files.ts";
import type { OwnedFiles } from "../domain/owned-files.ts";
import { decodeVersionInfo } from "../domain/storage-model.ts";
import { createPngDecoder } from "../export/png.ts";
import type { RenditionTarget } from "../export/rendition-targets.ts";
import { STATIC_HTML_LIMITS } from "../export/static-html-types.ts";
import {
	omitsScripts,
	STATIC_POLICY,
	StaticHtmlError,
	staticHtmlOmissions,
	transformReviewRendition,
	transformStaticHtml,
} from "../export/static-html.ts";
import type { ReviewContent } from "../export/static-html.ts";
import { RenderError } from "../render/types.ts";
import type { RenderResult } from "../render/types.ts";
import { FollowingPreview } from "./following-preview.ts";
import type { OpenFollowing, ReadFollowing } from "./following.ts";
import { renditionReviewBridge, renditionReviewBridgeHash, renditionReviewOutline } from "./rendition-review-bridge.ts";
import { createSourceHighlighter, escapeSource } from "./source-highlighting.ts";
import type { SourceHighlighter } from "./source-highlighting.ts";
import { sourceViewStylesheet } from "./source-view.ts";
import { viewerCommentControls, viewerCommentsMarkup } from "./viewer-comments-view.ts";
import { viewerElementPickerStylesheet } from "./viewer-element-picker.ts";

export type CheckedPublishedSnapshot = Omit<ReadSnapshot, "files"> & {
	readonly files: readonly {
		readonly info: ReadSnapshot["version"]["files"][number];
		readonly data: Readonly<Uint8Array>;
	}[];
};

type ReadLibraries = (id: string) => Promise<OwnedFiles | undefined>;

/** Return one complete bounded checked publication, never draft or arbitrary filesystem reads. */
export interface CheckedPublishedReader {
	readonly readPublished: (input: {
		readonly ref: VersionRef;
		readonly limitBytes: number;
	}) => Promise<CheckedPublishedSnapshot>;
	readonly readLibraries?: ReadLibraries;
}

type PrepareExport = () => { readonly download: () => string };

export type InteractivePreview = Pick<StaticViewer, "url" | "close"> &
	Pick<RenderResult, "diagnostics" | "omittedDiagnostics"> & { readonly exportHtml?: PrepareExport };

export interface PreviewReader extends CheckedPublishedReader {
	readonly openFollowing?: OpenFollowing;
	readonly readFollowing?: ReadFollowing;
	readonly startInteractivePreview?: (
		shellOrigin: string,
		publication: ReadonlyDeep<ReadSnapshot>,
		readLibraries: ReadLibraries,
	) => Promise<InteractivePreview>;
}

export interface PreviewRequest {
	readonly method: string;
	readonly target: string;
	readonly hosts: readonly string[];
	readonly rawHeaders?: readonly string[];
	readonly disconnectSignal?: Readonly<AbortSignal>;
}

export interface PreviewResponse {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
}

/** Resolve a deferred response synchronously at dispatch, before writing headers or body. */
export type LoopbackResponse = PreviewResponse | (() => PreviewResponse);
export type LoopbackHandler<Response = PreviewResponse> = (request: PreviewRequest) => Response;
export interface PreviewListener {
	readonly origin: string;
	readonly close: () => Promise<void>;
}
export type LoopbackListener<Response = PreviewResponse> = (
	handler: LoopbackHandler<Response>,
) => Promise<PreviewListener>;

/** Read only the exact earlier entry; the native caller supplies its dispatch-time branch guard. */
export type ReadPreviousSource = (
	ref: VersionRef,
	setResponseGuard: (isBranchActive: () => boolean) => void,
	signal: Readonly<AbortSignal>,
) => Promise<CheckedPublishedSnapshot>;

export interface PreviousSource {
	/** The greatest lower published version, resolved from the checked manifest by the caller. */
	readonly ref: VersionRef;
	readonly read: ReadPreviousSource;
}

type PreviewRouteResult = LoopbackResponse | Promise<LoopbackResponse>;

type RegisterComments = (
	path: string,
	origin: string,
	content: ReviewContent,
	earlierAvailable: boolean,
	renditionPath: string,
) => void;

type InertPreviewDependencies = PreviewReader & {
	/** A fresh, cryptographically random 256-bit lower-case hexadecimal capability per preview. */
	readonly capability: () => string;
	readonly registerOpen?: (path: string, origin: string) => void;
	readonly renderedExport?: (path: string, origin: string, html: string, sectionCount: number) => void;
	readonly pageData?: (path: string, origin: string) => void;
} & (
		| {
				readonly listen: LoopbackListener;
				readonly comments?: undefined;
				readonly previousSource?: undefined;
				readonly readFollowing?: undefined;
		  }
		| {
				readonly listen: LoopbackListener<PreviewRouteResult>;
				readonly comments?: RegisterComments;
				readonly previousSource?: undefined;
				readonly readFollowing: ReadFollowing;
		  }
		| {
				readonly listen: LoopbackListener<PreviewRouteResult>;
				readonly comments?: RegisterComments;
				readonly previousSource: PreviousSource;
				readonly readFollowing?: undefined;
		  }
		| {
				readonly listen: LoopbackListener<PreviewRouteResult>;
				readonly comments: RegisterComments;
				readonly previousSource?: undefined;
				readonly readFollowing?: undefined;
		  }
	);

export interface StaticViewer {
	readonly url: string;
	readonly commentControls?: boolean;
	readonly execution: Extract<ExecutionState, { readonly status: "inert" }>;
	readonly close: () => Promise<void>;
}

export interface InertPreview extends StaticViewer {
	readonly ref: VersionRef;
}

export class InertPreviewError extends Error {
	constructor(message: string, options?: Readonly<ErrorOptions>) {
		super(message, options);
		this.name = "InertPreviewError";
	}
}

type PreparationFailure = RenderError["reason"] | "libraries" | "listener";

const preparationFailures: Readonly<Record<PreparationFailure, string>> = {
	listener: "Could not open a local port for this preview.",
	libraries: "The offline libraries for this version are unavailable.",
	"invalid-input": "The published files or offline libraries are invalid.",
	"invalid-utf8": "The index.html file is not valid UTF-8.",
	limit: "The document exceeds a rendering limit.",
	"unknown-resource": "The document requests an unknown offline library.",
	"missing-resource": "This version lacks a required offline library file.",
	"resource-placement": "An offline library is on the wrong HTML element.",
	transform: "The viewer could not prepare this version for interactive viewing.",
};

export class InteractivePreviewUnavailableError extends Error {
	override readonly name = "InteractivePreviewUnavailableError";
	readonly reason: PreparationFailure;

	constructor(reason: PreparationFailure, options?: Readonly<ErrorOptions>) {
		super(preparationFailures[reason], options);
		this.reason = reason;
	}
}

const deniedPolicy = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox;";

export function previewResponse(
	status: number,
	body: string,
	policy = deniedPolicy,
	contentType = status === 200 ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
): PreviewResponse {
	return {
		status,
		headers: {
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff",
			"Content-Type": contentType,
			"Content-Security-Policy": policy,
		},
		body,
	};
}

function notFound(): PreviewResponse {
	return previewResponse(404, "Not found");
}

const sourceStyleHash = createHash("sha256").update(sourceViewStylesheet).digest("base64");
const followingBridgeHash = createHash("sha256").update(followingBridge).digest("base64");
const pageDataViewHash = createHash("sha256").update(pageDataView).digest("base64");
const followingViewHash = createHash("sha256").update(followingView).digest("base64");
const exportViewHash = createHash("sha256").update(exportView).digest("base64");
const sourceScriptHash = createHash("sha256").update(sourceViewScript).digest("base64");
const limitedRenditionStyle =
	"html{--π-notice:0px!important}body>header[data-static-copy]{display:none}:where(pre,table){overflow:auto}:where(img){max-width:100%}:where(img[width][height]){height:auto;aspect-ratio:attr(width type(<number>)) / attr(height type(<number>))}:where(body[data-plain] table:not([hidden])){display:block}:where(body:not([data-plain]) :has(>table)){min-width:0;overflow-x:auto}";
const reviewStylesheet = `${sourceViewStylesheet}\n${commentStylesheet}\n${viewerElementPickerStylesheet}`;
const reviewStyleHash = createHash("sha256").update(reviewStylesheet).digest("base64");
const reviewScriptHash = createHash("sha256").update(reviewScript).digest("base64");

export function previewHtml(html: string) {
	return html.replace("<style>", `<style>${limitedRenditionStyle}`);
}

function pickerInventory(targets: ReadonlyMap<string, RenditionTarget>): string {
	const entries = Array.from(targets, ([id, { label }], index) => [id, { label, ordinal: index + 1 }]);
	return escapeSource(JSON.stringify(entries));
}

type FileSource =
	| { readonly kind: "image"; readonly src: string; readonly path: string; readonly label: string }
	| { readonly kind: "text"; readonly html: string }
	| { readonly kind: "unavailable"; readonly reason: string };

interface PublishedSource {
	readonly info: FileInfo;
	readonly content: FileSource;
}

const sourceMediaTypes = new Set([
	"text/html",
	"text/css",
	"text/javascript",
	"text/plain",
	"text/markdown",
	"application/json",
	"image/svg+xml",
]);

function checkedVersion(snapshot: CheckedPublishedSnapshot, ref: VersionRef): VersionInfo {
	try {
		const version = decodeVersionInfo(snapshot.version);
		if (version.ref.artefactId !== ref.artefactId || version.ref.version !== ref.version) {
			throw new InertPreviewError("An exact published version is required.");
		}
		return version;
	} catch (error) {
		throw new InertPreviewError("Invalid published file metadata.", { cause: error });
	}
}

function detachedSourceBytes(data: Readonly<Uint8Array>, expectedBytes: number): Buffer {
	try {
		const view = inspectByteView(data);
		if (view.bytes !== expectedBytes) {
			throw new InertPreviewError("Published source byte length differs from its metadata.");
		}
		return Buffer.from(new Uint8Array(view.data));
	} catch (error) {
		throw new InertPreviewError("Published source must contain bounded, detached bytes.", { cause: error });
	}
}

function checkedFile(info: FileInfo, file: CheckedPublishedSnapshot["files"][number] | undefined): Buffer {
	if (file === undefined || !isDeepStrictEqual(file.info, info)) {
		throw new InertPreviewError("An exact, complete published file snapshot is required.");
	}
	const data = detachedSourceBytes(file.data, info.bytes);
	if (createHash("sha256").update(data).digest("hex") !== info.sha256) {
		throw new InertPreviewError("Published source digest differs from its metadata.");
	}
	return data;
}

function checkedSource(bytes: Readonly<Buffer>, info: FileInfo, highlighter: SourceHighlighter): FileSource {
	if (!sourceMediaTypes.has(info.mediaType)) {
		const next = info.mediaType.startsWith("image/") ? "a PNG preview" : "a text description";
		return {
			kind: "unavailable",
			reason: `${info.mediaType} file · ${info.bytes} bytes. No preview is available for this file type. Ask Pi for ${next}.`,
		};
	}
	if (!isUtf8(bytes) || bytes.some((byte) => byte === 127 || (byte < 32 && ![9, 10, 12, 13].includes(byte)))) {
		return { kind: "unavailable", reason: "Binary or invalid UTF-8 file. Ask Pi for a UTF-8 text copy." };
	}
	return { kind: "text", html: highlighter.render(bytes.toString("utf8"), info.mediaType).html };
}

type InertRendition =
	| {
			readonly kind: "available";
			readonly html: string;
			readonly sectionCount: number;
			readonly scriptsOmitted: boolean;
			readonly content: ReviewContent;
			readonly omissions: readonly string[];
	  }
	| { readonly kind: "unavailable"; readonly error: Readonly<StaticHtmlError> };

function checkedPublication(snapshot: CheckedPublishedSnapshot, ref: VersionRef) {
	const version = checkedVersion(snapshot, ref);
	if (snapshot.truncated || snapshot.files.length !== version.files.length) {
		throw new InertPreviewError("An exact, complete published version snapshot is required.");
	}
	const files = new Map(snapshot.files.map((file) => [file.info.path, file]));
	if (files.size !== version.files.length) {
		throw new InertPreviewError("Duplicate published snapshot members.");
	}
	// Validate and detach every member before the asynchronous transform; refusal must not mask corruption.
	const checkedFiles = version.files.map((info) => ({ info, data: checkedFile(info, files.get(info.path)) }));
	const entry = checkedFiles.find(({ info }) => info.path === "index.html");
	if (entry?.info.mediaType !== "text/html") {
		throw new InertPreviewError("Published index.html metadata is required.");
	}
	return { version, checkedFiles, entry };
}

async function prepareRendition(
	publication: ReadonlyDeep<ReadSnapshot>,
	mode: "review" | "static",
): Promise<InertRendition> {
	try {
		const { document, ...content } =
			mode === "review"
				? await transformReviewRendition(publication)
				: { document: await transformStaticHtml(publication) };
		return {
			kind: "available",
			html: document.html,
			sectionCount: document.sectionCount,
			scriptsOmitted: omitsScripts(document),
			content,
			omissions: staticHtmlOmissions(document),
		};
	} catch (error) {
		if (!(error instanceof StaticHtmlError)) {
			throw error;
		}
		return { kind: "unavailable", error };
	}
}

async function preparePreview(
	ref: VersionRef,
	reader: CheckedPublishedReader,
	review: boolean,
): Promise<{
	readonly publication: ReadonlyDeep<ReadSnapshot>;
	readonly sources: readonly PublishedSource[];
	readonly rendition: InertRendition;
	readonly download: InertRendition;
}> {
	const snapshot = await reader.readPublished({
		ref: { ...ref },
		limitBytes: DEFAULT_FILE_INPUT_LIMITS.versionBytes,
	});
	const { version, checkedFiles } = checkedPublication(snapshot, ref);
	const highlighter = createSourceHighlighter();
	const decodePng = createPngDecoder(STATIC_HTML_LIMITS.imagePixels);
	const sources = await pMap(
		checkedFiles.toSorted(
			(left, right) => Number(right.info.path === "index.html") - Number(left.info.path === "index.html"),
		),
		async ({ info, data }): Promise<PublishedSource> => {
			if (info.mediaType !== "image/png") {
				return { info, content: checkedSource(data, info, highlighter) };
			}
			if (data.byteLength > STATIC_HTML_LIMITS.assetBytes) {
				const limit = STATIC_HTML_LIMITS.assetBytes / (1024 * 1024);
				return {
					info,
					content: {
						kind: "unavailable",
						reason: `This PNG exceeds the ${limit} MiB display limit. Ask Pi for a smaller image.`,
					},
				};
			}
			try {
				const png = await decodePng(data);
				if (png !== undefined) {
					const src = `data:image/png;base64,${Buffer.from(png.data).toString("base64")}`;
					const warning = png.metadataOmitted ? ". Metadata was removed. Colours and orientation may differ." : "";
					const label = `Image preview · Version ${ref.version}${warning}`;
					return { info, content: { kind: "image", path: info.path, src, label } };
				}
			} catch (error) {
				if (!(error instanceof StaticHtmlError)) {
					throw error;
				}
				if (error.code === "limit") {
					const limit = STATIC_HTML_LIMITS.imagePixels.toLocaleString("en-GB");
					return {
						info,
						content: {
							kind: "unavailable",
							reason: `The PNGs exceed the shared limit of ${limit} pixels. Ask Pi for smaller images.`,
						},
					};
				}
			}
			return {
				info,
				content: {
					kind: "unavailable",
					reason: `PNG image · ${info.bytes} bytes. This image could not be displayed. Ask Pi for a non-interlaced 8-bit RGB or RGBA PNG.`,
				},
			};
		},
		{ concurrency: 1 },
	);
	const publication = { version, files: checkedFiles, truncated: false };
	const download = await prepareRendition(publication, "static");
	const rendition = review ? await prepareRendition(publication, "review") : download;
	return { publication, sources, rendition, download };
}

function exportFile(title: string, version: number) {
	const words = title
		.normalize("NFC")
		.replaceAll(/[^\p{L}\p{M}\p{N}_-]+/gu, " ")
		.trim();
	const maxStemBytes = 255 - Buffer.byteLength(`-v${version}-interactive.html`);
	let stem = "";
	for (const character of words) {
		if (Buffer.byteLength(stem + character) > maxStemBytes) {
			break;
		}
		stem += character;
	}
	return `${stem.trimEnd() || "Artefact"}-v${version}`;
}

function htmlAttachment(file: string, html: string): PreviewResponse {
	const filename = `${file}.html`;
	const disposition = /^[a-zA-Z0-9 _.-]+$/u.test(filename)
		? `attachment; filename="${filename}"`
		: `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`;
	const response = previewResponse(200, html);
	return {
		...response,
		headers: {
			...response.headers,
			"Content-Disposition": disposition,
		},
	};
}

function interactiveAttachment(file: string, prepare: PrepareExport, action: "check" | "download"): PreviewResponse {
	try {
		const prepared = prepare();
		return action === "check" ? previewResponse(200, "") : htmlAttachment(`${file}-interactive`, prepared.download());
	} catch (error) {
		if (error instanceof RenderError) {
			return previewResponse(422, `Interactive HTML is unavailable. ${error.message}`);
		}
		throw error;
	}
}

function renditionHelp(introduction: string, rendition: InertRendition): string {
	if (rendition.kind === "unavailable") {
		return introduction;
	}
	return escapeSource([introduction, ...rendition.omissions].join(" "));
}

function exportControl(
	version: number,
	file: string,
	path: string,
	download: InertRendition,
	renderPath: string | undefined,
	interactivePath: string | undefined,
): string {
	const sectionCount = download.kind === "available" ? download.sectionCount : 0;
	const sections =
		sectionCount === 0
			? ""
			: `<label><input type="checkbox" id="expand-sections" autocomplete="off"> Expand all sections in PNG and PDF</label>`;
	const formats =
		renderPath === undefined
			? ""
			: `<div id="render-export" hidden data-endpoint="${renderPath}" data-file="${file}" data-sections="${sectionCount}" data-version="${version}">
<p id="render-export-help">Download the static document for version ${version} as an image or a PDF. Pi uses local Chromium to render the file.</p>
${sections}
<button type="button" id="export-png" aria-describedby="render-export-help">Download PNG</button>
<button type="button" id="export-pdf" aria-describedby="render-export-help">Download PDF</button>
<button type="button" id="cancel-export" hidden>Cancel export</button>
<p id="export-status" role="status"></p></div>`;
	const content =
		download.kind === "unavailable"
			? `<p>Static HTML is unavailable for version ${version}.</p><p>${escapeSource(download.error.message)}.</p>`
			: `<p id="static-export-help">${renditionHelp("This copy of index.html excludes scripts, comments and app data.", download)}</p>
<p><a href="${path}" target="_blank" rel="noopener noreferrer" aria-describedby="static-export-help">Download static HTML (version ${version})</a></p>${formats}`;
	const interactive =
		interactivePath === undefined
			? ""
			: `<p role="status" id="interactive-status" data-check="${interactivePath}/check">Enable JavaScript to check interactive HTML.</p>
<div id="interactive-download" hidden><p id="interactive-export-help">Interactive HTML has weaker isolation. The file cannot enforce the viewer’s network restrictions. Choose Run in the saved file only if you trust its scripts. Comments and app data are excluded.</p>
<p><a href="${interactivePath}" target="_blank" rel="noopener noreferrer" aria-describedby="interactive-export-help">Download interactive HTML (version ${version})</a></p></div>`;
	return `<details><summary>Export</summary>${content}${interactive}</details>`;
}

// The viewer controller reuses this file query on the corresponding source route.
function selectionPath(path: string, index: number): string {
	return index === 0 ? path : `${path}?file=${index}`;
}

function sourceMarkup(source: FileSource): string {
	if (source.kind === "image") {
		return `<img alt="${escapeSource(source.path)}" src="${source.src}" data-label="${escapeSource(source.label)}">`;
	}
	return source.kind === "text"
		? `<pre><code>${source.html}</code></pre>`
		: `<p role="status">${escapeSource(source.reason)}</p>`;
}

function entrySource(entry: FileInfo, source: FileSource, ref: VersionRef, asPage: boolean): string {
	const fragment = sourceMarkup(source);
	if (!asPage) {
		return fragment;
	}
	const label = `Exact source — version ${ref.version}`;
	const file = escapeSource(entry.path);
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${label}: ${file}</title><style>${sourceViewStylesheet}</style><body><main><h1>${label}</h1><h2>${file}</h2><div id="source" role="region" aria-label="Published source" tabindex="0">${fragment}</div></main></body></html>`;
}

export function originalEntrySource(snapshot: CheckedPublishedSnapshot, ref: VersionRef): string {
	const { entry } = checkedPublication(snapshot, ref);
	const source = checkedSource(entry.data, entry.info, createSourceHighlighter());
	return entrySource(entry.info, source, ref, true);
}

function previousEntryResponse(snapshot: CheckedPublishedSnapshot, ref: VersionRef, asPage: boolean): PreviewResponse {
	const version = checkedVersion(snapshot, ref);
	const entry = version.files.find((info) => info.path === "index.html");
	if (entry?.mediaType !== "text/html" || snapshot.truncated || snapshot.files.length !== 1) {
		throw new InertPreviewError("An exact published entry file is required.");
	}
	const source = checkedSource(checkedFile(entry, snapshot.files[0]), entry, createSourceHighlighter());
	if (source.kind !== "text") {
		throw new InertPreviewError("The published entry source is unavailable as text.");
	}
	const html = entrySource(entry, source, ref, asPage);
	return previewResponse(200, html, asPage ? `${deniedPolicy} style-src 'sha256-${sourceStyleHash}';` : deniedPolicy);
}

export function checkedLoopbackHost(listener: PreviewListener): string {
	if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(listener.origin)) {
		throw new InertPreviewError("The preview listener must bind an IPv4 loopback port.");
	}
	const url = new URL(listener.origin);
	if (url.origin !== listener.origin) {
		throw new InertPreviewError("Invalid loopback origin.");
	}
	return url.host;
}

type OwnedListener = Pick<PreviewListener, "close">;

async function closeListeners(
	listeners: readonly OwnedListener[],
	release: (listener: OwnedListener) => void,
): Promise<void> {
	const results = await Promise.allSettled(
		listeners.toReversed().map(async (listener) => {
			await listener.close();
			release(listener);
		}),
	);
	const errors: Error[] = [];
	for (const result of results) {
		if (result.status === "rejected") {
			const error: unknown = result.reason;
			errors.push(Error.isError(error) ? error : new InertPreviewError("Listener cleanup failed.", { cause: error }));
		}
	}
	if (errors.length > 0) {
		throw new AggregateError(errors, "Failed to close preview listeners");
	}
}

export function renditionPolicy(origin: string): string {
	return `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors ${origin};`;
}

function interactiveDiagnostics({ diagnostics, omittedDiagnostics }: InteractivePreview): string {
	const count = diagnostics.length + omittedDiagnostics;
	if (count === 0) {
		return "";
	}
	const items = diagnostics
		.map(({ line, column, message }) => {
			const row = line === undefined ? "" : `, line ${line}`;
			const offset = column === undefined ? "" : `, column ${column}`;
			return `<li>index.html${row}${offset}: ${escapeSource(message)}</li>`;
		})
		.join("");
	const omitted = omittedDiagnostics === 0 ? "" : `<p>${omittedDiagnostics} more omitted.</p>`;
	return `<details id="interactive-diagnostics"><summary aria-label="Details · HTML diagnostics (${count})">Details</summary><ol aria-label="HTML diagnostics" tabindex="0">${items}</ol>${omitted}</details>`;
}

async function interactiveFrame(
	reader: PreviewReader,
	origin: string,
	capability: string,
	publication: ReadonlyDeep<ReadSnapshot>,
	own: (listener: OwnedListener) => void,
): Promise<{ readonly url?: string; readonly notice: string; readonly exportHtml?: PrepareExport }> {
	const { startInteractivePreview: start, readLibraries } = reader;
	if (start === undefined || readLibraries === undefined) {
		return { notice: "" };
	}
	try {
		const interactive = await start(origin, publication, readLibraries);
		own(interactive);
		const { url } = interactive;
		const location = URL.parse(url);
		if (
			!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/[0-9a-f]{64}\/files\/index\.html$/u.test(url) ||
			location === null ||
			location.href !== url ||
			location.origin === origin ||
			url.includes(capability)
		) {
			throw new InertPreviewError("Expected a separate loopback URL for the interactive preview.");
		}
		return {
			url,
			notice: interactiveDiagnostics(interactive),
			...(interactive.exportHtml === undefined ? {} : { exportHtml: interactive.exportHtml }),
		};
	} catch (error) {
		if (error instanceof InteractivePreviewUnavailableError) {
			const reason = preparationFailures[error.reason];
			return {
				notice: `<details id="interactive-diagnostics"><summary>Run unavailable</summary><p>${escapeSource(reason)}</p></details>`,
			};
		}
		throw error;
	}
}

export async function startInertPreview(value: unknown, dependencies: InertPreviewDependencies): Promise<InertPreview> {
	const parsed = parseVersionRef(value);
	if (!parsed.ok) {
		throw new InertPreviewError(parsed.error.message);
	}
	const ref = parsed.value;
	const { comments, previousSource, readFollowing } = dependencies;
	let previous: VersionRef | undefined = undefined;
	if (previousSource !== undefined) {
		const candidate = parseVersionRef(previousSource.ref);
		if (!candidate.ok || candidate.value.artefactId !== ref.artefactId || candidate.value.version >= ref.version) {
			throw new InertPreviewError("An earlier version of the same artefact is required.");
		}
		previous = candidate.value;
	}
	const { publication, sources, rendition, download } = await preparePreview(ref, dependencies, comments !== undefined);
	const { title } = publication.version;
	const capability = dependencies.capability();
	if (!/^[0-9a-f]{64}$/u.test(capability)) {
		throw new InertPreviewError("Invalid preview capability.");
	}
	const shellPath = `/p/${capability}/viewer`;
	const downloadStem = exportFile(title, ref.version);
	const exportPath = `/p/${capability}/export/static.html`;
	const interactivePath = `/p/${capability}/export/interactive.html`;
	const isDownload = (target: string) => target === exportPath || target === interactivePath;
	const sourcePath = `/p/${capability}/source`;
	const content = rendition.kind === "available" ? rendition.content : {};
	const { targets } = content;
	const navigation =
		targets === undefined ? undefined : createHash("sha256").update(`review-rendition:${capability}`).digest("hex");
	const renditionPath = `/p/${navigation ?? capability}/rendition`;
	const followPath = `/p/${capability}/follow`;
	const previousPath =
		previous === undefined ? undefined : `/p/${capability}/versions/${previous.version}/entry-source`;
	const previousPagePath = previousPath === undefined ? undefined : `${previousPath}?page=1`;
	const sourceReadCancellation = new AbortController();
	let activeSourceRead: Promise<void> | undefined = undefined;
	const listeners: OwnedListener[] = [];
	const own = (listener: OwnedListener) => {
		listeners.push(listener);
	};
	const drainListeners = () =>
		closeListeners(listeners, (listener) => {
			listeners.splice(listeners.indexOf(listener), 1);
		});
	let ready = false;
	let shellHost = "";
	// Retain each checked escaped file once, not the entire corpus in every selectable page.
	const documents = new Map<string, () => PreviewResponse>();
	const accepts = (request: PreviewRequest): boolean =>
		ready &&
		request.method === "GET" &&
		request.hosts.length === 1 &&
		request.hosts[0] === shellHost &&
		(!isDownload(request.target) || request.disconnectSignal?.aborted !== true);
	const route = (request: PreviewRequest): PreviewResponse =>
		(accepts(request) ? documents.get(request.target)?.() : undefined) ?? notFound();
	async function readPreviousEntry(
		candidate: VersionRef,
		read: ReadPreviousSource,
		asPage: boolean,
		disconnectSignal?: Readonly<AbortSignal>,
	): Promise<LoopbackResponse> {
		const signal =
			disconnectSignal === undefined
				? sourceReadCancellation.signal
				: AbortSignal.any([sourceReadCancellation.signal, disconnectSignal]);
		const admission: { isBranchActive?: () => boolean } = {};
		const isRequestActive = () => ready && !signal.aborted && admission.isBranchActive?.() !== false;
		const admitted = (response: PreviewResponse) => () => (isRequestActive() ? response : notFound());
		const completion = Promise.withResolvers<void>();
		activeSourceRead = completion.promise;
		try {
			const snapshot = await read(
				{ ...candidate },
				(guard) => {
					admission.isBranchActive = guard;
				},
				signal,
			);
			return isRequestActive() ? admitted(previousEntryResponse(snapshot, candidate, asPage)) : notFound();
		} catch {
			return admitted(previewResponse(503, "Exact source for the earlier version is unavailable."));
		} finally {
			activeSourceRead = undefined;
			completion.resolve();
		}
	}
	let origin = "";
	const follow =
		readFollowing === undefined
			? undefined
			: new FollowingPreview(
					readFollowing,
					async (snapshot) => {
						const { version, checkedFiles } = checkedPublication(snapshot, {
							artefactId: ref.artefactId,
							version: snapshot.version.ref.version,
						});
						const { document } = await transformReviewRendition({ version, files: checkedFiles, truncated: false });
						const frame = previewResponse(
							200,
							`${previewHtml(document.html).slice(0, -"</body></html>".length)}<script data-following="${version.ref.version}">${followingBridge}</script></body></html>`,
							`${renditionPolicy(origin)} script-src 'sha256-${followingBridgeHash}'; sandbox allow-scripts;`,
						);
						return { frame, omissions: staticHtmlOmissions(document) };
					},
					() =>
						previewResponse(
							404,
							`<!doctype html><script data-following="unavailable">${followingBridge}</script>`,
							`${renditionPolicy(origin)} script-src 'sha256-${followingBridgeHash}'; sandbox allow-scripts;`,
							"text/html; charset=utf-8",
						),
					followPath,
					renditionPath,
				);
	const listen = () => {
		if (
			dependencies.readFollowing === undefined &&
			dependencies.previousSource === undefined &&
			dependencies.comments === undefined
		) {
			return dependencies.listen(route);
		}
		return dependencies.listen((request) => {
			if (!accepts(request)) {
				return notFound();
			}
			if (comments !== undefined && isDownload(request.target) && documents.has(request.target)) {
				return () => route(request);
			}
			const asPage = request.target === previousPagePath;
			if (previous === undefined || previousSource === undefined || (!asPage && request.target !== previousPath)) {
				return follow?.route(request) ?? route(request);
			}
			if (activeSourceRead !== undefined) {
				return previewResponse(429, "An earlier source read is in progress.");
			}
			const { disconnectSignal } = request;
			if (disconnectSignal?.aborted === true) {
				return notFound();
			}
			return readPreviousEntry(previous, previousSource.read, asPage, disconnectSignal);
		});
	};
	try {
		const shell = await listen();
		own(shell);
		shellHost = checkedLoopbackHost(shell);
		({ origin } = shell);
		const {
			url: interactiveUrl,
			notice,
			exportHtml,
		} = await interactiveFrame(dependencies, shell.origin, capability, publication, own);
		const renderPath = dependencies.renderedExport === undefined ? undefined : `/p/${capability}/export/render`;
		const exportSections = renderPath !== undefined && download.kind === "available" && download.sectionCount > 0;
		if (rendition.kind === "available") {
			const policy = renditionPolicy(shell.origin);
			const html = previewHtml(rendition.html);
			const outline = navigation === undefined ? "" : `<style>${renditionReviewOutline}</style>`;
			const navigationAttribute = navigation === undefined ? "" : ` data-navigation="${navigation}"`;
			const response =
				navigation === undefined && !exportSections
					? previewResponse(200, html, `${policy} sandbox;`)
					: previewResponse(
							200,
							`${html.replace(STATIC_POLICY, "").slice(0, -"</body></html>".length)}${outline}<script${navigationAttribute} data-version="${ref.version}">${renditionReviewBridge}</script></body></html>`,
							`${policy} script-src 'sha256-${renditionReviewBridgeHash}'; sandbox allow-scripts;`,
						);
			documents.set(renditionPath, () => response);
		}
		if (download.kind === "available") {
			if (renderPath !== undefined) {
				dependencies.renderedExport?.(renderPath, shell.origin, download.html, download.sectionCount);
			}
			documents.set(exportPath, () => htmlAttachment(downloadStem, download.html));
		}
		if (exportHtml !== undefined) {
			documents.set(`${interactivePath}/check`, () => interactiveAttachment(downloadStem, exportHtml, "check"));
			documents.set(interactivePath, () => interactiveAttachment(downloadStem, exportHtml, "download"));
		}
		const pickerData = navigation === undefined ? "" : ` data-navigation="${navigation}" data-version="${ref.version}"`;
		const pickerMarkup =
			targets === undefined
				? ""
				: `<template id="rendition-targets">${pickerInventory(targets)}</template><p id="element-picker-status" role="status" aria-label="Element picker"></p>`;
		const renditionMarkup =
			rendition.kind === "available"
				? `<section id="rendition-panel" aria-label="Limited source-derived preview" data-url="${renditionPath}"${pickerData}${exportSections ? " data-export-sections" : ""} hidden><div id="rendition-viewport"></div>${pickerMarkup}</section>`
				: `<p role="status">Limited source-derived preview unavailable (${escapeSource(rendition.error.code)}); exact source remains available.</p>`;
		const previousSourceControl =
			previous === undefined
				? ""
				: `<p><a id="previous-source-link" href="${previousPagePath}" data-source-url="${previousPath}">Open version ${previous.version} entry source</a><button type="button" id="previous-source" data-version="${previous.version}" aria-describedby="previous-source-help" hidden>Read version ${previous.version} entry source</button></p><p id="previous-source-help" hidden>${rendition.kind === "available" ? `Source only; the limited preview stays on version ${ref.version}.` : "Source only; the opening version has no limited preview."}</p>`;
		const sourceRecoveryList = previous === undefined ? "" : `<ul id="source-recoveries" hidden></ul>`;
		const sourceRetry =
			comments === undefined
				? ""
				: '<button type="button" id="retry-source" aria-describedby="selection-status" hidden>Retry source selection</button>';
		const commentControl =
			comments === undefined
				? `<details class="viewer-access"><summary>Read-only</summary>
<p>To comment, open /artefacts on a saved Pi branch that selects v${ref.version} of this artefact. Choose that version.</p>
<p>If the branch selects a different version, ask Pi to add a separate reference. Your working draft stays unchanged.</p>
<details><summary>Show the exact request for Pi</summary>
<p>Attach ${escapeSource(ref.artefactId)} v${ref.version} as a separate reference for review. Keep my working draft unchanged.</p></details>
</details>`
				: viewerCommentControls(content);
		const runControl =
			interactiveUrl === undefined
				? ""
				: ` <button type="button" id="run-artefact" data-url="${interactiveUrl}" hidden>Run</button>`;
		const dataPath = `/p/${capability}/data`;
		const pageData =
			interactiveUrl !== undefined && publication.version.appData === true && comments !== undefined
				? dependencies.pageData
				: undefined;
		const dataControl =
			pageData === undefined
				? ""
				: ` <button type="button" id="run-with-data" data-endpoint="${dataPath}" hidden>Run with data</button>`;
		const openVersion = follow === undefined ? undefined : dependencies.registerOpen;
		openVersion?.(`${followPath}/open/`, shell.origin);
		const followControl =
			follow === undefined
				? ""
				: ` <button type="button" id="follow-artefact"${openVersion ? " data-can-open" : ""} data-url="${followPath}" data-frame="${renditionPath}" data-version="${ref.version}" hidden>Follow</button>`;
		const images = sources.some(({ content: file }) => file.kind === "image") ? " img-src data:;" : "";
		const frameSources = `${shell.origin}${renditionPath}${interactiveUrl === undefined ? "" : ` ${interactiveUrl}`}`;
		const modeControls = `<div id="view-mode" role="group" aria-label="View mode" hidden><button type="button" id="show-source" aria-label="Exact source" aria-pressed="true">Source</button> <button type="button" id="show-rendition" aria-label="Limited source-derived preview" aria-pressed="false"${rendition.kind === "unavailable" ? " disabled" : ""}>Preview</button>${runControl}${dataControl}${followControl}${commentControl}</div>`;
		const commentsPath = `/p/${capability}/comments`;
		const earlierAvailable = rendition.kind === "available" && ref.version > 1;
		const commentsMarkup =
			comments === undefined ? "" : viewerCommentsMarkup(commentsPath, title, ref.version, earlierAvailable);
		const heading = escapeSource(title.trim() || "Untitled artefact");
		let previewHint = "";
		if (rendition.kind === "available" && rendition.omissions.length > 0) {
			previewHint = " · Omissions";
			if (rendition.scriptsOmitted && interactiveUrl !== undefined) {
				previewHint = " · Use Run for interaction";
			}
		}
		const header = `<header>
<h1><bdi>${heading}</bdi></h1>
<span class="version">Version ${ref.version}</span>
<details><summary>Scripts off${previewHint}</summary>
<p>${renditionHelp("The preview uses index.html. Choose Source to inspect the files.", rendition)}</p>
</details>
${exportControl(ref.version, downloadStem, exportPath, download, renderPath, exportHtml === undefined ? undefined : interactivePath)}
</header>`;
		const stylesheet = comments === undefined ? sourceViewStylesheet : reviewStylesheet;
		const exportEnabled = exportHtml !== undefined || renderPath !== undefined;
		const exportScript = exportEnabled ? `<script>${exportView}</script>` : "";
		const exportPolicy = exportEnabled ? ` 'sha256-${exportViewHash}'` : "";
		const dataScript = pageData === undefined ? "" : `<script>${pageDataView}</script>`;
		const dataPolicy = pageData === undefined ? "" : ` 'sha256-${pageDataViewHash}'`;
		const followScript = follow === undefined ? "" : `<script>${followingView}</script>`;
		const followPolicy = follow === undefined ? "" : ` 'sha256-${followingViewHash}'`;
		const script = comments === undefined ? sourceViewScript : reviewScript;
		const styleHash = comments === undefined ? sourceStyleHash : reviewStyleHash;
		const scriptHash = comments === undefined ? sourceScriptHash : reviewScriptHash;
		for (const [index, selected] of sources.entries()) {
			documents.set(selectionPath(sourcePath, index), () => previewResponse(200, sourceMarkup(selected.content)));
			documents.set(selectionPath(shellPath, index), () => {
				const fileNavigation = sources
					.map(
						(file, candidate) =>
							`<li><a href="${candidate === 0 ? "viewer#source" : selectionPath("", candidate)}"${candidate === index ? ' aria-current="page"' : ""}>${escapeSource(file.info.path)}</a>`,
					)
					.join("");
				const page = previewResponse(
					200,
					`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${heading} · Version ${ref.version}</title><style>${stylesheet}</style><body><main>
${header}
<div class="viewer-files">${notice}
<nav aria-label="Published files" data-source-path="source"><ul>${fileNavigation}</ul></nav></div>
<div id="review-layout">
${modeControls}
${commentsMarkup}
<section id="source-panel" aria-label="Exact source">
<h2 id="selected-file">${escapeSource(selected.info.path)}</h2>
<p id="source-version" data-version="${ref.version}">${selected.content.kind === "image" ? escapeSource(selected.content.label) : `Exact source — version ${ref.version}`}</p>
<div id="source" role="region" aria-label="Published source" tabindex="0">${sourceMarkup(selected.content)}</div>
</section>
${renditionMarkup}
</div>
${previousSourceControl}<p id="selection-status" role="status" aria-live="polite"></p>${sourceRetry}${sourceRecoveryList}</main><script>${script}</script>${followScript}${dataScript}${exportScript}</body></html>`,
					`default-src 'none'; script-src 'sha256-${scriptHash}'${followPolicy}${dataPolicy}${exportPolicy}; style-src 'sha256-${styleHash}'; connect-src 'self';${images} frame-src ${frameSources}; base-uri 'none'; form-action 'none'; frame-ancestors 'none';`,
				);
				return { ...page, headers: { ...page.headers, "Cross-Origin-Opener-Policy": "same-origin" } };
			});
		}
		comments?.(commentsPath, shell.origin, content, earlierAvailable, renditionPath);
		pageData?.(dataPath, shell.origin);
		ready = true;
		let closing: Promise<void> | undefined = undefined;
		const drain = async (): Promise<void> => {
			try {
				const [closed] = await Promise.allSettled([drainListeners(), activeSourceRead, follow?.close()]);
				if (closed.status === "rejected") {
					throw closed.reason;
				}
			} catch (error) {
				closing = undefined;
				throw error;
			}
		};
		return {
			ref: { ...ref },
			url: `${shell.origin}${shellPath}`,
			commentControls: comments !== undefined,
			execution: {
				status: "inert",
				reason:
					interactiveUrl === undefined
						? "Exact source and limited source-derived preview; no authored execution."
						: "Authored scripts are off until you choose Run.",
			},
			close: () => {
				ready = false;
				sourceReadCancellation.abort();
				closing ??= drain();
				return closing;
			},
		};
	} catch (error) {
		ready = false;
		try {
			await drainListeners();
		} catch (cleanupError) {
			throw new InertPreviewError("Preview startup and cleanup failed.", {
				cause: new AggregateError([error, cleanupError], "Preview startup and cleanup failed"),
			});
		}
		throw new InertPreviewError("Could not start the inert preview.", { cause: error });
	}
}
