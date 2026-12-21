import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import type { PublishedContentUsage, Scope } from "../api/types.ts";
import { InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { parsePublicationScope, publicationFields } from "../domain/publication.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../service/authoring-service.ts";
import { errorCause, LockCancelledError } from "../storage/errors.ts";
import type { AuthoringClient } from "./authoring-runtime.ts";
import { contentSize } from "./content-size.ts";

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
			throw new InputValidationError("Invalid artefact content usage command");
		}
		const value: unknown = args.trim() === "" ? {} : JSON.parse(args);
		const fields = publicationFields(value, [], ["scope"]);
		const scope = fields.has("scope") ? fields.get("scope") : "session";
		if (scope !== "session" && scope !== "workspace" && scope !== "global") {
			throw new InputValidationError("Invalid artefact content usage scope");
		}
		return scope;
	});
}

function terminalScope(args: string): Scope {
	if (args === "") {
		return "session";
	}
	if (args !== "session" && args !== "workspace" && args !== "global") {
		throw new InputValidationError("Invalid artefact content usage scope");
	}
	return args;
}

const scopeLabels = { session: "This session", workspace: "This workspace", global: "All workspaces" };

const journalNotes = {
	session: "Journal entries count in the session that ran each operation.",
	workspace: "Journal entries count in the artefact’s original workspace.",
	global: "Includes journal entries without an assigned workspace.",
};

function usageSummary(value: PublishedContentUsage): string {
	const total =
		value.checkedDraftPayloadBytes +
		value.declaredPayloadBytes +
		value.checkedLibraryBundleBytes +
		value.checkedAppDataStateBytes +
		value.checkedOperationJournalBytes;
	return [
		`${scopeLabels[value.scope]} · ${contentSize(total)} of artefact content`,
		`${value.draftCount} editable ${value.draftCount === 1 ? "draft" : "drafts"} · ${contentSize(value.checkedDraftPayloadBytes)}`,
		`${value.versionCount} published ${value.versionCount === 1 ? "version" : "versions"} · ${contentSize(value.declaredPayloadBytes)} declared`,
		`Shared libraries · ${contentSize(value.checkedLibraryBundleBytes)}`,
		`Application data and receipts · ${contentSize(value.checkedAppDataStateBytes)}`,
		`Operation journal · ${contentSize(value.checkedOperationJournalBytes)}`,
		...(value.scope === "global"
			? [`Of which unassigned · ${contentSize(value.unassignedOperationJournalBytes)}`]
			: []),
		"Each draft counts in the session and workspace where Pi created that draft.",
		"All versions and application data count in the artefact’s original session and workspace, even when another workspace publishes through a reference.",
		journalNotes[value.scope],
		"Logical sizes can change during the scan. Shared libraries can count in several scopes.",
		"Excludes reviews, caches, exports, other metadata, temporary files and trash.",
		"The total does not measure disk space or predict how much cleanup will free.",
	].join("\n");
}

function isUsageTotal(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function checkedResult(value: unknown, scope: Scope): PublishedContentUsage {
	try {
		const fields = publicationFields(value, [
			"label",
			"scope",
			"origin",
			"draftCount",
			"checkedDraftPayloadBytes",
			"versionCount",
			"declaredPayloadBytes",
			"checkedLibraryBundleBytes",
			"checkedOperationJournalBytes",
			"unassignedOperationJournalBytes",
			"checkedAppDataStateBytes",
		]);
		const origin = publicationFields(fields.get("origin"), ["sessionId", "workspaceId"]);
		const checkedOrigin = parsePublicationScope({
			sessionId: origin.get("sessionId"),
			consumerId: origin.get("workspaceId"),
		});
		const draftCount = fields.get("draftCount");
		const checkedDraftPayloadBytes = fields.get("checkedDraftPayloadBytes");
		const versionCount = fields.get("versionCount");
		const declaredPayloadBytes = fields.get("declaredPayloadBytes");
		const checkedLibraryBundleBytes = fields.get("checkedLibraryBundleBytes");
		const checkedOperationJournalBytes = fields.get("checkedOperationJournalBytes");
		const unassignedOperationJournalBytes = fields.get("unassignedOperationJournalBytes");
		const checkedAppDataStateBytes = fields.get("checkedAppDataStateBytes");
		if (
			fields.get("label") !== "Artefact content usage" ||
			fields.get("scope") !== scope ||
			!isUsageTotal(draftCount) ||
			!isUsageTotal(checkedDraftPayloadBytes) ||
			(draftCount === 0 && checkedDraftPayloadBytes !== 0) ||
			!isUsageTotal(versionCount) ||
			!isUsageTotal(declaredPayloadBytes) ||
			!isUsageTotal(checkedLibraryBundleBytes) ||
			!isUsageTotal(checkedAppDataStateBytes) ||
			(versionCount === 0 &&
				(declaredPayloadBytes !== 0 || checkedLibraryBundleBytes !== 0 || checkedAppDataStateBytes !== 0)) ||
			!isUsageTotal(checkedOperationJournalBytes) ||
			!isUsageTotal(unassignedOperationJournalBytes) ||
			unassignedOperationJournalBytes > checkedOperationJournalBytes ||
			(scope !== "global" && unassignedOperationJournalBytes !== 0)
		) {
			throw new InputValidationError("Invalid artefact content usage result");
		}
		return {
			label: "Artefact content usage",
			scope,
			origin: { sessionId: checkedOrigin.sessionId, workspaceId: checkedOrigin.consumerId },
			draftCount,
			checkedDraftPayloadBytes,
			versionCount,
			declaredPayloadBytes,
			checkedLibraryBundleBytes,
			checkedOperationJournalBytes,
			unassignedOperationJournalBytes,
			checkedAppDataStateBytes,
		};
	} catch (error) {
		throw new PublishedContentUsagePresentationError("Invalid artefact content usage result", {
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
			message: "Artefact content usage could not be read. No zero total has been substituted.",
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
		const scope = ui ? terminalScope(args) : selection(args);
		client = resolve();
		checkOrigin(client);
		const result = await client.publishedContentUsage({ scope }, { signal: client.signal });
		checkOrigin(client);
		const value = checkedResult(result, scope);
		presenting = true;
		if (ui) {
			ui.notify(usageSummary(value), "info");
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
			ui.notify(
				result.error.code === "invalid_input"
					? "Use /artefacts usage [session|workspace|global]."
					: result.error.message,
				"error",
			);
			return;
		}
		present(result);
	} finally {
		client?.dispose();
	}
}
