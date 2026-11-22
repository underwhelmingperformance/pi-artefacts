/// <reference lib="esnext.error" />

import { Buffer, isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { parseVersionRef } from "../api/identifiers.ts";
import type { ExecutionState, FileInfo, ReadSnapshot, VersionInfo, VersionRef } from "../api/types.ts";
import { DEFAULT_FILE_INPUT_LIMITS, inspectByteView } from "../domain/owned-files.ts";
import { decodeVersionInfo } from "../domain/storage-model.ts";
import { StaticHtmlError, transformStaticHtml } from "../export/static-html.ts";
import { createSourceHighlighter, escapeSource } from "./source-highlighting.ts";
import type { SourceHighlighter } from "./source-highlighting.ts";
import { sourceViewScript, sourceViewStylesheet } from "./source-view.ts";

export type CheckedPublishedSnapshot = Omit<ReadSnapshot, "files"> & {
	readonly files: readonly {
		readonly info: ReadSnapshot["version"]["files"][number];
		readonly data: Readonly<Uint8Array>;
	}[];
};

/** Return one complete bounded checked publication, never draft or arbitrary filesystem reads. */
export interface CheckedPublishedReader {
	readonly readPublished: (input: {
		readonly ref: VersionRef;
		readonly limitBytes: number;
	}) => Promise<CheckedPublishedSnapshot>;
}

export interface PreviewRequest {
	readonly method: string;
	readonly target: string;
	readonly hosts: readonly string[];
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

interface InertPreviewDependencies extends CheckedPublishedReader {
	readonly listen: LoopbackListener;
	/** A fresh, cryptographically random 256-bit lower-case hexadecimal capability per preview. */
	readonly capability: () => string;
}

export interface StaticViewer {
	readonly url: string;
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

const sourceStyleHash = createHash("sha256").update(sourceViewStylesheet).digest("base64");
const sourceScriptHash = createHash("sha256").update(sourceViewScript).digest("base64");

type FileSource =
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

function checkedSource(bytes: Readonly<Buffer>, info: FileInfo, highlighter: SourceHighlighter): FileSource {
	if (!sourceMediaTypes.has(info.mediaType)) {
		return {
			kind: "unavailable",
			reason: `Unsupported file type (${info.mediaType}); source is unavailable.`,
		};
	}
	if (!isUtf8(bytes) || bytes.some((byte) => byte === 127 || (byte < 32 && ![9, 10, 12, 13].includes(byte)))) {
		return { kind: "unavailable", reason: "Binary or invalid UTF-8 file; source is unavailable." };
	}
	return { kind: "text", html: highlighter.render(bytes.toString("utf8"), info.mediaType).html };
}

type InertRendition =
	| { readonly kind: "available"; readonly html: string }
	| { readonly kind: "unavailable"; readonly reason: string };

async function readPublication(
	ref: VersionRef,
	reader: CheckedPublishedReader,
): Promise<{ readonly sources: readonly PublishedSource[]; readonly rendition: InertRendition }> {
	const snapshot = await reader.readPublished({
		ref: { ...ref },
		limitBytes: DEFAULT_FILE_INPUT_LIMITS.versionBytes,
	});
	const version = checkedVersion(snapshot, ref);
	const index = version.files.find((info) => info.path === "index.html");
	if (index?.mediaType !== "text/html") {
		throw new InertPreviewError("Published index.html metadata is required.");
	}
	if (snapshot.truncated || snapshot.files.length !== version.files.length) {
		throw new InertPreviewError("An exact, complete published version snapshot is required.");
	}
	const files = new Map(snapshot.files.map((file) => [file.info.path, file]));
	if (files.size !== version.files.length) {
		throw new InertPreviewError("Duplicate published snapshot members.");
	}
	// Validate and detach every member before the asynchronous transform; refusal must not mask corruption.
	const checkedFiles = version.files.map((info) => {
		const file = files.get(info.path);
		if (file === undefined || !isDeepStrictEqual(file.info, info)) {
			throw new InertPreviewError("An exact, complete published file snapshot is required.");
		}
		const data = detachedSourceBytes(file.data, info.bytes);
		if (createHash("sha256").update(data).digest("hex") !== info.sha256) {
			throw new InertPreviewError("Published source digest differs from its metadata.");
		}
		return { info, data };
	});
	const highlighter = createSourceHighlighter();
	const sources = checkedFiles
		.toSorted((left, right) => Number(right.info.path === "index.html") - Number(left.info.path === "index.html"))
		.map(({ info, data }) => ({ info, content: checkedSource(data, info, highlighter) }));
	try {
		const document = await transformStaticHtml({ version, files: checkedFiles, truncated: false });
		return { sources, rendition: { kind: "available", html: document.html } };
	} catch (error) {
		if (!(error instanceof StaticHtmlError)) {
			throw error;
		}
		return {
			sources,
			rendition: {
				kind: "unavailable",
				reason: `Limited source-derived preview unavailable (${error.code}); exact source remains available.`,
			},
		};
	}
}

function selectionPath(path: string, index: number): string {
	return index === 0 ? path : `${path}?file=${index}`;
}

function sourceMarkup(source: FileSource): string {
	return source.kind === "text"
		? `<pre><code>${source.html}</code></pre>`
		: `<p role="status">${escapeSource(source.reason)}</p>`;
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

async function closeListeners(
	listeners: readonly PreviewListener[],
	release: (listener: PreviewListener) => void,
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

/** One checked immutable version; exact source and a script-free rendition, never raw-file/asset routes. */
export async function startInertPreview(value: unknown, dependencies: InertPreviewDependencies): Promise<InertPreview> {
	const parsed = parseVersionRef(value);
	if (!parsed.ok) {
		throw new InertPreviewError(parsed.error.message);
	}
	const ref = parsed.value;
	const { sources, rendition } = await readPublication(ref, dependencies);
	const capability = dependencies.capability();
	if (!/^[0-9a-f]{64}$/u.test(capability)) {
		throw new InertPreviewError("Invalid preview capability.");
	}
	const shellPath = `/p/${capability}/viewer`;
	const sourcePath = `/p/${capability}/source`;
	const renditionPath = `/p/${capability}/rendition`;
	const listeners: PreviewListener[] = [];
	const drainListeners = () =>
		closeListeners(listeners, (listener) => {
			listeners.splice(listeners.indexOf(listener), 1);
		});
	let ready = false;
	let shellHost = "";
	// Retain each checked escaped file once, not the entire corpus in every selectable page.
	const documents = new Map<string, () => PreviewResponse>();
	function route(host: string, request: PreviewRequest): PreviewResponse {
		const document = documents.get(request.target);
		if (
			!ready ||
			request.method !== "GET" ||
			request.hosts.length !== 1 ||
			request.hosts[0] !== host ||
			document === undefined
		) {
			return previewResponse(404, "Not found");
		}
		return document();
	}
	try {
		const shell = await dependencies.listen((request) => route(shellHost, request));
		listeners.push(shell);
		shellHost = checkedLoopbackHost(shell);
		if (rendition.kind === "available") {
			documents.set(renditionPath, () =>
				previewResponse(
					200,
					rendition.html,
					`default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors ${shell.origin}; sandbox;`,
				),
			);
		}
		const renditionMarkup =
			rendition.kind === "available"
				? `<section id="rendition-panel" aria-label="Limited source-derived preview" data-url="${renditionPath}" hidden><h2>Limited source-derived preview</h2><p>Source-derived from index.html. Authored scripts, controls and navigation are omitted; visuals and layout may be absent.</p></section>`
				: `<p role="status">${escapeSource(rendition.reason)}</p>`;
		const modeControls = `<div id="view-mode" role="group" aria-label="View mode" hidden><button type="button" id="show-source" aria-pressed="true">Exact source</button> <button type="button" id="show-rendition" aria-pressed="false"${rendition.kind === "unavailable" ? " disabled" : ""}>Limited source-derived preview</button></div>`;
		for (const [index, selected] of sources.entries()) {
			documents.set(selectionPath(sourcePath, index), () => previewResponse(200, sourceMarkup(selected.content)));
			documents.set(selectionPath(shellPath, index), () => {
				const navigation = sources
					.map(
						(file, candidate) =>
							`<li><a data-source="${selectionPath(sourcePath, candidate)}" href="${selectionPath(shellPath, candidate)}"${candidate === index ? ' aria-current="page"' : ""}>${escapeSource(file.info.path)}</a></li>`,
					)
					.join("");
				return previewResponse(
					200,
					`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Inert artefact preview: ${escapeSource(selected.info.path)}</title><style>${sourceViewStylesheet}</style><body><main><h1>Inert artefact preview</h1><p>Version ${ref.version}. Inert: no authored execution. Exact source or a limited source-derived preview.</p><nav aria-label="Published files"><ul>${navigation}</ul></nav><section id="source-panel" aria-label="Exact source"><h2 id="selected-file">${escapeSource(selected.info.path)}</h2><div id="source" role="region" aria-label="Published source" tabindex="0">${sourceMarkup(selected.content)}</div></section>${renditionMarkup}${modeControls}<p id="selection-status" role="status" aria-live="polite"></p></main><script>${sourceViewScript}</script></body></html>`,
					`default-src 'none'; script-src 'sha256-${sourceScriptHash}'; style-src 'sha256-${sourceStyleHash}'; connect-src 'self'; frame-src ${shell.origin}${renditionPath}; base-uri 'none'; form-action 'none'; frame-ancestors 'none';`,
				);
			});
		}
		ready = true;
		let closing: Promise<void> | undefined = undefined;
		const drain = async (): Promise<void> => {
			try {
				await drainListeners();
			} catch (error) {
				closing = undefined;
				throw error;
			}
		};
		return {
			ref: { ...ref },
			url: `${shell.origin}${shellPath}`,
			execution: { status: "inert", reason: "Exact source and limited source-derived preview; no authored execution." },
			close: () => {
				ready = false;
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
