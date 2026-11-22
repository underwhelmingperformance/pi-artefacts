import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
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
	StaticViewer,
} from "./inert-preview.ts";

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
			try {
				const routed = await handler({ method: request.method ?? "", target: request.url ?? "", hosts });
				result = typeof routed === "function" ? routed() : routed;
			} catch {
				result = previewResponse(500, "Listener request failed");
			}
			if (!response.destroyed) {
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
export function startNodeInertPreview(ref: unknown, reader: CheckedPublishedReader): Promise<InertPreview> {
	return startInertPreview(ref, {
		readPublished: reader.readPublished,
		listen: listenNodeLoopback,
		capability: nodePreviewCapability,
	});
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
