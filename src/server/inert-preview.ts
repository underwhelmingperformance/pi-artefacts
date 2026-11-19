/// <reference lib="esnext.error" />

import { Buffer, isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";

import { parseVersionRef } from "../api/identifiers.ts";
import type { ExecutionState, ReadSnapshot, VersionRef } from "../api/types.ts";

export type CheckedPublishedSnapshot = Omit<ReadSnapshot, "files"> & {
	readonly files: readonly {
		readonly info: ReadSnapshot["version"]["files"][number];
		readonly data: Readonly<Uint8Array>;
	}[];
};

/** The adapter must use checked published-snapshot authority, never draft or arbitrary filesystem reads. */
export interface CheckedPublishedReader {
	readonly readPublished: (input: {
		readonly ref: VersionRef;
		readonly paths: readonly ["index.html"];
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

function escapeSource(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;")
		.replaceAll("\r", "&#13;");
}

function checkedSource(snapshot: CheckedPublishedSnapshot, ref: VersionRef): string {
	const [file] = snapshot.files;
	const manifest = snapshot.version.files.find((entry) => entry.path === "index.html");
	if (
		snapshot.truncated ||
		snapshot.version.ref.artefactId !== ref.artefactId ||
		snapshot.version.ref.version !== ref.version ||
		snapshot.files.length !== 1 ||
		file?.info.path !== "index.html" ||
		file.info.mediaType !== "text/html" ||
		manifest === undefined ||
		file.info.mediaType !== manifest.mediaType ||
		file.info.bytes !== manifest.bytes ||
		file.info.sha256 !== manifest.sha256 ||
		!(file.data instanceof Uint8Array) ||
		file.data.buffer instanceof SharedArrayBuffer
	) {
		throw new InertPreviewError("An exact, complete published index.html snapshot is required.");
	}
	const bytes = Buffer.from(file.data);
	if (
		bytes.byteLength !== manifest.bytes ||
		createHash("sha256").update(bytes).digest("hex") !== manifest.sha256 ||
		!isUtf8(bytes) ||
		bytes.includes(0)
	) {
		throw new InertPreviewError("Published source is not complete, valid UTF-8 text without NUL characters.");
	}
	return escapeSource(bytes.toString("utf8"));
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

/** One immutable version, one capability, two private origins; no active rendering or source/asset routes. */
export async function startInertPreview(value: unknown, dependencies: InertPreviewDependencies): Promise<InertPreview> {
	const parsed = parseVersionRef(value);
	if (!parsed.ok) {
		throw new InertPreviewError(parsed.error.message);
	}
	const ref = parsed.value;
	const source = checkedSource(await dependencies.readPublished({ ref: { ...ref }, paths: ["index.html"] }), ref);
	const capability = dependencies.capability();
	if (!/^[0-9a-f]{64}$/u.test(capability)) {
		throw new InertPreviewError("Invalid preview capability.");
	}
	const shellPath = `/p/${capability}/viewer`;
	const contentPath = `/p/${capability}/index.html`;
	const listeners: PreviewListener[] = [];
	let ready = false;
	let shellHost = "";
	let contentHost = "";
	let shellResponse = response(404, "Not found");
	let contentResponse = response(404, "Not found");
	function route(host: string, path: string, document: PreviewResponse, request: PreviewRequest): PreviewResponse {
		if (
			!ready ||
			request.method !== "GET" ||
			request.hosts.length !== 1 ||
			request.hosts[0] !== host ||
			request.target !== path
		) {
			return response(404, "Not found");
		}
		return { ...document, headers: { ...document.headers } };
	}
	try {
		const shell = await dependencies.listen((request) => route(shellHost, shellPath, shellResponse, request));
		listeners.push(shell);
		shellHost = checkedOrigin(shell);
		const content = await dependencies.listen((request) => route(contentHost, contentPath, contentResponse, request));
		listeners.push(content);
		contentHost = checkedOrigin(content);
		if (shell.origin === content.origin) {
			throw new InertPreviewError("Trusted and content origins must differ.");
		}
		contentResponse = response(
			200,
			`<!doctype html><html lang="en"><meta charset="utf-8"><title>Inert published source</title><body><pre><code>${source}</code></pre></body></html>`,
			`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${shell.origin}; sandbox;`,
		);
		shellResponse = response(
			200,
			`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Inert artefact preview</title><body><h1>Inert artefact preview</h1><p>Version ${ref.version}. Escaped source only. Authored content is not rendered.</p><iframe title="Published source" sandbox="" referrerpolicy="no-referrer" src="${content.origin}${contentPath}"></iframe></body></html>`,
			`default-src 'none'; frame-src ${content.origin}; base-uri 'none'; form-action 'none'; frame-ancestors 'none';`,
		);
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
