import { Buffer } from "node:buffer";

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { parseIdentifier } from "../api/identifiers.ts";
import type { OperationId } from "../api/types.ts";
import { fixedDataFields, InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { AuthoringAdmissionError } from "../service/authoring-service.ts";
import { AtomicFileError } from "../storage/atomic-errors.ts";
import { CaptureCleanupBirthTimeUnavailableError } from "../storage/capture-cleanup-birth-time.ts";
import { CaptureCleanupConflictError } from "../storage/capture-cleanup.ts";
import type { CaptureCleanupOutcome } from "../storage/capture-cleanup.ts";
import { PublicationOperationLimitError } from "../storage/publication-namespace.ts";
import type { AdmittedCaptureCleanup } from "./authoring-runtime.ts";
import { confirmCaptureCleanup } from "./capture-cleanup-confirmation.ts";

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
		if (!(current instanceof AtomicFileError) || current.kind !== "io") {
			return false;
		}
		const cause: unknown = current.cause;
		if (cause instanceof AggregateError && cause.cause === undefined) {
			// Atomic-file cleanup puts the primary atomic failure before any close or unlink failures.
			const failures: readonly unknown[] = cause.errors;
			const [primary] = failures;
			current = primary instanceof AtomicFileError ? primary : undefined;
		} else {
			current = cause;
		}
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
	if (error instanceof PublicationOperationLimitError && error.kind === "entries") {
		return (
			`The store's operation slot limit (${error.maximum}) leaves no room for capture cleanup. ` +
			"Ask the host operator to increase the configured limit."
		);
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

export async function captureCleanupCommand(
	args: string,
	ctx: ReadonlyDeep<ExtensionCommandContext>,
	admit: () => AdmittedCaptureCleanup,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		throw new CaptureCleanupCommandError("/artefacts cleanup capture requires the native TUI.");
	}
	const { ui } = ctx;
	if (ctx.signal?.aborted === true) {
		return;
	}
	if (!ctx.isIdle()) {
		ui.notify("Pi is busy. Retry /artefacts cleanup capture when Pi is idle.", "error");
		return;
	}
	let copyOperationId: OperationId | undefined = undefined;
	try {
		copyOperationId = copySelection(args);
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
	try {
		result = await admission.run(copyOperationId, async (plan) => {
			const confirmed = await confirmCaptureCleanup(
				ui,
				[
					`Store: ${escapeTerminalJsonCharacters(JSON.stringify(plan.root))} (${plan.target.storageId})`,
					`COPY: ${plan.target.operationId}`,
					`Payload bytes: ${plan.bytes}`,
					`Plan digest: ${plan.digest}`,
				].join("\n"),
				signal,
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
		const command = `/artefacts cleanup capture ${JSON.stringify({ copyOperationId })}`;
		const retry = `Capture deletion is pending. Retry ${command} when Pi is idle.`;
		const prerequisite = hasBirthTimeFailure(result.failure) ? `${birthTimePrerequisite}\n` : "";
		ui.notify(`${retry}\n${prerequisite}${receipt}`, "warning");
		return;
	}
	ui.notify(receipt, result.failure === undefined ? "info" : "warning");
}
