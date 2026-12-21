import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { parseIdentifier } from "../api/identifiers.ts";
import type { BatchId } from "../api/types.ts";
import { fixedDataFields, InputValidationError } from "../domain/input-errors.ts";
import { hidePrivateLinks } from "./artefact-terminal-text.ts";
import { checkedPiAncestry } from "./saved-point.ts";

export interface PiFeedbackMessage {
	readonly customType: "pi-artefacts:feedback";
	readonly content: string;
	readonly display: true;
	readonly details: { readonly batchId: BatchId; readonly payloadDigest: string; readonly title: string };
}

export interface PiFeedbackTarget {
	readonly sessionId: string;
	readonly leafId: string;
	readonly message: PiFeedbackMessage;
}

export class PiFeedbackDeliveryError extends Error {
	override readonly name = "PiFeedbackDeliveryError";
	readonly stage: "validate" | "send" | "observe";

	constructor(stage: PiFeedbackDeliveryError["stage"], cause: unknown) {
		super("Pi feedback delivery failed", {
			cause: Error.isError(cause) ? cause : new Error("Pi threw a non-Error value", { cause }),
		});
		this.stage = stage;
	}
}

type FeedbackContext = ReadonlyDeep<Pick<ExtensionContext, "sessionManager" | "isIdle">>;

export class PiFeedbackDelivery {
	readonly #pi: Readonly<Pick<ExtensionAPI, "sendMessage">>;
	readonly #ctx: FeedbackContext;

	constructor(pi: Readonly<Pick<ExtensionAPI, "sendMessage">>, ctx: FeedbackContext) {
		this.#pi = pi;
		this.#ctx = ctx;
	}

	get destination(): string | undefined {
		const manager = this.#ctx.sessionManager;
		const name = manager
			.getSessionName()
			?.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
			.trim();
		if (name !== undefined && name.length > 0 && name.isWellFormed()) {
			return hidePrivateLinks(name);
		}
		const timestamp = manager.getHeader()?.timestamp;
		if (timestamp === undefined || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(timestamp)) {
			return undefined;
		}
		return `Started ${timestamp.slice(0, 19).replace("T", " ")} UTC`;
	}

	/** A successful call is not a receipt. Pi can report an append failure asynchronously. */
	send(target: PiFeedbackTarget, requireCurrent: () => void): void {
		const message = { ...target.message, details: { ...target.message.details } };
		try {
			const manager = this.#ctx.sessionManager;
			if (this.#entry(target) !== undefined) {
				throw new InputValidationError("This feedback batch is already in the Pi session");
			}
			requireCurrent();
			if (
				!this.#ctx.isIdle() ||
				this.#ctx.sessionManager !== manager ||
				manager.getSessionId() !== target.sessionId ||
				manager.getLeafId() !== target.leafId
			) {
				throw new InputValidationError("Pi must be idle at the original feedback destination");
			}
		} catch (error) {
			throw new PiFeedbackDeliveryError("validate", error);
		}
		try {
			this.#pi.sendMessage(message, { triggerTurn: false });
		} catch (error) {
			throw new PiFeedbackDeliveryError("send", error);
		}
	}

	/** The caller must verify persistence before acknowledging this session entry. */
	observe(target: PiFeedbackTarget, scope: "branch" | "receipt" = "branch"): string | undefined {
		try {
			return this.#entry(target, scope);
		} catch (error) {
			throw new PiFeedbackDeliveryError("observe", error);
		}
	}

	#entry(target: PiFeedbackTarget, scope: "branch" | "receipt" = "branch"): string | undefined {
		const manager = this.#ctx.sessionManager;
		const { message, leafId } = target;
		if (manager.getSessionId() !== target.sessionId) {
			throw new InputValidationError("The feedback belongs to a different Pi session");
		}
		const branch = checkedPiAncestry(manager, scope === "receipt" ? leafId : manager.getLeafId());
		const origin = branch.findIndex((entry) => entry.id === leafId);
		if (origin === -1) {
			throw new InputValidationError("The active Pi branch does not include the feedback destination");
		}
		let entryId: string | undefined = undefined;
		for (const entry of manager.getEntries()) {
			if (entry.type !== "custom_message" || entry.customType !== message.customType) {
				continue;
			}
			const batchId: unknown =
				typeof entry.details === "object" && entry.details !== null
					? Object.getOwnPropertyDescriptor(entry.details, "batchId")?.value
					: undefined;
			if (batchId !== message.details.batchId) {
				if (entry.parentId === leafId && !parseIdentifier("batch", batchId).ok) {
					throw new InputValidationError("Pi cannot identify the feedback batch at this destination");
				}
				continue;
			}
			const fields = fixedDataFields(entry.details, [["batchId", "payloadDigest", "title"]]);
			if (
				entryId !== undefined ||
				entry.parentId !== leafId ||
				(scope === "branch" && entry !== branch[origin + 1]) ||
				entry.content !== message.content ||
				entry.display !== message.display ||
				fields.get("batchId") !== message.details.batchId ||
				fields.get("payloadDigest") !== message.details.payloadDigest ||
				fields.get("title") !== message.details.title
			) {
				throw new InputValidationError("Pi has conflicting entries for this feedback batch");
			}
			entryId = entry.id;
		}
		return entryId;
	}
}
