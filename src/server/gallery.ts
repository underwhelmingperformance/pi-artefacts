import { createHash } from "node:crypto";

import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { Scope, VersionRef } from "../api/types.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { firstGalleryPage } from "../service/gallery-reads.ts";
import type { GalleryPage, GalleryQuery } from "../service/gallery-reads.ts";
import type { StaticViewerOpen } from "../service/static-previews.ts";
import { CatalogueCursorError } from "../storage/artefact-catalogue.ts";
import { HeadTextLimitError } from "../storage/catalogue-head-text.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import { VersionCursorError } from "../storage/version-pages.ts";
import { galleryStylesheet, renderGallery } from "./gallery-view.ts";
import type { GalleryView } from "./gallery-view.ts";
import { checkedLoopbackHost, InertPreviewError, previewResponse } from "./inert-preview.ts";
import type {
	LoopbackListener,
	LoopbackResponse,
	PreviewRequest,
	PreviewResponse,
	StaticViewer,
} from "./inert-preview.ts";
import { headersMatch } from "./local-approval.ts";

export type GalleryOpen = (ref: VersionRef, signal: Readonly<AbortSignal>) => StaticViewerOpen;
export type SetGalleryResponseGuard = (isBranchActive: () => boolean) => void;
export type GalleryRead = (input: GalleryQuery, setResponseGuard: SetGalleryResponseGuard) => Promise<GalleryPage>;

interface GalleryDependencies {
	readonly listen: LoopbackListener<Promise<LoopbackResponse>>;
	readonly capability: () => string;
	readonly read: GalleryRead;
	readonly open?: GalleryOpen | undefined;
	readonly isRequestActive?: (() => boolean) | undefined;
}

const styleHash = createHash("sha256").update(galleryStylesheet).digest("base64");
const galleryPolicy = `default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none';`;

function galleryQuery(raw: string, defaultScope: Scope): GalleryQuery | undefined {
	if (raw.length > 12_288 || raw.startsWith("?") || raw.includes("#")) {
		return undefined;
	}
	try {
		// URLSearchParams alone silently repairs invalid percent escapes and UTF-8.
		decodeURIComponent(raw);
	} catch {
		return undefined;
	}
	const params = new Map<string, string>();
	for (const [name, value] of new URLSearchParams(raw)) {
		if (
			!["scope", "query", "search", "cursor", "artefactId", "versionCursor"].includes(name) ||
			params.has(name) ||
			value.length > 1024
		) {
			return undefined;
		}
		params.set(name, value);
	}
	const scope = params.get("scope") ?? defaultScope;
	const query = params.get("query") ?? "";
	const search = params.get("search");
	const cursor = params.get("cursor");
	const versionCursor = params.get("versionCursor");
	const id = params.get("artefactId");
	const artefact = id === undefined ? undefined : parseIdentifier("artefact", id);
	if (
		(scope !== "session" && scope !== "workspace" && scope !== "global") ||
		(search !== undefined && search !== "metadata") ||
		artefact?.ok === false ||
		(artefact === undefined && versionCursor !== undefined)
	) {
		return undefined;
	}
	return {
		scope,
		query,
		...(search === undefined ? {} : { search }),
		...(cursor === undefined ? {} : { cursor }),
		...(artefact === undefined ? {} : { artefactId: artefact.value }),
		...(versionCursor === undefined ? {} : { versionCursor }),
	};
}

interface GalleryTarget {
	readonly query: string;
	readonly ref?: VersionRef;
}

function galleryTarget(path: string, request: PreviewRequest): GalleryTarget | undefined {
	const { method, target, rawHeaders = [], hosts } = request;
	if (method === "GET" && (target === path || target.startsWith(`${path}?`))) {
		return { query: target.slice(path.length + 1) };
	}
	if (
		method !== "POST" ||
		!target.startsWith(`${path}/open/`) ||
		(!headersMatch(rawHeaders, { origin: `http://${hosts[0]}` }) && !headersMatch(rawHeaders, { origin: "null" })) ||
		!headersMatch(rawHeaders, {
			"sec-fetch-site": "same-origin",
			"content-length": "0",
			"transfer-encoding": undefined,
			"content-encoding": undefined,
			expect: undefined,
		})
	) {
		return undefined;
	}
	const parts = /^(?<id>[^/]+)\/(?<number>[1-9][0-9]*)\?(?<search>.*)$/u.exec(
		target.slice(path.length + "/open/".length),
	)?.groups;
	if (!parts) {
		return undefined;
	}
	const ref = parseVersionRef({ artefactId: parts["id"], version: Number(parts["number"]) });
	return ref.ok ? { query: parts["search"] ?? "", ref: ref.value } : undefined;
}

function includesVersion(page: GalleryPage, ref: VersionRef): boolean {
	const matches = (candidate: VersionRef | undefined) =>
		candidate?.artefactId === ref.artefactId && candidate.version === ref.version;
	if (page.kind === "listing") {
		return page.catalogue.items.some(({ head }) => matches(head));
	}
	return page.kind === "detail" && page.versions.items.some((version) => matches(version.ref));
}

function viewerPage(url: string): PreviewResponse {
	if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/p\/[0-9a-f]{64}\/viewer$/u.test(url) || URL.parse(url)?.href !== url) {
		throw new InertPreviewError("Expected a local viewer URL.");
	}
	// A form redirect to the viewer’s separate origin would violate form-action 'self'.
	return previewResponse(
		200,
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${url}"><title>Opening artefact</title><a href="${url}">Open artefact</a></html>`,
		"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';",
	);
}

async function prepareViewer(
	viewer: StaticViewerOpen,
	current: () => boolean,
	recheck: () => Promise<boolean>,
): Promise<LoopbackResponse | undefined> {
	let prepared = false;
	try {
		const { url } = await viewer.receipt;
		const response = viewerPage(url);
		if (!current() || !(await recheck())) {
			return undefined;
		}
		prepared = true;
		return () => {
			let accepted = false;
			try {
				if (current()) {
					viewer.accept();
					accepted = true;
					return response;
				}
			} catch (error) {
				if (!(error instanceof AuthoringAdmissionError || error instanceof AuthoringCallCancelledError)) {
					throw errorCause(error);
				}
			} finally {
				if (!accepted) {
					void Promise.allSettled([viewer.revoke()]);
				}
			}
			return previewResponse(404, "Not found");
		};
	} finally {
		if (!prepared) {
			await Promise.allSettled([viewer.revoke()]);
		}
	}
}

export async function startGallery(scope: Scope, dependencies: GalleryDependencies): Promise<StaticViewer> {
	const capability = dependencies.capability();
	if (!/^[0-9a-f]{64}$/u.test(capability)) {
		throw new InertPreviewError("Invalid gallery capability.");
	}
	const path = `/p/${capability}/gallery`;
	const lifetime = new AbortController();
	let host: string | undefined = undefined;
	let active: Promise<void> | undefined = undefined;
	const isRequestActive = (): boolean => host !== undefined && dependencies.isRequestActive?.() !== false;
	const admitted =
		(response: PreviewResponse, isBranchActive?: () => boolean): LoopbackResponse =>
		() =>
			isRequestActive() && isBranchActive?.() !== false ? response : previewResponse(404, "Not found");
	async function route(request: PreviewRequest): Promise<LoopbackResponse> {
		const { hosts, disconnectSignal } = request;
		if (host === undefined || hosts.length !== 1 || hosts[0] !== host || !isRequestActive()) {
			return previewResponse(404, "Not found");
		}
		const target = galleryTarget(path, request);
		if (target === undefined || (target.ref !== undefined && dependencies.open === undefined)) {
			return previewResponse(404, "Not found");
		}
		const input = galleryQuery(target.query, scope);
		if (input === undefined) {
			return admitted(previewResponse(400, "Invalid gallery request"));
		}
		if (active !== undefined) {
			return admitted(previewResponse(429, "The gallery is loading. Try again shortly."));
		}
		const page = (status: number, content: GalleryView): PreviewResponse =>
			previewResponse(
				status,
				renderGallery(path, input, content, dependencies.open !== undefined),
				galleryPolicy,
				"text/html; charset=utf-8",
			);
		const errorPage = (status: number, message: string, restartQuery = input.query): PreviewResponse =>
			page(status, {
				message,
				restart: { ...firstGalleryPage(input), query: restartQuery },
				action: "Start search again",
			});
		const guards: (() => boolean)[] = [];
		const read = () =>
			dependencies.read(input, (guard) => {
				guards.push(guard);
			});
		const signal =
			disconnectSignal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, disconnectSignal]);
		const current = () => !signal.aborted && isRequestActive() && guards.every((guard) => guard());
		const unavailable = previewResponse(404, "Not found");
		const stale = () => errorPage(409, "The results changed. Search again to see the latest versions.");
		const readResponse = async (): Promise<LoopbackResponse> => {
			try {
				const result = await read();
				if (!current()) {
					return unavailable;
				}
				const { ref } = target;
				if (ref === undefined || dependencies.open === undefined) {
					return page(result.kind === "missing" ? 404 : 200, result);
				}
				if (!includesVersion(result, ref)) {
					return stale();
				}
				const response = await prepareViewer(dependencies.open(ref, signal), current, async () =>
					includesVersion(await read(), ref),
				);
				return response ?? stale();
			} catch (error) {
				if (!isRequestActive()) {
					return previewResponse(404, "Not found");
				}
				if (
					error instanceof AuthoringAdmissionError ||
					error instanceof AuthoringCallCancelledError ||
					error instanceof LockCancelledError
				) {
					return previewResponse(409, "Pi is changing sessions. Reopen the gallery when Pi is ready.");
				}
				if (error instanceof CatalogueCursorError || error instanceof VersionCursorError) {
					return stale();
				}
				if (error instanceof HeadTextLimitError) {
					return page(422, {
						message: "Page text search exceeded its limit.",
						restart: { scope: input.scope, query: input.query, search: "metadata" },
						action: "Search titles and descriptions",
					});
				}
				if (error instanceof InputValidationError) {
					return errorPage(400, "Invalid search. Use at most 1024 UTF-8 bytes.", "");
				}
				return errorPage(
					503,
					target.ref === undefined
						? "Pi could not read the artefacts. Try again later."
						: "Pi could not open this version. Try again later.",
				);
			}
		};
		// The reader can synchronously close the viewer, so publish completion before calling it.
		const completion = Promise.withResolvers<void>();
		active = completion.promise;
		try {
			const response = await readResponse();
			return typeof response === "function" ? response : admitted(response, current);
		} finally {
			active = undefined;
			completion.resolve();
		}
	}
	const listener = await dependencies.listen(route);
	try {
		host = checkedLoopbackHost(listener);
	} catch (error) {
		try {
			await listener.close();
		} catch (cleanupError) {
			throw new AggregateError(
				[errorCause(error), errorCause(cleanupError)],
				"Gallery startup and listener cleanup failed",
				{ cause: cleanupError },
			);
		}
		throw error;
	}
	let closing: Promise<void> | undefined = undefined;
	const drain = async (): Promise<void> => {
		const [closed] = await Promise.allSettled([Promise.try(listener.close), active]);
		if (closed.status === "rejected") {
			closing = undefined;
			throw errorCause(closed.reason);
		}
	};
	return {
		url: `${listener.origin}${path}`,
		execution: { status: "inert", reason: "Read-only trusted gallery; no authored execution." },
		close: () => {
			host = undefined;
			lifetime.abort();
			closing ??= drain();
			return closing;
		},
	};
}
