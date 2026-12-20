import { newOperationId } from "../api/identifiers.ts";
import type { PageDataAction } from "../protocol/page-data-operation.ts";
import { decodePageDataReply } from "../protocol/page-data.ts";
import type { PageOperationReply } from "../protocol/page-data.ts";

async function request(action: PageDataAction, input: unknown): Promise<PageOperationReply> {
	const { port1, port2 } = new MessageChannel();
	const reply = Promise.withResolvers<PageOperationReply>();
	const failed = () => {
		reply.resolve({ ok: false, code: "unavailable" });
	};
	try {
		port1.addEventListener("message", (event) => {
			reply.resolve(decodePageDataReply(action, event.data));
		});
		port1.addEventListener("messageerror", failed);
		port1.addEventListener("close", failed);
		port1.start();
		parent.postMessage({ kind: "pi-data", action, input }, "*", [port2]);
		return await reply.promise;
	} catch {
		return { ok: false, code: "invalid" };
	} finally {
		port1.close();
	}
}

Object.assign(globalThis, {
	piData: Object.freeze({
		newOperationId,
		get: (input: unknown) => request("get", input),
		list: (input: unknown) => request("list", input),
		create: (input: unknown) => request("create", input),
		update: (input: unknown) => request("update", input),
		delete: (input: unknown) => request("delete", input),
	}),
});
