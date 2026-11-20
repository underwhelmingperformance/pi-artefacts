import { Buffer } from "node:buffer";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { startInertPreview } from "../../src/server/inert-preview.ts";
import type { PreviewListener } from "../../src/server/inert-preview.ts";
import { listenNodeLoopback } from "../../src/server/node-inert-preview.ts";
import { startNodeLockedPreviewProxy, transportProofHeader } from "../../src/server/node-locked-preview-proxy.ts";
import { publishedPreviewFixture } from "./published-preview-fixture.ts";

interface Observation {
	readonly status: number | undefined;
	readonly proof: string | string[] | undefined;
	readonly body: string;
}

function throughProxy(
	proxy: string,
	target: string,
	method = "GET",
	extraHeaders: readonly string[] = [],
): Promise<Observation> {
	const { promise, resolve, reject } = Promise.withResolvers<Observation>();
	const call = request(
		proxy,
		{
			method,
			path: target,
			headers: ["Host", new URL(target).host, transportProofHeader, "forged", ...extraHeaders],
			agent: false,
		},
		(response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Readonly<Buffer>) => {
				chunks.push(Buffer.from(chunk));
			});
			response.once("error", reject);
			response.once("end", () => {
				resolve({
					status: response.statusCode,
					proof: response.headers[transportProofHeader],
					body: Buffer.concat(chunks).toString("utf8"),
				});
			});
		},
	);
	call.once("connect", (response, socket) => {
		socket.destroy();
		resolve({ status: response.statusCode, proof: response.headers[transportProofHeader], body: "" });
	});
	call.once("upgrade", (response, socket) => {
		socket.destroy();
		reject(new Error(`Unexpected upgrade: ${String(response.statusCode)}`));
	});
	call.once("error", reject);
	call.end();
	return promise;
}

const cleanup: (() => Promise<void>)[] = [];

async function fixture(
	capture: (entry: { readonly target: string; readonly proof: unknown }) => void,
): Promise<PreviewListener> {
	const server = createServer((incoming, outgoing) => {
		capture({ target: incoming.url ?? "", proof: incoming.headers[transportProofHeader] });
		outgoing.writeHead(200, { [transportProofHeader]: "must not escape" });
		outgoing.end("fixture");
	});
	cleanup.push(() => server[Symbol.asyncDispose]());
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("Expected loopback fixture");
	}
	return { origin: `http://127.0.0.1:${address.port}`, close: () => server[Symbol.asyncDispose]() };
}

async function proxyFor(origin: string): Promise<PreviewListener> {
	const proxy = await startNodeLockedPreviewProxy(origin);
	cleanup.push(proxy.close);
	return proxy;
}

describe("node locked preview proxy", () => {
	afterEach(async () => {
		const results = await Promise.allSettled(
			cleanup
				.splice(0)
				.toReversed()
				.map((close) => close()),
		);
		for (const result of results) {
			if (result.status === "rejected") {
				throw result.reason;
			}
		}
	});

	it("replaces incoming proof with one private proof per proxy and never returns it", async () => {
		const seen: { readonly target: string; readonly proof: unknown }[] = [];
		const first = await fixture((entry) => {
			seen.push(entry);
		});
		const proxy = await proxyFor(first.origin);
		const another = await proxyFor(first.origin);
		const outcomes = await Promise.all([
			throughProxy(proxy.origin, `${first.origin}/first`, "GET", ["Connection", transportProofHeader]),
			throughProxy(proxy.origin, `${first.origin}/second`),
			throughProxy(another.origin, `${first.origin}/another`),
		]);
		expect(outcomes).toStrictEqual(
			Array.from({ length: 3 }, () => ({ status: 200, proof: undefined, body: "fixture" })),
		);
		const proof: unknown = seen.find((entry) => entry.target === "/first")?.proof;
		const anotherProof: unknown = seen.find((entry) => entry.target === "/another")?.proof;
		expect([proof, anotherProof]).toMatchObject([
			expect.stringMatching(/^[0-9a-f]{64}$/u),
			expect.stringMatching(/^[0-9a-f]{64}$/u),
		]);
		expect(seen.toSorted((left, right) => left.target.localeCompare(right.target))).toStrictEqual([
			{ target: "/another", proof: anotherProof },
			{ target: "/first", proof },
			{ target: "/second", proof },
		]);
		expect(anotherProof).not.toBe(proof);
	});

	it("refuses unconfigured destinations, methods, CONNECT, upgrades and ambiguous Host", async () => {
		const seen: { readonly target: string; readonly proof: unknown }[] = [];
		const first = await fixture((entry) => {
			seen.push(entry);
		});
		const refused = await fixture((entry) => {
			seen.push(entry);
		});
		const proxy = await proxyFor(first.origin);
		const target = `${first.origin}/refused`;
		const outcomes = await Promise.all([
			throughProxy(proxy.origin, `${refused.origin}/refused`),
			throughProxy(proxy.origin, target, "POST"),
			throughProxy(proxy.origin, target, "CONNECT"),
			throughProxy(proxy.origin, target, "GET", ["Connection", "Upgrade", "Upgrade", "websocket"]),
			throughProxy(proxy.origin, target, "GET", ["Host", new URL(first.origin).host]),
			throughProxy(proxy.origin, `http://localhost:${new URL(first.origin).port}/refused`),
		]);
		expect(outcomes.map((outcome) => outcome.status)).toStrictEqual([403, 403, 403, 403, 403, 403]);
		expect(seen).toStrictEqual([]);
	});

	it.each([
		["/segment/../viewer", 403, "Destination or transport refused"],
		["/%2e/viewer", 403, "Destination or transport refused"],
		["/viewer?", 403, "Destination or transport refused"],
		["/viewer#", 403, "Destination or transport refused"],
		["/view%65r", 404, "Not found"],
		["/viewer?query=1", 404, "Not found"],
		["//viewer", 404, "Not found"],
	] as const)("retains exact inert request-target rejection for %s", async (suffix, status, body) => {
		const snapshot = publishedPreviewFixture("Exact target fixture");
		let sourceOrigin = "";
		const preview = await startInertPreview(snapshot.version.ref, {
			readPublished: () => Promise.resolve(snapshot),
			capability: () => "a".repeat(64),
			listen: async (handler) => {
				const listener = await listenNodeLoopback(handler);
				sourceOrigin = listener.origin;
				return listener;
			},
		});
		cleanup.push(preview.close);
		const proxy = await proxyFor(sourceOrigin);
		const outcome = await throughProxy(proxy.origin, `${sourceOrigin}/p/${"a".repeat(64)}${suffix}`);
		expect(outcome).toStrictEqual({
			status,
			proof: undefined,
			body,
		});
		const exact = await throughProxy(proxy.origin, preview.url);
		expect(exact.status).toBe(200);
	});

	it("preserves exact admitted path and query bytes", async () => {
		const seen: { readonly target: string; readonly proof: unknown }[] = [];
		const first = await fixture((entry) => {
			seen.push(entry);
		});
		const proxy = await proxyFor(first.origin);
		const path = "/exact%2fpath?query=%2f&other=%41";
		await expect(throughProxy(proxy.origin, `${first.origin}${path}`)).resolves.toStrictEqual({
			status: 200,
			proof: undefined,
			body: "fixture",
		});
		const proof: unknown = seen[0]?.proof;
		expect(proof).toMatch(/^[0-9a-f]{64}$/u);
		expect(seen).toStrictEqual([{ target: path, proof }]);
	});

	it("closes incomplete client connections without waiting for activity", async () => {
		const first = await fixture(() => {});
		const proxy = await proxyFor(first.origin);
		const socket = connect({ host: "127.0.0.1", port: Number(new URL(proxy.origin).port) });
		cleanup.push(() => {
			socket.destroy();
			return Promise.resolve();
		});
		await once(socket, "connect");
		const closed = Promise.withResolvers<void>();
		const errors: unknown[] = [];
		socket.on("error", (error) => {
			errors.push(error);
		});
		socket.once("close", () => {
			closed.resolve();
		});
		socket.write("GET http://127.0.0.1");
		await Promise.all([proxy.close(), proxy.close()]);
		await closed.promise;
		expect(socket.destroyed).toBe(true);
		for (const error of errors) {
			expect(error).toMatchObject({ code: "ECONNRESET" });
		}
		await expect(throughProxy(proxy.origin, `${first.origin}/known`)).rejects.toMatchObject({ code: "ECONNREFUSED" });
	});
});
