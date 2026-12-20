import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";

import type { Scope } from "../api/types.ts";
import type { ReviewContent } from "../export/static-html.ts";
import type { PageDataGrant } from "../service/app-data-service.ts";
import { startGallery } from "./gallery.ts";
import type { GalleryRead } from "./gallery.ts";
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
import { ViewerComments } from "./viewer-comments.ts";
import type { ViewerCommentHost } from "./viewer-comments.ts";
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

function viewerCommentListener({ grantPageData, ...host }: ViewerHost) {
	const state: {
		route?: { readonly path: string; readonly original: string; readonly comments: ViewerComments };
		data?: { readonly path: string; readonly viewer: ViewerPageData };
	} = {};
	const listen: typeof listenNodeLoopback = async (handler) => {
		const listener = await listenNodeLocalApproval(async (exchange) => {
			const { route, data } = state;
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
		return {
			origin: listener.origin,
			close: async () => {
				const [server, data] = await Promise.allSettled([
					listener.close(),
					state.data?.viewer.close(),
					state.route?.comments.close(),
				]);
				if (server.status === "rejected") {
					throw new PrivateReviewFormError("Could not close the preview listener", server.reason);
				}
				if (data.status === "rejected") {
					throw new PrivateReviewFormError("Could not close page data access", data.reason);
				}
			},
		};
	};
	const review = {
		listen,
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
	reader: PreviewReader,
	previousSource?: PreviousSource,
): Promise<InertPreview> {
	const dependencies = {
		...previewReader(reader),
		capability: nodePreviewCapability,
		listen: listenNodeLoopback,
	};
	if (reader.readFollowing !== undefined && previousSource === undefined) {
		return startInertPreview(ref, { ...dependencies, readFollowing: reader.readFollowing });
	}
	return startInertPreview(ref, previousSource === undefined ? dependencies : { ...dependencies, previousSource });
}

export function startNodeReviewableInertPreview(
	ref: unknown,
	reader: PreviewReader,
	review: ViewerHost,
): Promise<InertPreview> {
	const dependencies = {
		...previewReader(reader),
		capability: nodePreviewCapability,
		...viewerCommentListener(review),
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
): Promise<StaticViewer> {
	return startGallery(scope, { read, isRequestActive, listen: listenNodeLoopback, capability: nodePreviewCapability });
}

function nodePreviewCapability(): string {
	return randomBytes(32).toString("hex");
}
