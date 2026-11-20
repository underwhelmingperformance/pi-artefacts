/// <reference lib="esnext.error" />

import { Buffer, isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { parseVersionRef } from "../api/identifiers.ts";
import type { ExecutionState, FileInfo, ReadSnapshot, VersionInfo, VersionRef } from "../api/types.ts";
import { DEFAULT_FILE_INPUT_LIMITS, inspectByteView } from "../domain/owned-files.ts";
import { decodeVersionInfo } from "../domain/storage-model.ts";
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

export type LoopbackHandler = (request: PreviewRequest) => PreviewResponse;
export interface PreviewListener {
	readonly origin: string;
	readonly close: () => Promise<void>;
}
export type LoopbackListener = (handler: LoopbackHandler) => Promise<PreviewListener>;

interface InertPreviewDependencies extends CheckedPublishedReader {
	readonly listen: LoopbackListener;
	/** A fresh, cryptographically random 256-bit lower-case hexadecimal capability per preview. */
	readonly capability: () => string;
}

export interface InertPreview {
	readonly ref: VersionRef;
	readonly url: string;
	readonly execution: Extract<ExecutionState, { readonly status: "inert" }>;
	readonly close: () => Promise<void>;
}

export class InertPreviewError extends Error {
	constructor(message: string, options?: Readonly<ErrorOptions>) {
		super(message, options);
		this.name = "InertPreviewError";
	}
}

const deniedPolicy = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox;";

function response(status: number, body: string, policy = deniedPolicy): PreviewResponse {
	return {
		status,
		headers: {
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff",
			"Content-Type": status === 200 ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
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

function checkedSource(
	file: CheckedPublishedSnapshot["files"][number] | undefined,
	info: FileInfo,
	highlighter: SourceHighlighter,
): FileSource {
	if (file === undefined || !isDeepStrictEqual(file.info, info)) {
		throw new InertPreviewError("An exact, complete published file snapshot is required.");
	}
	const bytes = detachedSourceBytes(file.data, info.bytes);
	if (createHash("sha256").update(bytes).digest("hex") !== info.sha256) {
		throw new InertPreviewError("Published source digest differs from its metadata.");
	}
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

async function readSources(ref: VersionRef, reader: CheckedPublishedReader): Promise<readonly PublishedSource[]> {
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
	const highlighter = createSourceHighlighter();
	return [index, ...version.files.filter((info) => info.path !== "index.html")].map((info) => ({
		info,
		content: checkedSource(files.get(info.path), info, highlighter),
	}));
}

function selectionPath(path: string, index: number): string {
	return index === 0 ? path : `${path}?file=${index}`;
}

function sourceMarkup(source: FileSource): string {
	return source.kind === "text"
		? `<pre><code>${source.html}</code></pre>`
		: `<p role="status">${escapeSource(source.reason)}</p>`;
}

function checkedOrigin(listener: PreviewListener): string {
	if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(listener.origin)) {
		throw new InertPreviewError("The preview listener must bind an IPv4 loopback port.");
	}
	const url = new URL(listener.origin);
	if (url.origin !== listener.origin) {
		throw new InertPreviewError("Invalid loopback origin.");
	}
	return url.host;
}

async function closeListeners(listeners: readonly PreviewListener[]): Promise<void> {
	const results = await Promise.allSettled(listeners.toReversed().map((listener) => Promise.try(listener.close)));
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

/** One immutable version and private source viewer; no active rendering or raw-file/asset routes. */
export async function startInertPreview(value: unknown, dependencies: InertPreviewDependencies): Promise<InertPreview> {
	const parsed = parseVersionRef(value);
	if (!parsed.ok) {
		throw new InertPreviewError(parsed.error.message);
	}
	const ref = parsed.value;
	const sources = await readSources(ref, dependencies);
	const capability = dependencies.capability();
	if (!/^[0-9a-f]{64}$/u.test(capability)) {
		throw new InertPreviewError("Invalid preview capability.");
	}
	const shellPath = `/p/${capability}/viewer`;
	const sourcePath = `/p/${capability}/source`;
	const listeners: PreviewListener[] = [];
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
			return response(404, "Not found");
		}
		return document();
	}
	try {
		const shell = await dependencies.listen((request) => route(shellHost, request));
		listeners.push(shell);
		shellHost = checkedOrigin(shell);
		for (const [index, selected] of sources.entries()) {
			documents.set(selectionPath(sourcePath, index), () => response(200, sourceMarkup(selected.content)));
			documents.set(selectionPath(shellPath, index), () => {
				const navigation = sources
					.map(
						(file, candidate) =>
							`<li><a data-source="${selectionPath(sourcePath, candidate)}" href="${selectionPath(shellPath, candidate)}"${candidate === index ? ' aria-current="page"' : ""}>${escapeSource(file.info.path)}</a></li>`,
					)
					.join("");
				return response(
					200,
					`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Inert artefact preview: ${escapeSource(selected.info.path)}</title><style>${sourceViewStylesheet}</style><body><main><h1>Inert artefact preview</h1><p>Version ${ref.version}. Escaped source only. Authored content is not rendered.</p><nav aria-label="Published files"><ul>${navigation}</ul></nav><h2 id="selected-file">${escapeSource(selected.info.path)}</h2><div id="source" role="region" aria-label="Published source" tabindex="0">${sourceMarkup(selected.content)}</div><p id="selection-status" role="status" aria-live="polite"></p></main><script>${sourceViewScript}</script></body></html>`,
					`default-src 'none'; script-src 'sha256-${sourceScriptHash}'; style-src 'sha256-${sourceStyleHash}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';`,
				);
			});
		}
		ready = true;
		let closing: Promise<void> | undefined = undefined;
		return {
			ref: { ...ref },
			url: `${shell.origin}${shellPath}`,
			execution: { status: "inert", reason: "Escaped source only; authored content is not rendered." },
			close: () => {
				ready = false;
				closing ??= closeListeners(listeners);
				return closing;
			},
		};
	} catch (error) {
		ready = false;
		try {
			await closeListeners(listeners);
		} catch (cleanupError) {
			throw new InertPreviewError("Preview startup and cleanup failed.", {
				cause: new AggregateError([error, cleanupError], "Preview startup and cleanup failed"),
			});
		}
		throw new InertPreviewError("Could not start the inert preview.", { cause: error });
	}
}
