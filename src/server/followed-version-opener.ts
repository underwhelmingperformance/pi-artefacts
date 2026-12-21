import type { OpenFollowing } from "./following.ts";
import { previewResponse } from "./inert-preview.ts";
import { headersMatch } from "./local-approval.ts";
import type { NodeApprovalExchange } from "./node-local-approval.ts";

export function followedVersionOpener(origin: string, open: OpenFollowing) {
	const headers = {
		host: new URL(origin).host,
		origin,
		"content-length": "0",
		"transfer-encoding": undefined,
		expect: undefined,
		"x-artefact-open": "version",
	};
	let busy = false;
	return async ({ method, rawHeaders, disconnected, respond }: NodeApprovalExchange, target: string) => {
		const version = Number(target);
		if (
			method !== "POST" ||
			!headersMatch(rawHeaders, headers) ||
			disconnected.aborted ||
			!Number.isSafeInteger(version) ||
			version < 1 ||
			String(version) !== target
		) {
			await respond(previewResponse(404, "Not found"));
			return;
		}
		if (busy) {
			await respond(previewResponse(409, "A version is already opening."));
			return;
		}
		busy = true;
		try {
			const pending = await open(version, disconnected);
			let accepted = false;
			try {
				await pending.deliver(async (url) => {
					accepted = await respond(previewResponse(200, url, undefined, "text/plain; charset=utf-8"));
				});
			} finally {
				if (!accepted) {
					await pending.revoke();
				}
			}
		} catch {
			if (!disconnected.aborted) {
				await respond(previewResponse(409, "Reopen the current version from Pi."));
			}
		} finally {
			busy = false;
		}
	};
}
