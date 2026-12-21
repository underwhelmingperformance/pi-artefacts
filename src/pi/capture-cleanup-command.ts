import { Buffer } from "node:buffer";
import { stripVTControlCharacters } from "node:util";

import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";

import { parseIdentifier } from "../api/identifiers.ts";
import type { OperationId } from "../api/types.ts";
import type { CaptureCleanupCandidate } from "../domain/capture-cleanup.ts";
import { fixedDataFields, InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import { CaptureCleanupBirthTimeUnavailableError } from "../storage/capture-cleanup-birth-time.ts";
import { CaptureCleanupConflictError } from "../storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../storage/capture-cleanup.ts";
import { previewTitle } from "./artefact-title.ts";
import { confirmCaptureCleanup } from "./capture-cleanup-confirmation.ts";
import type { AdmittedCaptureCleanup } from "./capture-cleanup.ts";

const birthTimePrerequisite = "Capture cleanup requires filesystem birth times for the checked store entries.";

class CaptureCleanupCommandError extends Error {
	override readonly name = "CaptureCleanupCommandError";
}

function copySelection(args: string): OperationId {
	return validateInput(() => {
		if (Buffer.byteLength(requireWellFormedText(args)) > 256) {
			throw new InputValidationError("Capture cleanup command input exceeds its limit");
		}
		const value: unknown = JSON.parse(args);
		const selection = fixedDataFields(value, [["copyOperationId"]]);
		const id = parseIdentifier("operation", selection.get("copyOperationId"));
		if (!id.ok) {
			throw new InputValidationError("Invalid COPY operation identifier");
		}
		return id.value;
	});
}

function isOriginActive(requireOrigin: () => void): boolean {
	try {
		requireOrigin();
		return true;
	} catch (error) {
		if (error instanceof AuthoringAdmissionError) {
			return false;
		}
		throw error;
	}
}

function hasBirthTimeFailure(error: unknown): boolean {
	const checked = new Set<unknown>();
	let current = error;
	while (!checked.has(current)) {
		checked.add(current);
		if (current instanceof CaptureCleanupBirthTimeUnavailableError) {
			return true;
		}
		if (current instanceof AggregateError) {
			current = current.cause;
			continue;
		}
		return false;
	}
	return false;
}

function failureMessage(error: unknown, publication: boolean): string {
	if (error instanceof CaptureCleanupConflictError && error.reason === "ineligible") {
		return publication
			? "No eligible publication staging files in this store and session."
			: "No eligible retired draft COPY capture in this store and session.";
	}
	if (hasBirthTimeFailure(error)) {
		return birthTimePrerequisite;
	}
	return publication
		? "Publication staging files could not be removed."
		: "Retired draft COPY capture cleanup could not be completed.";
}

function escapeTerminalJsonCharacters(json: string): string {
	// Escape outside visible ASCII inside strings so the terminal preserves exact spelling.
	return json.replaceAll(/"(?:[^"\\]|\\.)*"/gu, (token) =>
		token.replaceAll(/[^\u0021-\u007E]/gu, (character) =>
			// JSON escapes use UTF-16 code units, including both halves of a supplementary character.
			character
				.split("")
				.map((unit) => `\\u${(unit.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`)
				.join(""),
		),
	);
}

function versionLabel(item: CaptureCleanupCandidate): string {
	if (!("publicationOperationId" in item)) {
		return "";
	}
	return item.status === "committed" ? ` · published v${item.version}` : ` · failed attempt at v${item.version}`;
}

interface CopyPage {
	readonly cursor: string;
	readonly previous: CopyPage | undefined;
}

async function chooseCopy(
	ui: Readonly<Pick<ExtensionUIContext, "select" | "notify">>,
	admission: AdmittedCaptureCleanup,
	publication: boolean,
	page?: CopyPage,
): Promise<CaptureCleanupCandidate | undefined> {
	const { items, nextCursor } = await admission.candidates(publication ? 4 : 5, page?.cursor);
	admission.requireOrigin();
	if (items.length === 0) {
		if (page !== undefined) {
			return chooseCopy(ui, admission, publication, page.previous);
		}
		ui.notify(
			publication
				? "No publication staging files to remove in this session."
				: "No temporary draft copies to remove in this session.",
			"info",
		);
		return undefined;
	}
	const labels = items.map((item, index) => {
		const isPublication = "publicationOperationId" in item;
		if (publication !== isPublication) {
			throw new CaptureCleanupCommandError("Cleanup candidate belongs to a different source.");
		}
		const { artefactId, title, bytes, pending } = item;
		const prefix = `${index + 1}. ${pending ? "Resume removal" : "Review"} · `;
		// Pi reserves four columns for padding and the selection marker on a 40-column terminal.
		const preview = stripVTControlCharacters(truncateToWidth(previewTitle(title), 36 - prefix.length, "…"));
		return `${prefix}${preview}${versionLabel(item)} · ${bytes} bytes · ${artefactId.slice(-8)}`;
	});
	const choices = [...labels];
	if (nextCursor !== undefined) {
		choices.push("Next page");
	}
	if (page !== undefined) {
		choices.push("Previous page");
	}
	const choice = await ui.select(
		publication
			? "Review publication staging files"
			: "Review temporary draft copies · Working drafts and published versions are kept",
		choices,
		{ signal: admission.signal },
	);
	admission.requireOrigin();
	if (choice === undefined) {
		return undefined;
	}
	if (choice === "Next page" && nextCursor !== undefined) {
		return chooseCopy(ui, admission, publication, { cursor: nextCursor, previous: page });
	}
	if (choice === "Previous page" && page !== undefined) {
		return chooseCopy(ui, admission, publication, page.previous);
	}
	return items[labels.indexOf(choice)];
}

function reviewCopy(title: string | undefined, publication: boolean) {
	if (title === undefined) {
		return { evidence: [], question: undefined };
	}
	if (publication) {
		return {
			evidence: [`Staging files for ${title}`, "Published versions, shared libraries and working drafts will be kept."],
			question: "Remove these staging files?",
		};
	}
	return {
		evidence: [`Temporary copy of ${title}`, "The working draft and published versions will be kept."],
		question: "Remove this temporary copy?",
	};
}

export async function captureCleanupCommand(
	args: string | undefined | { readonly source: "publication" },
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	admit: (source?: "publication") => AdmittedCaptureCleanup,
): Promise<void> {
	const publication = typeof args === "object";
	const draftInvocation = args === undefined ? "/artefacts cleanup" : "/artefacts cleanup capture";
	const invocation = publication ? "/artefacts cleanup publications" : draftInvocation;
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new CaptureCleanupCommandError(`${invocation} requires the native TUI.`);
	}
	const { ui } = ctx;
	if (ctx.signal?.aborted === true) {
		return;
	}
	if (!ctx.isIdle()) {
		ui.notify(`Pi is busy. Retry ${invocation} when Pi is idle.`, "error");
		return;
	}
	let requested: OperationId | undefined = undefined;
	try {
		requested = typeof args === "string" ? copySelection(args) : undefined;
	} catch {
		ui.notify("Use /artefacts cleanup capture <JSON object with copyOperationId>.", "error");
		return;
	}
	let admission: AdmittedCaptureCleanup | undefined = undefined;
	try {
		admission = publication ? admit(args.source) : admit();
	} catch (error) {
		if (!(error instanceof AuthoringAdmissionError)) {
			throw error;
		}
		return;
	}
	const { requireOrigin, signal } = admission;
	let result: CaptureCleanupOutcome | undefined = undefined;
	let title: string | undefined = undefined;
	try {
		const selection =
			requested === undefined ? await chooseCopy(ui, admission, publication) : { copyOperationId: requested };
		if (selection === undefined) {
			return;
		}
		title =
			"title" in selection
				? `${previewTitle(selection.title)} · ${selection.artefactId.slice(-8)}${versionLabel(selection)}`
				: undefined;
		const operationId =
			"publicationOperationId" in selection ? selection.publicationOperationId : selection.copyOperationId;
		const { evidence, question } = reviewCopy(title, publication);
		result = await admission.run(operationId, async (plan) => {
			const confirmed = await confirmCaptureCleanup(
				ui,
				[
					...evidence,
					`Store: ${escapeTerminalJsonCharacters(JSON.stringify(plan.root))} (${plan.target.storageId})`,
					`${publication ? "Publication" : "COPY"}: ${plan.target.operationId}`,
					`Payload bytes: ${plan.bytes}`,
					`Plan digest: ${plan.digest}`,
				].join("\n"),
				signal,
				question,
			);
			return confirmed ? plan.digest : false;
		});
	} catch (error) {
		if (isOriginActive(requireOrigin)) {
			ui.notify(failureMessage(error, publication), "error");
		}
		return;
	}
	if (result === undefined || !isOriginActive(requireOrigin)) {
		return;
	}
	const receipt = escapeTerminalJsonCharacters(JSON.stringify(result.receipt, undefined, 2));
	if (result.receipt.deletion === "pending") {
		const command = publication
			? invocation
			: `/artefacts cleanup capture ${JSON.stringify({ copyOperationId: result.receipt.target.operationId })}`;
		const retry = `Capture deletion is pending. Retry ${command} when Pi is idle.`;
		const prerequisite = hasBirthTimeFailure(result.failure) ? `${birthTimePrerequisite}\n` : "";
		ui.notify(`${retry}\n${prerequisite}${receipt}`, "warning");
		return;
	}
	if (title !== undefined && result.failure === undefined) {
		ui.notify(
			publication
				? `Removed staging files for ${title} (${result.receipt.bytes} bytes).`
				: `Removed the temporary copy of ${title} (${result.receipt.bytes} bytes). The working draft is unchanged.`,
			"info",
		);
		return;
	}
	ui.notify(receipt, result.failure === undefined ? "info" : "warning");
}
