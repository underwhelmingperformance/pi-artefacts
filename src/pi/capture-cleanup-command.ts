import { stripVTControlCharacters } from "node:util";

import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ReadonlyDeep } from "type-fest";

import type { OperationId } from "../api/types.ts";
import type { CaptureCleanupCandidate, CaptureCleanupReceipt } from "../domain/capture-cleanup.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import { CaptureCleanupBirthTimeUnavailableError } from "../storage/capture-cleanup-birth-time.ts";
import { CaptureCleanupConflictError } from "../storage/capture-cleanup.ts";
import { errorCause } from "../storage/errors.ts";
import { previewTitle, terminalTitle } from "./artefact-title.ts";
import { confirmCaptureCleanup } from "./capture-cleanup-confirmation.ts";
import type { AdmittedCaptureCleanup } from "./capture-cleanup.ts";

const birthTimePrerequisite = "Capture cleanup requires filesystem birth times for the checked store entries.";

class CaptureCleanupCommandError extends Error {
	override readonly name = "CaptureCleanupCommandError";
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
			: "No eligible temporary draft copy in this store and session.";
	}
	if (hasBirthTimeFailure(error)) {
		return birthTimePrerequisite;
	}
	return publication
		? "Publication staging files could not be removed."
		: "Temporary draft copy removal could not be completed.";
}

function storePath(path: string): string {
	// Pi wraps whitespace and can render distinct Unicode paths identically.
	return path.replaceAll("\\", String.raw`\\`).replaceAll(/[^\u0021-\u007E]/gu, (character) =>
		character
			.split("")
			.map((unit) => `\\u${(unit.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`)
			.join(""),
	);
}

function versionLabel(item: CaptureCleanupCandidate): string {
	if (!("publicationOperationId" in item)) {
		return "";
	}
	return item.status === "committed" ? ` · published v${item.version}` : ` · failed attempt at v${item.version}`;
}

function cleanupTitle(title: string): string {
	const text = terminalTitle(title);
	const width = visibleWidth(text);
	const columnsPerEnd = 32;
	if (width <= 2 * columnsPerEnd + 1) {
		return text;
	}
	const start = sliceByColumn(text, 0, columnsPerEnd, true);
	const end = sliceByColumn(text, width - columnsPerEnd, columnsPerEnd, true);
	return `${start}…${end}`;
}

function copySize(bytes: number): string {
	return `${bytes.toLocaleString("en-GB")} ${bytes === 1 ? "byte" : "bytes"}`;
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
	const rows = items.map((item) => {
		const isPublication = "publicationOperationId" in item;
		if (publication !== isPublication) {
			throw new CaptureCleanupCommandError("Cleanup candidate belongs to a different source.");
		}
		const { title, bytes, pending, captureNumber } = item;
		const prefix = `${captureNumber}. ${pending ? "Resume removal" : "Review"} · `;
		// Pi reserves four columns for padding and the selection marker on a 40-column terminal.
		const preview = stripVTControlCharacters(
			truncateToWidth(previewTitle(title), Math.max(1, 36 - prefix.length), "…"),
		);
		return { label: `${prefix}${preview}${versionLabel(item)} · ${copySize(bytes)}`, candidate: item };
	});
	const choices = rows.map(({ label }) => label);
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
		return chooseCopy(ui, admission, publication, {
			cursor: nextCursor,
			previous: page,
		});
	}
	if (choice === "Previous page" && page !== undefined) {
		return chooseCopy(ui, admission, publication, page.previous);
	}
	return rows.find(({ label }) => label === choice)?.candidate;
}

type RemovalOutcome =
	| { readonly deletion: CaptureCleanupReceipt["deletion"]; readonly failure?: Readonly<Error> }
	| { readonly deletion: "unknown" | "failed"; readonly failure: Readonly<Error> };

async function removeFiles(
	admission: AdmittedCaptureCleanup,
	operationId: OperationId,
	confirm: Parameters<AdmittedCaptureCleanup["run"]>[1],
): Promise<RemovalOutcome | undefined> {
	let failure: Readonly<Error> | undefined = undefined;
	try {
		const result = await admission.run(operationId, confirm);
		if (result === undefined) {
			return undefined;
		}
		const { failure: removalError } = result;
		if (!removalError) {
			return { deletion: result.receipt.deletion };
		}
		failure = removalError;
	} catch (error) {
		failure = errorCause(error);
	}
	if (!isOriginActive(admission.requireOrigin)) {
		return undefined;
	}
	try {
		const deletion = await admission.status(operationId);
		return deletion === undefined ? { deletion: "failed", failure } : { deletion, failure };
	} catch (error) {
		return {
			deletion: "unknown",
			failure: new AggregateError([failure, errorCause(error)], "Could not verify the removal"),
		};
	}
}

export async function captureCleanupCommand(
	source: "draft" | "publication",
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	admit: (source?: "publication") => AdmittedCaptureCleanup,
): Promise<void> {
	const publication = source === "publication";
	const invocation = publication ? "/artefacts cleanup publications" : "/artefacts cleanup";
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
	let admission: AdmittedCaptureCleanup | undefined = undefined;
	try {
		admission = publication ? admit(source) : admit();
	} catch (error) {
		if (!(error instanceof AuthoringAdmissionError)) {
			throw error;
		}
		return;
	}
	const { requireOrigin, signal } = admission;
	let candidate: CaptureCleanupCandidate | undefined = undefined;
	try {
		candidate = await chooseCopy(ui, admission, publication);
	} catch {
		if (isOriginActive(requireOrigin)) {
			ui.notify("Pi could not list the temporary files in this session.", "error");
		}
		return;
	}
	if (candidate === undefined) {
		return;
	}
	const { captureNumber } = candidate;
	const title = `${cleanupTitle(candidate.title)}${versionLabel(candidate)}`;
	const size = copySize(candidate.bytes);
	const item = `Item ${captureNumber} · ${publication ? "Staging files for" : "Temporary copy of"} ${title} · ${size}`;
	const operationId =
		"publicationOperationId" in candidate ? candidate.publicationOperationId : candidate.copyOperationId;
	const outcome = await removeFiles(admission, operationId, async (plan) => {
		if (candidate.pending || plan.target.operationId !== operationId || plan.bytes !== candidate.bytes) {
			throw new CaptureCleanupConflictError("plan");
		}
		const confirmed = await confirmCaptureCleanup(
			ui,
			[
				item,
				`Store: ${storePath(plan.root)}`,
				...(publication
					? [
							"Pi will remove only the staging files.",
							"Published versions, shared libraries and working drafts will be kept.",
						]
					: ["Pi will remove only this temporary copy.", "The working draft and published versions will be kept."]),
			].join("\n"),
			signal,
			publication ? "Remove these staging files?" : "Remove this temporary copy?",
		);
		return confirmed ? plan.digest : false;
	});
	if (outcome === undefined || !isOriginActive(requireOrigin)) {
		return;
	}
	const { deletion, failure } = outcome;
	if (deletion === "unknown") {
		ui.notify(
			`Removal status unknown · ${item}\nReopen ${invocation} in this session and look for item ${captureNumber}. If it is absent, do not retry.`,
			"warning",
		);
		return;
	}
	if (deletion === "failed") {
		ui.notify(failureMessage(failure, publication), "error");
		return;
	}
	if (deletion === "pending") {
		const retry = `Run ${invocation} in this session and choose Resume removal.`;
		const prerequisite = hasBirthTimeFailure(failure) ? `\n${birthTimePrerequisite}` : "";
		ui.notify(`Removal pending · ${item}\n${retry}${prerequisite}`, "warning");
		return;
	}
	const removed = publication
		? `Item ${captureNumber} · Removed staging files for ${title} (${size}).`
		: `Item ${captureNumber} · Removed the temporary copy of ${title} (${size}). The working draft is unchanged.`;
	if (failure) {
		ui.notify(`${removed} Pi confirmed the removal after an error.`, "warning");
		return;
	}
	ui.notify(removed, "info");
}
