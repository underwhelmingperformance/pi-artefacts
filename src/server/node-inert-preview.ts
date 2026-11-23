import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";

import type { Scope } from "../api/types.ts";
import { startGallery } from "./gallery.ts";
import type { GalleryRead } from "./gallery.ts";
import { previewResponse, startInertPreview } from "./inert-preview.ts";
import type {
	CheckedPublishedReader,
	InertPreview,
	LoopbackListener,
	LoopbackResponse,
	PreviewResponse,
	PreviousSource,
	StaticViewer,
} from "./inert-preview.ts";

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

export const listenNodeLoopback: LoopbackListener<LoopbackResponse | Promise<LoopbackResponse>> = async (handler) => {
	const sockets = new Set<Socket>();
	const server = createServer((request, response) => {
		const hosts: string[] = [];
		for (let index = 0; index < request.rawHeaders.length; index += 2) {
			if (request.rawHeaders[index]?.toLowerCase() === "host") {
				hosts.push(request.rawHeaders[index + 1] ?? "");
			}
		}
		const dispatch = async (): Promise<void> => {
			let result: PreviewResponse | undefined = undefined;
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

/** Composition boundary: the caller supplies its admitted, checked published reader. */
export function startNodeInertPreview(
	ref: unknown,
	reader: CheckedPublishedReader,
	previousSource?: PreviousSource,
): Promise<InertPreview> {
	const dependencies = {
		readPublished: reader.readPublished,
		listen: listenNodeLoopback,
		capability: nodePreviewCapability,
	};
	return startInertPreview(ref, previousSource === undefined ? dependencies : { ...dependencies, previousSource });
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
