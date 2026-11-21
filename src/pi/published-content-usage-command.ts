import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import type { PublishedContentUsage, Scope } from "../api/types.ts";
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields } from "../domain/publication.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { AuthoringClient } from "./authoring-runtime.ts";

export type PublishedContentUsageClient = Pick<AuthoringClient, "signal" | "publishedContentUsage" | "dispose"> & {
	readonly isOriginActive: () => boolean;
};
export type PublishedContentUsageResult =
	| {
			readonly schemaVersion: 1;
			readonly ok: true;
			readonly action: "published-content-usage";
			readonly value: PublishedContentUsage;
	  }
	| {
			readonly schemaVersion: 1;
			readonly ok: false;
			readonly error: {
				readonly code: "invalid_input" | "stale_runtime" | "unavailable" | "session_busy";
				readonly message: string;
			};
	  };

class PublishedContentUsagePresentationError extends Error {
	override readonly name = "PublishedContentUsagePresentationError";
}

function selection(args: string): Scope {
	return validateInput(() => {
		if (Buffer.byteLength(requireWellFormedText(args)) > 8192) {
			throw new InputValidationError("Invalid published content usage command");
		}
		const value: unknown = args.trim() === "" ? {} : JSON.parse(args);
		const fields = publicationFields(value, [], ["scope"]);
		const scope = fields.has("scope") ? fields.get("scope") : "session";
		if (scope !== "session" && scope !== "workspace" && scope !== "global") {
			throw new InputValidationError("Invalid published content usage scope");
		}
		return scope;
	});
}

function checkedResult(value: unknown, scope: Scope): PublishedContentUsage {
	try {
		const fields = publicationFields(value, [
			"label",
			"scope",
			"origin",
			"versionCount",
			"declaredPayloadBytes",
			"checkedLibraryBundleBytes",
		]);
		const origin = publicationFields(fields.get("origin"), ["sessionId", "workspaceId"]);
		const checkedOrigin = parsePublicationScope({
			sessionId: origin.get("sessionId"),
			consumerId: origin.get("workspaceId"),
		});
		const versionCount = fields.get("versionCount");
		const declaredPayloadBytes = fields.get("declaredPayloadBytes");
		const checkedLibraryBundleBytes = fields.get("checkedLibraryBundleBytes");
		if (
			fields.get("label") !== "Published content usage" ||
			fields.get("scope") !== scope ||
			typeof versionCount !== "number" ||
			!Number.isSafeInteger(versionCount) ||
			versionCount < 0 ||
			typeof declaredPayloadBytes !== "number" ||
			!Number.isSafeInteger(declaredPayloadBytes) ||
			declaredPayloadBytes < 0 ||
			typeof checkedLibraryBundleBytes !== "number" ||
			!Number.isSafeInteger(checkedLibraryBundleBytes) ||
			checkedLibraryBundleBytes < 0 ||
			(versionCount === 0 && (declaredPayloadBytes !== 0 || checkedLibraryBundleBytes !== 0))
		) {
			throw new InputValidationError("Invalid published content usage result");
		}
		return {
			label: "Published content usage",
			scope,
			origin: { sessionId: checkedOrigin.sessionId, workspaceId: checkedOrigin.consumerId },
			versionCount,
			declaredPayloadBytes,
			checkedLibraryBundleBytes,
		};
	} catch (error) {
		throw new PublishedContentUsagePresentationError("Invalid published content usage result", {
			cause: errorCause(error),
		});
	}
}

function failure(error: unknown): PublishedContentUsageResult {
	if (error instanceof InputValidationError) {
		return {
			schemaVersion: 1,
			ok: false,
			error: {
				code: "invalid_input",
				message: "Use /artefacts usage [JSON object with scope: session, workspace or global].",
			},
		};
	}
	if (
		error instanceof AuthoringAdmissionError ||
		error instanceof AuthoringCallCancelledError ||
		error instanceof LockCancelledError
	) {
		return {
			schemaVersion: 1,
			ok: false,
			error: { code: "stale_runtime", message: "Usage origin is no longer active. Reopen /artefacts usage." },
		};
	}
	return {
		schemaVersion: 1,
		ok: false,
		error: {
			code: "unavailable",
			message: "Published content usage could not be read. No zero total has been substituted.",
		},
	};
}

function checkOrigin(client: PublishedContentUsageClient): void {
	if (client.signal.aborted || !client.isOriginActive()) {
		throw new AuthoringAdmissionError("stale_runtime");
	}
}

export async function publishedContentUsageCommand(
	args: string,
	resolve: () => PublishedContentUsageClient,
	present: (result: PublishedContentUsageResult) => void,
	ui?: Pick<ExtensionUIContext, "notify">,
): Promise<void> {
	let client: PublishedContentUsageClient | undefined = undefined;
	let presenting = false;
	try {
		const scope = selection(args);
		client = resolve();
		checkOrigin(client);
		const result = await client.publishedContentUsage({ scope }, { signal: client.signal });
		checkOrigin(client);
		const value = checkedResult(result, scope);
		presenting = true;
		if (ui) {
			ui.notify(
				[
					`${value.label} — ${value.scope} origins`,
					`Manifest-listed versions: ${value.versionCount}`,
					`Declared logical payload bytes: ${value.declaredPayloadBytes}`,
					`Checked logical bytes of distinct referenced library bundles: ${value.checkedLibraryBundleBytes}`,
					"Creation provenance, not binding or feedback ownership.",
					"Shared bundles can contribute to multiple scope totals; do not add those totals together.",
					"Not measured: drafts, reviews, caches, exports, metadata, temporary or trash.",
					"Not disk usage, verified authored payload size or a deletion estimate. Full accounting and cleanup remain unimplemented.",
				].join("\n"),
				"info",
			);
			return;
		}
		present({ schemaVersion: 1, ok: true, action: "published-content-usage", value });
	} catch (error) {
		if (presenting) {
			throw errorCause(error);
		}
		if (client !== undefined && (client.signal.aborted || !client.isOriginActive())) {
			return;
		}
		const result = failure(error);
		if (ui && !result.ok) {
			ui.notify(result.error.message, "error");
			return;
		}
		present(result);
	} finally {
		client?.dispose();
	}
}
