import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import type { ReadonlyDeep } from "type-fest";

import type { PreviewListener } from "./inert-preview.ts";

export const transportProofHeader = "x-pi-artefacts-transport-proof";

export function checkedPreviewOrigin(origin: string): void {
	if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(origin) || new URL(origin).origin !== origin) {
		throw new TypeError("Expected an exact IPv4 loopback preview origin");
	}
}

function admittedTarget(incoming: ReadonlyDeep<IncomingMessage>, origin: string): URL | undefined {
	if (incoming.method !== "GET" || incoming.headers.upgrade !== undefined) {
		return undefined;
	}
	const hosts = incoming.rawHeaders.filter(
		(_value, index) => index % 2 === 0 && incoming.rawHeaders[index]?.toLowerCase() === "host",
	);
	if (hosts.length !== 1) {
		return undefined;
	}
	try {
		const target = new URL(incoming.url ?? "");
		if (
			target.origin !== origin ||
			target.username !== "" ||
			target.password !== "" ||
			target.hash !== "" ||
			incoming.headers.host !== target.host ||
			incoming.url?.startsWith(`${target.origin}/`) !== true ||
			// WHATWG parsing must not turn a non-exact target into an admitted capability path.
			incoming.url.slice(target.origin.length) !== `${target.pathname}${target.search}`
		) {
			return undefined;
		}
		return target;
	} catch {
		return undefined;
	}
}

function refuse(response: ReadonlyDeep<ServerResponse>): void {
	response.writeHead(403, { "Content-Type": "text/plain", "Cache-Control": "no-store", Connection: "close" });
	response.end("Destination or transport refused");
}

function rejectTunnel(_incoming: ReadonlyDeep<IncomingMessage>, socket: ReadonlyDeep<Socket>): void {
	// HTTP no longer owns tunnel/upgrade sockets; a client reset must not escape as an unhandled error.
	socket.once("error", () => {
		socket.destroy();
	});
	socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

/** Local HTTP forwarding only. This proof is transport provenance, never execution admission or OS confinement. */
export async function startNodeLockedPreviewProxy(origin: string): Promise<PreviewListener> {
	checkedPreviewOrigin(origin);
	const proof = randomBytes(32).toString("hex");
	const sockets = new Set<Socket>();
	const forwarding = new Set<ClientRequest>();
	const server = createServer((incoming, outgoing) => {
		const target = admittedTarget(incoming, origin);
		if (target === undefined) {
			refuse(outgoing);
			return;
		}
		// Reconstruct headers rather than forwarding attacker-controlled proof or hop-by-hop nominations.
		const forwarded = request(
			{
				hostname: "127.0.0.1",
				port: target.port,
				path: `${target.pathname}${target.search}`,
				method: "GET",
				headers: { Host: target.host, [transportProofHeader]: proof },
				agent: false,
			},
			(response) => {
				const headers = { ...response.headers };
				const nominated = (headers.connection ?? "")
					.toLowerCase()
					.split(",")
					.map((name) => name.trim());
				for (const name of [
					...nominated,
					"connection",
					"keep-alive",
					"proxy-authenticate",
					"proxy-authorization",
					"te",
					"trailer",
					"transfer-encoding",
					"upgrade",
					transportProofHeader,
				]) {
					delete headers[name];
				}
				outgoing.writeHead(response.statusCode ?? 502, headers);
				response.once("error", () => {
					outgoing.destroy();
				});
				response.pipe(outgoing);
			},
		);
		forwarding.add(forwarded);
		forwarded.once("close", () => {
			forwarding.delete(forwarded);
		});
		outgoing.once("close", () => {
			forwarded.destroy();
		});
		forwarded.once("error", () => {
			if (outgoing.headersSent) {
				outgoing.destroy();
			} else {
				outgoing.writeHead(502, { "Cache-Control": "no-store" });
				outgoing.end("Preview unavailable");
			}
		});
		incoming.resume();
		forwarded.end();
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => {
			sockets.delete(socket);
		});
	});

	server.on("connect", rejectTunnel);
	server.on("upgrade", rejectTunnel);
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	if (address === null || typeof address === "string") {
		await server[Symbol.asyncDispose]();
		throw new Error("Expected an IPv4 loopback proxy");
	}
	let closing: Promise<void> | undefined = undefined;
	return {
		origin: `http://127.0.0.1:${address.port}`,
		close: () => {
			closing ??= (async () => {
				const closed = server[Symbol.asyncDispose]();
				forwarding.forEach((call) => {
					call.destroy();
				});
				sockets.forEach((socket) => {
					socket.destroy();
				});
				await closed;
			})();
			return closing;
		},
	};
}
