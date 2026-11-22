import { createHash } from "node:crypto";

import { parseIdentifier } from "../api/identifiers.ts";
import type { Scope } from "../api/types.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import type { GalleryPage, GalleryQuery } from "../service/gallery-reads.ts";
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

export type SetGalleryResponseGuard = (isBranchActive: () => boolean) => void;
export type GalleryRead = (input: GalleryQuery, setResponseGuard: SetGalleryResponseGuard) => Promise<GalleryPage>;

interface GalleryDependencies {
	readonly listen: LoopbackListener<Promise<LoopbackResponse>>;
	readonly capability: () => string;
	readonly read: GalleryRead;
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
			!["scope", "query", "cursor", "artefactId", "versionCursor"].includes(name) ||
			params.has(name) ||
			value.length > 1024
		) {
			return undefined;
		}
		params.set(name, value);
	}
	const scope = params.get("scope") ?? defaultScope;
	const query = params.get("query") ?? "";
	const cursor = params.get("cursor");
	const versionCursor = params.get("versionCursor");
	const id = params.get("artefactId");
	const artefact = id === undefined ? undefined : parseIdentifier("artefact", id);
	if (
		(scope !== "session" && scope !== "workspace" && scope !== "global") ||
		artefact?.ok === false ||
		(artefact === undefined && versionCursor !== undefined)
	) {
		return undefined;
	}
	return {
		scope,
		query,
		...(cursor === undefined ? {} : { cursor }),
		...(artefact === undefined ? {} : { artefactId: artefact.value }),
		...(versionCursor === undefined ? {} : { versionCursor }),
	};
}

/** One trusted, read-only capability; reads are re-admitted by the caller on every navigation. */
export async function startGallery(scope: Scope, dependencies: GalleryDependencies): Promise<StaticViewer> {
	const capability = dependencies.capability();
	if (!/^[0-9a-f]{64}$/u.test(capability)) {
		throw new InertPreviewError("Invalid gallery capability.");
	}
	const path = `/p/${capability}/gallery`;
	let host: string | undefined = undefined;
	let active: Promise<void> | undefined = undefined;
	const isRequestActive = (): boolean => host !== undefined && dependencies.isRequestActive?.() !== false;
	const admitted =
		(response: PreviewResponse, isBranchActive?: () => boolean): LoopbackResponse =>
		() =>
			isRequestActive() && isBranchActive?.() !== false ? response : previewResponse(404, "Not found");
	async function route(request: PreviewRequest): Promise<LoopbackResponse> {
		const { method, hosts, target } = request;
		if (
			host === undefined ||
			method !== "GET" ||
			hosts.length !== 1 ||
			hosts[0] !== host ||
			(target !== path && !target.startsWith(`${path}?`)) ||
			!isRequestActive()
		) {
			return previewResponse(404, "Not found");
		}
		const input = galleryQuery(target.slice(path.length + 1), scope);
		if (input === undefined) {
			return admitted(previewResponse(400, "Invalid gallery request"));
		}
		if (active !== undefined) {
			return admitted(previewResponse(429, "A gallery read is in progress. Try again shortly."));
		}
		const page = (status: number, content: GalleryView): PreviewResponse =>
			previewResponse(status, renderGallery(path, input, content), galleryPolicy, "text/html; charset=utf-8");
		const errorPage = (status: number, message: string, restartQuery = input.query): PreviewResponse =>
			page(status, { message, restartQuery });
		const admission: { isBranchActive?: () => boolean } = {};
		const readResponse = async (): Promise<PreviewResponse> => {
			try {
				const result = await dependencies.read(input, (isBranchActive) => {
					admission.isBranchActive = isBranchActive;
				});
				return isRequestActive()
					? page(result.kind === "missing" ? 404 : 200, result)
					: previewResponse(404, "Not found");
			} catch (error) {
				if (!isRequestActive()) {
					return previewResponse(404, "Not found");
				}
				if (error instanceof AuthoringAdmissionError || error instanceof LockCancelledError) {
					return previewResponse(
						409,
						"The gallery is not available during a session transition. Reopen it if the session has changed.",
					);
				}
				if (error instanceof CatalogueCursorError || error instanceof VersionCursorError) {
					return errorPage(409, "The catalogue or version page has changed. Start again to see current results.");
				}
				if (error instanceof HeadTextLimitError) {
					return errorPage(
						422,
						"Search exceeded the checked text work limit. Choose a narrower provenance scope or clear the search.",
					);
				}
				if (error instanceof InputValidationError) {
					return errorPage(400, "Invalid search. Use at most 1024 UTF-8 bytes.", "");
				}
				return errorPage(503, "The checked catalogue is unavailable.");
			}
		};
		// The reader can synchronously close the viewer, so publish completion before calling it.
		const completion = Promise.withResolvers<void>();
		active = completion.promise;
		try {
			return admitted(await readResponse(), admission.isBranchActive);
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
			closing ??= drain();
			return closing;
		},
	};
}
