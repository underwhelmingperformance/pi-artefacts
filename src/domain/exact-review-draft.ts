import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { BindingId, Generation, OperationId, VersionRef } from "../api/types.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import { discardReviewInput, reviewComment, reviewDigest, saveReviewInput } from "./review-journal.ts";
import type { DiscardReviewDraftInput, SaveReviewDraftInput } from "./review-journal.ts";

export interface ReviewAncestryPoint {
	readonly leafId: string;
	readonly ancestryDigest: string;
}

export interface ReviewSavedFile {
	readonly path: string;
	readonly dev: string;
	readonly ino: string;
	readonly birthtimeNs: string;
}

export interface ReviewSavedPoint {
	readonly file: ReviewSavedFile;
	readonly point: ReviewAncestryPoint & { readonly sessionId: string };
}

export interface ExactReviewDraftSelection {
	readonly bindingId: BindingId;
	readonly expectedBindingGeneration: Generation;
	readonly ref: VersionRef;
}

export function exactReviewSelection(input: unknown): ExactReviewDraftSelection {
	return validateInput(() => {
		const fields = fixedDataFields(input, [["bindingId", "expectedBindingGeneration", "ref"]]);
		const binding = parseIdentifier("binding", fields.get("bindingId"));
		const generation = parseIdentifier("generation", fields.get("expectedBindingGeneration"));
		const refFields = fixedDataFields(fields.get("ref"), [["artefactId", "version"]]);
		const ref = parseVersionRef(Object.fromEntries(refFields));
		if (!binding.ok || !generation.ok || !ref.ok) {
			throw new InputValidationError("Invalid private draft selection");
		}
		return { bindingId: binding.value, expectedBindingGeneration: generation.value, ref: ref.value };
	});
}

export interface ExactReviewDraftKey extends ReviewSavedPoint {
	readonly bindingId: BindingId;
	readonly ref: VersionRef;
}

export interface DraftRequestAuthority {
	readonly signal: Readonly<AbortSignal>;
	readonly requireCurrent: () => void;
}

export type ExactReviewDraftState = { readonly revision: number } & (
	| { readonly status: "empty" }
	| { readonly status: "saved"; readonly userComment: string }
);

export type ExactReviewDraftMutation =
	| { readonly action: "save"; readonly input: SaveReviewDraftInput }
	| { readonly action: "discard"; readonly input: DiscardReviewDraftInput };

export interface ExactReviewDraftRecord {
	readonly schemaVersion: 1;
	readonly scope: string;
	readonly operationId: OperationId;
	readonly generation: Generation;
	readonly digest: string;
	readonly state: ExactReviewDraftState;
}

export function exactReviewDraftScope(key: ExactReviewDraftKey): string {
	const { file, point, bindingId, ref } = key;
	return reviewDigest([
		"pi-artefacts:native-review-draft:v1",
		file.path,
		file.dev,
		file.ino,
		file.birthtimeNs,
		point.sessionId,
		point.leafId,
		point.ancestryDigest,
		bindingId,
		ref.artefactId,
		ref.version,
	]);
}

export function exactReviewMutation(input: unknown): ExactReviewDraftMutation {
	return validateInput(() => {
		const fields = fixedDataFields(input, [["action", "input"]]);
		const action = fields.get("action");
		if (action === "save") {
			return { action, input: saveReviewInput(fields.get("input")) };
		}
		if (action === "discard") {
			return { action, input: discardReviewInput(fields.get("input")) };
		}
		throw new InputValidationError("Invalid private draft mutation");
	});
}

export function exactReviewMutationDigest(record: Omit<ExactReviewDraftRecord, "digest">): string {
	const { scope, operationId, generation, state } = record;
	const { status, revision } = state;
	const text = status === "saved" ? state.userComment : undefined;
	return reviewDigest([scope, operationId, generation, revision, status, text]);
}

export function decodeExactReviewDraft(value: unknown, scope: string): ExactReviewDraftRecord {
	const fields = fixedDataFields(value, [["schemaVersion", "scope", "operationId", "generation", "digest", "state"]]);
	const id = parseIdentifier("operation", fields.get("operationId"));
	const generation = parseIdentifier("generation", fields.get("generation"));
	if (fields.get("schemaVersion") !== 1 || fields.get("scope") !== scope || !id.ok || !generation.ok) {
		throw new InputValidationError("Invalid exact private draft record");
	}
	const checked = {
		schemaVersion: 1 as const,
		scope,
		operationId: id.value,
		generation: generation.value,
		state: decodeState(fields.get("state")),
	};
	const digest = exactReviewMutationDigest(checked);
	if (fields.get("digest") !== digest) {
		throw new InputValidationError("Private draft digest does not match the record");
	}
	return { ...checked, digest };
}

function decodeState(value: unknown): ExactReviewDraftState {
	const fields = fixedDataFields(value, [
		["revision", "status"],
		["revision", "status", "userComment"],
	]);
	const revision = fields.get("revision");
	const status = fields.get("status");
	if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
		throw new InputValidationError("Invalid private draft revision");
	}
	if (status === "empty" && !fields.has("userComment")) {
		return { status, revision };
	}
	if (status !== "saved") {
		throw new InputValidationError("Invalid private draft state");
	}
	return { status, revision, userComment: exactReviewComment(fields.get("userComment")) };
}

export function exactReviewComment(value: unknown): string {
	const userComment = reviewComment(value);
	for (const character of userComment) {
		const code = character.codePointAt(0) ?? 0;
		if ((code < 32 && code !== 10) || (code >= 127 && code <= 159)) {
			throw new InputValidationError("Terminal controls are not allowed in private draft text");
		}
	}
	return userComment;
}
