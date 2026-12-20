import { randomBytes } from "node:crypto";

import type { ReadonlyDeep } from "type-fest";

import { interactiveBootstrap } from "#interactive-bootstrap-script";
import { pageDataApi } from "#page-data-api-script";

import type { ReadSnapshot } from "../api/types.ts";
import type { OwnedFiles } from "../domain/owned-files.ts";
import { transformInteractiveHtml } from "../export/interactive-html.ts";
import { renderPublication } from "../render/publication.ts";
import type { RenderedPublication } from "../render/publication.ts";
import { RenderError } from "../render/types.ts";
import {
	checkedLoopbackHost,
	InertPreviewError,
	InteractivePreviewUnavailableError,
	previewResponse,
} from "./inert-preview.ts";
import type { InteractivePreview, LoopbackListener, PreviewRequest } from "./inert-preview.ts";
import type { ResourceResponse } from "./node-inert-preview.ts";
import { listenNodeResources } from "./node-inert-preview.ts";

const missing = previewResponse(404, "Not found");

function publicationRoutes(shellOrigin: string, base: string, publication: RenderedPublication) {
	const files = `${base}files/`;
	const resources = `${files} ${base}libraries/`;
	const policy = [
		"sandbox allow-scripts",
		"default-src 'none'",
		`frame-ancestors ${shellOrigin}`,
		"frame-src 'self'",
		"base-uri 'none'",
		"form-action 'none'",
		`script-src 'unsafe-inline' ${resources}`,
		`style-src 'unsafe-inline' ${resources}`,
		`img-src data: blob: ${files}`,
		`font-src ${resources}`,
		`connect-src ${base}document ${files}`,
	].join("; ");
	const paths = [`${base}document`, `${files}*`, `${base}libraries/*`];
	const allowlist = `(${paths.map((path) => JSON.stringify(path)).join(" ")});report-to=preview`;
	const headers = { "Connection-Allowlist": allowlist, "X-DNS-Prefetch-Control": "off" };
	const page = previewResponse(
		200,
		`<!doctype html><html lang="en" data-policy='${JSON.stringify(paths)}'><meta charset="utf-8"><title>Interactive preview</title><style>iframe{position:fixed;inset:0;border:0;width:100%;height:100%}</style><body><p role="status">Checking browser support…</p><script>${interactiveBootstrap}</script></body></html>`,
		policy,
	);
	const source = previewResponse(200, publication.html, undefined, "text/plain; charset=utf-8");
	const api = previewResponse(200, pageDataApi, undefined, "text/javascript");
	const cors = { "Access-Control-Allow-Origin": "null" };
	return (path: string): ResourceResponse => {
		switch (path) {
			case "files/index.html": {
				return { ...page, headers: { ...page.headers, ...headers } };
			}
			case "libraries/pi-data.js": {
				return { ...api, headers: { ...api.headers, ...cors } };
			}
			case "document": {
				return {
					...source,
					headers: { ...source.headers, ...cors },
				};
			}
		}
		const asset = publication.lookup(path);
		if (!asset) {
			return missing;
		}
		const response = previewResponse(200, "", undefined, asset.mediaType);
		return { ...response, headers: { ...response.headers, ...cors }, body: asset.data };
	};
}

async function prepare(
	snapshot: ReadonlyDeep<ReadSnapshot>,
	readLibraries: (id: string) => Promise<OwnedFiles | undefined>,
) {
	try {
		return await renderPublication(snapshot, async (id) => {
			const libraries = await readLibraries(id);
			if (!libraries) {
				throw new InteractivePreviewUnavailableError("libraries");
			}
			return libraries;
		});
	} catch (error) {
		if (!(error instanceof RenderError)) {
			throw error;
		}
		throw new InteractivePreviewUnavailableError(error.reason, {
			cause: error,
		});
	}
}

export async function startInteractivePreview(
	shellOrigin: string,
	snapshot: ReadonlyDeep<ReadSnapshot>,
	readLibraries: (id: string) => Promise<OwnedFiles | undefined>,
	listen: LoopbackListener<ResourceResponse> = listenNodeResources,
): Promise<InteractivePreview> {
	const publication = await prepare(snapshot, readLibraries);
	const prefix = `/${randomBytes(32).toString("hex")}/`;
	const entry = "files/index.html";
	let route: ((request: PreviewRequest) => ResourceResponse) | undefined = undefined;
	const acquire = async () => {
		try {
			return await listen((request) => route?.(request) ?? missing);
		} catch (error) {
			throw new InteractivePreviewUnavailableError("listener", { cause: error });
		}
	};
	const listener = await acquire();
	try {
		const host = checkedLoopbackHost(listener);
		const base = listener.origin + prefix;
		const documents = publicationRoutes(shellOrigin, base, publication);
		route = (request) => {
			const { method, hosts, target } = request;
			if (method !== "GET" || hosts.length !== 1 || hosts[0] !== host || !target.startsWith(prefix)) {
				return previewResponse(404, "Not found");
			}
			const path = target.slice(prefix.length);
			return documents(path);
		};
		const { diagnostics, omittedDiagnostics } = publication;
		return {
			url: base + entry,
			close: listener.close,
			diagnostics,
			omittedDiagnostics,
			exportHtml: () => transformInteractiveHtml(publication, base),
		};
	} catch (error) {
		try {
			await listener.close();
		} catch (cleanupError) {
			throw new InertPreviewError("Interactive preview startup and cleanup failed.", {
				cause: new AggregateError([error, cleanupError], "Could not start or close the preview listener."),
			});
		}
		throw error;
	}
}
