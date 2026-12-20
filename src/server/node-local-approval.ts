import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import type { LocalApprovalResponse } from "./local-approval-view.ts";
import type {
	LocalApprovalDependencies,
	LocalApprovalExchange,
	LocalApprovalFailure,
	LocalApprovalHost,
	LocalApprovalListener,
} from "./local-approval.ts";

interface NodeResponse extends Omit<LocalApprovalResponse, "body"> {
	readonly body: string | Readonly<Uint8Array>;
}

export interface NodeApprovalExchange extends LocalApprovalExchange {
	readonly respond: (response: NodeResponse, signal?: Readonly<AbortSignal>) => Promise<boolean>;
}

type ApprovalIncoming = Readonly<Pick<IncomingMessage, "method" | "url" | "iterator">> & {
	readonly rawHeaders: readonly string[];
	readonly socket: Readonly<Pick<Socket, "destroy" | "destroyed" | "off" | "once">>;
};
type ApprovalOutgoing = Readonly<
	Pick<
		ServerResponse,
		"destroy" | "destroyed" | "end" | "headersSent" | "off" | "once" | "writableFinished" | "writeHead"
	>
>;

function approvalExchange(request: ApprovalIncoming, response: ApprovalOutgoing): NodeApprovalExchange {
	const disconnected = new AbortController();
	const finished = Promise.withResolvers<boolean>();
	const complete = (sent: boolean) => {
		request.socket.off("close", onClose);
		response.off("close", onClose);
		response.off("finish", onFinish);
		if (!sent) {
			disconnected.abort();
		}
		finished.resolve(sent);
	};
	const onClose = () => {
		complete(response.writableFinished);
	};
	const onFinish = () => {
		complete(true);
	};
	const cancelDelivery = () => {
		if (!response.writableFinished && !request.socket.destroyed) {
			request.socket.destroy();
		}
	};
	// A pipelined response can lose its socket before the response has been assigned to it.
	request.socket.once("close", onClose);
	response.once("close", onClose);
	response.once("finish", onFinish);
	if (request.socket.destroyed || response.destroyed) {
		onClose();
	}
	return {
		method: request.method ?? "",
		target: request.url ?? "",
		rawHeaders: request.rawHeaders,
		disconnected: disconnected.signal,
		readBody: async (length) => {
			const body = Buffer.alloc(length);
			let offset = 0;
			try {
				for await (const chunk of request.iterator({ destroyOnReturn: false })) {
					if (!Buffer.isBuffer(chunk) || chunk.length > length - offset) {
						return "";
					}
					offset += chunk.copy(body, offset);
				}
			} catch {
				return "";
			}
			return offset === length ? body.toString("latin1") : "";
		},
		respond: async ({ status, headers, body }, signal) => {
			signal?.addEventListener("abort", cancelDelivery, { once: true });
			try {
				if (signal?.aborted === true) {
					cancelDelivery();
				}
				if (!request.socket.destroyed && !response.headersSent && !response.destroyed) {
					response.writeHead(status, { ...headers, "Content-Length": Buffer.byteLength(body, "utf8") });
					response.end(body);
				}
				return await finished.promise;
			} finally {
				signal?.removeEventListener("abort", cancelDelivery);
			}
		},
	};
}

export async function listenNodeLocalApproval(
	handler: (exchange: NodeApprovalExchange) => Promise<void>,
	Failure: LocalApprovalFailure,
): ReturnType<LocalApprovalListener> {
	const sockets = new Set<Socket>();
	const requests = new Set<Promise<void>>();
	const server = createServer({ maxHeaderSize: 8192 });
	const dispatch = (request: ApprovalIncoming, response: ApprovalOutgoing) => {
		const active = Promise.withResolvers<void>();
		requests.add(active.promise);
		void (async () => {
			try {
				await handler(approvalExchange(request, response));
			} catch {
				response.destroy();
			} finally {
				requests.delete(active.promise);
				active.resolve();
			}
		})();
	};
	// Bound headers by bytes without truncating the list used to reject duplicated fields.
	server.maxHeadersCount = 0;
	server.on("request", dispatch);
	server.on("checkContinue", dispatch);
	server.on("checkExpectation", dispatch);
	server.on("connect", (_request, socket) => {
		socket.destroy();
	});
	server.on("upgrade", (_request, socket) => {
		socket.destroy();
	});
	server.on("clientError", (_error, socket) => {
		socket.destroy();
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => {
			sockets.delete(socket);
		});
	});
	const close = async () => {
		const closed = server[Symbol.asyncDispose]();
		for (const socket of sockets) {
			socket.destroy();
		}
		await closed;
		await Promise.all(requests);
	};
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	if (address === null || typeof address === "string") {
		await close();
		throw new Failure("Expected an IPv4 loopback approval listener");
	}
	return { origin: `http://127.0.0.1:${address.port}`, close };
}

export function nodeLocalApprovalDependencies(
	host: LocalApprovalHost,
	Failure: LocalApprovalFailure,
): LocalApprovalDependencies {
	return {
		...host,
		listen: (handler) => listenNodeLocalApproval(handler, Failure),
		capability: () => randomBytes(32).toString("hex"),
	};
}
