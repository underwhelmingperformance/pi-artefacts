import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";

import type { Scope } from "../api/types.ts";
import type { ReviewContent } from "../export/static-html.ts";
import type { PageDataGrant } from "../service/app-data-service.ts";
import { errorCause } from "../storage/errors.ts";
import { followedVersionOpener } from "./followed-version-opener.ts";
import type { OpenFollowing } from "./following.ts";
import { startGallery } from "./gallery.ts";
import type { GalleryOpen, GalleryRead } from "./gallery.ts";
import { previewResponse, startInertPreview } from "./inert-preview.ts";
import type {
	InertPreview,
	LoopbackListener,
	LoopbackResponse,
	PreviewReader,
	PreviewResponse,
	PreviousSource,
	StaticViewer,
} from "./inert-preview.ts";
import { listenNodeLocalApproval } from "./node-local-approval.ts";
import { PrivateReviewFormError } from "./private-review-form.ts";
import type { RenderExport } from "./render-export.ts";
import { ViewerComments } from "./viewer-comments.ts";
import type { ViewerCommentHost } from "./viewer-comments.ts";
import { viewerExport } from "./viewer-export.ts";
import { ViewerPageData } from "./viewer-page-data.ts";

export function responseDisconnectSignal(
	socket: Readonly<Pick<Socket, "destroyed" | "off" | "once">>,
	response: Readonly<Pick<ServerResponse, "destroyed" | "off" | "once" | "writableFinished">>,
): AbortSignal {
	const disconnect = new AbortController();
	if (socket.destroyed || response.destroyed) {
		disconnect.abort();
		return disconnect.signal;
	}
	const cleanup = () => {
		socket.off("close", onClose);
		response.off("close", onClose);
		response.off("finish", cleanup);
	};
	const onClose = () => {
		cleanup();
		if (!response.writableFinished) {
			disconnect.abort();
		}
	};
	// A queued response may never emit close because Node has not assigned it the request's socket.
	socket.once("close", onClose);
	response.once("close", onClose);
	response.once("finish", cleanup);
	return disconnect.signal;
}

export interface ResourceResponse extends Omit<PreviewResponse, "body"> {
	readonly body: string | Uint8Array;
}
type ResourceResult = ResourceResponse | (() => ResourceResponse);

export const listenNodeResources: LoopbackListener<ResourceResult | Promise<ResourceResult>> = async (handler) => {
	const sockets = new Set<Socket>();
	const server = createServer((request, response) => {
		const hosts: string[] = [];
		for (let index = 0; index < request.rawHeaders.length; index += 2) {
			if (request.rawHeaders[index]?.toLowerCase() === "host") {
				hosts.push(request.rawHeaders[index + 1] ?? "");
			}
		}
		const dispatch = async (): Promise<void> => {
			let result: ResourceResponse | undefined = undefined;
			const lifetime: { disconnectSignal?: AbortSignal } = {};
			try {
				const routed = await handler({
					method: request.method ?? "",
					target: request.url ?? "",
					rawHeaders: request.rawHeaders,
					hosts,
					get disconnectSignal() {
						return (lifetime.disconnectSignal ??= responseDisconnectSignal(request.socket, response));
					},
				});
				result = typeof routed === "function" ? routed() : routed;
			} catch {
				result = previewResponse(500, "Listener request failed");
			}
			if (!response.destroyed && lifetime.disconnectSignal?.aborted !== true) {
				response.writeHead(result.status, result.headers);
				response.end(result.body);
			}
		};
		void dispatch();
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => {
			sockets.delete(socket);
		});
	});
	server.on("upgrade", (_request, socket) => {
		socket.destroy();
	});
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	if (address === null || typeof address === "string") {
		await server[Symbol.asyncDispose]();
		throw new Error("Expected an IPv4 loopback listener");
	}
	return {
		origin: `http://127.0.0.1:${address.port}`,
		close: () => {
			const closed = server[Symbol.asyncDispose]();
			sockets.forEach((socket) => {
				socket.destroy();
			});
			return closed;
		},
	};
};

export const listenNodeLoopback: LoopbackListener<LoopbackResponse | Promise<LoopbackResponse>> = listenNodeResources;

interface ViewerHost extends Omit<ViewerCommentHost, "capability"> {
	readonly grantPageData?: (signal: Readonly<AbortSignal>) => Promise<PageDataGrant>;
}

interface NodePreviewReader extends PreviewReader {
	readonly renderExport?: RenderExport;
}

function viewerListener(render: RenderExport | undefined, open?: OpenFollowing) {
	const state: {
		open?: { readonly prefix: string; readonly handle: ReturnType<typeof followedVersionOpener> };
		export?: { readonly path: string; readonly handle: ReturnType<typeof viewerExport> };
		route?: { readonly path: string; readonly original: string; readonly comments: ViewerComments };
		data?: { readonly path: string; readonly viewer: ViewerPageData };
	} = {};
	const listen: typeof listenNodeLoopback = async (handler) => {
		const listener = await listenNodeLocalApproval(async (exchange) => {
			const { route, data } = state;
			if (state.open !== undefined && exchange.target.startsWith(state.open.prefix)) {
				await state.open.handle(exchange, exchange.target.slice(state.open.prefix.length));
				return;
			}
			if (state.export !== undefined && exchange.target === state.export.path) {
				await state.export.handle(exchange);
				return;
			}
			if (data !== undefined && exchange.target === data.path) {
				await data.viewer.handle(exchange);
				return;
			}
			if (route !== undefined && exchange.target === route.path) {
				await route.comments.handle(exchange);
				return;
			}
			if (route !== undefined && exchange.target.startsWith(route.original)) {
				await route.comments.handleOriginal(exchange, exchange.target.slice(route.original.length));
				return;
			}
			const hosts: string[] = [];
			for (let index = 0; index < exchange.rawHeaders.length; index += 2) {
				if (exchange.rawHeaders[index]?.toLowerCase() === "host") {
					hosts.push(exchange.rawHeaders[index + 1] ?? "");
				}
			}
			const result = await handler({ ...exchange, hosts, disconnectSignal: exchange.disconnected });
			await exchange.respond(typeof result === "function" ? result() : result);
		}, PrivateReviewFormError);
		let listening = true;
		const closeExports = async () => {
			if (listening) {
				await listener.close();
				listening = false;
			}
			await render?.close?.();
		};
		return {
			origin: listener.origin,
			close: async () => {
				const results = await Promise.allSettled([
					closeExports(),
					state.data?.viewer.close(),
					state.route?.comments.close(),
				]);
				const failures = results.flatMap((result) => (result.status === "rejected" ? [errorCause(result.reason)] : []));
				if (failures.length > 1) {
					throw new AggregateError(failures, "Failed to close the viewer", { cause: failures[0] });
				}
				if (failures[0]) {
					throw failures[0];
				}
			},
		};
	};
	const listener =
		render === undefined
			? { listen }
			: {
					listen,
					renderedExport: (path: string, origin: string, html: string, sectionCount: number) => {
						state.export = { path, handle: viewerExport(origin, html, sectionCount, render) };
					},
				};
	if (open === undefined) {
		return { listener, state };
	}
	return {
		listener: {
			...listener,
			registerOpen: (prefix: string, origin: string) => {
				state.open = { prefix, handle: followedVersionOpener(origin, open) };
			},
		},
		state,
	};
}

function viewerCommentListener(
	{ grantPageData, ...host }: ViewerHost,
	render: RenderExport | undefined,
	open?: OpenFollowing,
) {
	const { listener, state } = viewerListener(render, open);
	const review = {
		...listener,
		comments: (
			path: string,
			origin: string,
			content: ReviewContent,
			earlierAvailable: boolean,
			renditionPath: string,
		) => {
			state.route = {
				path,
				original: `${renditionPath}?original=`,
				comments: new ViewerComments(origin, { ...host, capability: nodePreviewCapability }, content, earlierAvailable),
			};
		},
	};
	if (grantPageData === undefined) {
		return review;
	}
	return {
		...review,
		pageData: (path: string, origin: string) => {
			state.data = { path, viewer: new ViewerPageData(origin, grantPageData, nodePreviewCapability) };
		},
	};
}

function previewReader(reader: PreviewReader): Omit<PreviewReader, "readFollowing"> {
	const { readPublished, readLibraries, startInteractivePreview } = reader;
	return readLibraries === undefined || startInteractivePreview === undefined
		? { readPublished }
		: { readPublished, readLibraries, startInteractivePreview };
}

export function startNodeInertPreview(
	ref: unknown,
	reader: NodePreviewReader,
	previousSource?: PreviousSource,
): Promise<InertPreview> {
	const dependencies = {
		...previewReader(reader),
		capability: nodePreviewCapability,
		...(reader.renderExport === undefined && reader.openFollowing === undefined
			? { listen: listenNodeLoopback }
			: viewerListener(reader.renderExport, reader.openFollowing).listener),
	};
	if (reader.readFollowing !== undefined && previousSource === undefined) {
		return startInertPreview(ref, { ...dependencies, readFollowing: reader.readFollowing });
	}
	return startInertPreview(ref, previousSource === undefined ? dependencies : { ...dependencies, previousSource });
}

export function startNodeReviewableInertPreview(
	ref: unknown,
	reader: NodePreviewReader,
	review: ViewerHost,
): Promise<InertPreview> {
	const dependencies = {
		...previewReader(reader),
		capability: nodePreviewCapability,
		...viewerCommentListener(review, reader.renderExport, reader.openFollowing),
	};
	return startInertPreview(
		ref,
		reader.readFollowing === undefined ? dependencies : { ...dependencies, readFollowing: reader.readFollowing },
	);
}

export function startNodeGallery(
	scope: Scope,
	read: GalleryRead,
	isRequestActive?: () => boolean,
	open?: GalleryOpen,
): Promise<StaticViewer> {
	return startGallery(scope, {
		read,
		open,
		isRequestActive,
		listen: listenNodeLoopback,
		capability: nodePreviewCapability,
	});
}

function nodePreviewCapability(): string {
	return randomBytes(32).toString("hex");
}
