import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { BindingId, Generation, OperationId, VersionRef } from "../api/types.ts";
import { elementPinPoint } from "./annotation-resolution.ts";
import type { ElementPinPoint, SubmittedAnnotationAnchor } from "./annotation-resolution.ts";
import { fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import {
	discardReviewInput,
	ReviewConflictError,
	reviewDigest,
	reviewHash,
	reviewPlainComment,
	saveReviewInput,
} from "./review-journal.ts";
import type { DiscardReviewDraftInput, ReviewCommit, SaveReviewDraftInput } from "./review-journal.ts";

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

export type DraftTarget =
	| { readonly kind: "document" }
	| { readonly kind: "pin"; readonly point: ElementPinPoint }
	| { readonly kind: "quote"; readonly start: number; readonly end: number; readonly digest: string };

export type ExactReviewDraftState = { readonly revision: number } & (
	| { readonly status: "empty" }
	| { readonly status: "saved"; readonly userComment: string; readonly target: DraftTarget }
);

export type ExactReviewDraftMutation =
	| { readonly action: "save"; readonly input: SaveReviewDraftInput; readonly target?: DraftTarget }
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

function draftTarget(value: unknown): DraftTarget {
	const fields = fixedDataFields(value, [["kind"], ["kind", "point"], ["kind", "start", "end", "digest"]]);
	const kind = fields.get("kind");
	if (kind === "document" && fields.size === 1) {
		return { kind };
	}
	if (kind === "pin") {
		return { kind, point: elementPinPoint(fields.get("point")) };
	}
	if (kind !== "quote") {
		throw new InputValidationError("Invalid private draft target");
	}
	const start = fields.get("start");
	const end = fields.get("end");
	if (
		typeof start !== "number" ||
		typeof end !== "number" ||
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		end <= start
	) {
		throw new InputValidationError("Expected a non-empty range of UTF-16 offsets.");
	}
	return { kind, start: start === 0 ? 0 : start, end, digest: reviewHash(fields.get("digest")) };
}

export function exactReviewMutation(input: unknown): ExactReviewDraftMutation {
	return validateInput(() => {
		const fields = fixedDataFields(input, [
			["action", "input"],
			["action", "input", "target"],
		]);
		const action = fields.get("action");
		if (action === "save") {
			return {
				action,
				input: saveReviewInput(fields.get("input")),
				...(fields.has("target") ? { target: draftTarget(fields.get("target")) } : {}),
			};
		}
		if (action === "discard" && !fields.has("target")) {
			return { action, input: discardReviewInput(fields.get("input")) };
		}
		throw new InputValidationError("Invalid private draft mutation");
	});
}

export function prepareExactReviewDraft(scope: string, mutation: ExactReviewDraftMutation): ExactReviewDraftRecord {
	const { operationId, expectedRevision, expectedBindingGeneration } = mutation.input;
	const revision = expectedRevision + 1;
	const state: ExactReviewDraftState =
		mutation.action === "save"
			? {
					status: "saved",
					revision,
					userComment: mutation.input.userComment,
					target: mutation.target ?? { kind: "document" },
				}
			: { status: "empty", revision };
	const next = { schemaVersion: 1 as const, scope, operationId, generation: expectedBindingGeneration, state };
	return decodeExactReviewDraft({ ...next, digest: exactReviewMutationDigest(next) }, scope);
}

function matchesTarget(target: DraftTarget, anchor: SubmittedAnnotationAnchor): boolean {
	if (target.kind === "pin") {
		const { nodeId, position } = target.point;
		return (
			anchor.kind === "pin" &&
			nodeId === anchor.nodeId &&
			position.x === anchor.position.x &&
			position.y === anchor.position.y
		);
	}
	if (target.kind === "quote") {
		return (
			anchor.kind === "quote" &&
			target.start === anchor.start &&
			target.end === anchor.start + anchor.exact.length &&
			target.digest === reviewDigest(anchor.exact)
		);
	}
	return anchor.kind === "document";
}

export function consumeExactReviewDraft(
	draft: ExactReviewDraftRecord | undefined,
	expectedRevision: number,
	commit: ReviewCommit,
): ExactReviewDraftRecord {
	const { submitted, bindingGeneration, operation, ref } = commit;
	if (
		draft?.state.status !== "saved" ||
		draft.generation !== bindingGeneration ||
		draft.state.revision !== expectedRevision ||
		draft.state.userComment !== submitted.annotation.userComment ||
		!matchesTarget(draft.state.target, submitted.anchor)
	) {
		throw new ReviewConflictError("draft");
	}
	return prepareExactReviewDraft(draft.scope, {
		action: "discard",
		input: { ref, operationId: operation.operationId, expectedBindingGeneration: bindingGeneration, expectedRevision },
	});
}

export function exactReviewDraftChange(
	previous: ExactReviewDraftRecord | undefined,
	record: ExactReviewDraftRecord,
): "replace" | "replay" {
	if (previous?.operationId === record.operationId) {
		if (previous.digest !== record.digest) {
			throw new ReviewConflictError("operation");
		}
		return "replay";
	}
	if (record.state.revision !== (previous?.state.revision ?? 0) + 1) {
		throw new ReviewConflictError("revision");
	}
	return "replace";
}

export function exactReviewMutationDigest(record: Omit<ExactReviewDraftRecord, "digest">): string {
	const { scope, operationId, generation, state } = record;
	return reviewDigest([scope, operationId, generation, state]);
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
		["revision", "status", "userComment", "target"],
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
	return {
		status,
		revision,
		userComment: exactReviewComment(fields.get("userComment")),
		target: draftTarget(fields.get("target")),
	};
}

export function exactReviewComment(value: unknown): string {
	return reviewPlainComment(value);
}
