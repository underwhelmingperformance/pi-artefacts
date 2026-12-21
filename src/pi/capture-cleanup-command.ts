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

function failureMessage(error: unknown): string {
	if (error instanceof CaptureCleanupConflictError && error.reason === "ineligible") {
		return "No eligible retired draft COPY capture in this store and session.";
	}
	if (hasBirthTimeFailure(error)) {
		return birthTimePrerequisite;
	}
	return "Retired draft COPY capture cleanup could not be completed.";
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

interface CopyPage {
	readonly cursor: string;
	readonly previous: CopyPage | undefined;
}

async function chooseCopy(
	ui: Readonly<Pick<ExtensionUIContext, "select" | "notify">>,
	admission: AdmittedCaptureCleanup,
	page?: CopyPage,
): Promise<CaptureCleanupCandidate | undefined> {
	const { items, nextCursor } = await admission.candidates(5, page?.cursor);
	admission.requireOrigin();
	if (items.length === 0) {
		if (page !== undefined) {
			return chooseCopy(ui, admission, page.previous);
		}
		ui.notify("No temporary draft copies to remove in this session.", "info");
		return undefined;
	}
	const labels = items.map(({ artefactId, title, bytes, pending }, index) => {
		const prefix = `${index + 1}. ${pending ? "Resume removal" : "Review"} · `;
		// Pi reserves four columns for padding and the selection marker on a 40-column terminal.
		const preview = stripVTControlCharacters(truncateToWidth(previewTitle(title), 36 - prefix.length, "…"));
		return `${prefix}${preview} · ${bytes} bytes · ${artefactId.slice(-8)}`;
	});
	const choices = [...labels];
	if (nextCursor !== undefined) {
		choices.push("Next page");
	}
	if (page !== undefined) {
		choices.push("Previous page");
	}
	const choice = await ui.select(
		"Review temporary draft copies · Working drafts and published versions are kept",
		choices,
		{ signal: admission.signal },
	);
	admission.requireOrigin();
	if (choice === undefined) {
		return undefined;
	}
	if (choice === "Next page" && nextCursor !== undefined) {
		return chooseCopy(ui, admission, { cursor: nextCursor, previous: page });
	}
	if (choice === "Previous page" && page !== undefined) {
		return chooseCopy(ui, admission, page.previous);
	}
	return items[labels.indexOf(choice)];
}

export async function captureCleanupCommand(
	args: string | undefined,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	admit: () => AdmittedCaptureCleanup,
): Promise<void> {
	const invocation = args === undefined ? "/artefacts cleanup" : "/artefacts cleanup capture";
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
		requested = args === undefined ? undefined : copySelection(args);
	} catch {
		ui.notify("Use /artefacts cleanup capture <JSON object with copyOperationId>.", "error");
		return;
	}
	let admission: AdmittedCaptureCleanup | undefined = undefined;
	try {
		admission = admit();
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
		const selection = requested === undefined ? await chooseCopy(ui, admission) : { copyOperationId: requested };
		if (selection === undefined || !("copyOperationId" in selection)) {
			return;
		}
		title = "title" in selection ? `${previewTitle(selection.title)} · ${selection.artefactId.slice(-8)}` : undefined;
		result = await admission.run(selection.copyOperationId, async (plan) => {
			const confirmed = await confirmCaptureCleanup(
				ui,
				[
					...(title === undefined
						? []
						: [`Temporary copy of ${title}`, "The working draft and published versions will be kept."]),
					`Store: ${escapeTerminalJsonCharacters(JSON.stringify(plan.root))} (${plan.target.storageId})`,
					`COPY: ${plan.target.operationId}`,
					`Payload bytes: ${plan.bytes}`,
					`Plan digest: ${plan.digest}`,
				].join("\n"),
				signal,
				title === undefined ? undefined : "Remove this temporary copy?",
			);
			return confirmed ? plan.digest : false;
		});
	} catch (error) {
		if (isOriginActive(requireOrigin)) {
			ui.notify(failureMessage(error), "error");
		}
		return;
	}
	if (result === undefined || !isOriginActive(requireOrigin)) {
		return;
	}
	const receipt = escapeTerminalJsonCharacters(JSON.stringify(result.receipt, undefined, 2));
	if (result.receipt.deletion === "pending") {
		const command = `/artefacts cleanup capture ${JSON.stringify({ copyOperationId: result.receipt.target.operationId })}`;
		const retry = `Capture deletion is pending. Retry ${command} when Pi is idle.`;
		const prerequisite = hasBirthTimeFailure(result.failure) ? `${birthTimePrerequisite}\n` : "";
		ui.notify(`${retry}\n${prerequisite}${receipt}`, "warning");
		return;
	}
	if (title !== undefined && result.failure === undefined) {
		ui.notify(
			`Removed the temporary copy of ${title} (${result.receipt.bytes} bytes). The working draft is unchanged.`,
			"info",
		);
		return;
	}
	ui.notify(receipt, result.failure === undefined ? "info" : "warning");
}
