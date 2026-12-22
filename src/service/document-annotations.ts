import { isDeepStrictEqual } from "node:util";

import { parseIdentifier } from "../api/identifiers.ts";
import type {
	AnnotationId,
	AnnotationSnapshot,
	BatchId,
	Generation,
	Page,
	ReadSnapshot,
	ReplyId,
	ReplyReceipt,
	VersionRef,
} from "../api/types.ts";
import { matchQuote, submittedAnnotationAnchor } from "../domain/annotation-resolution.ts";
import type { ElementPinPoint, OriginalPinAnchor, OriginalQuoteAnchor } from "../domain/annotation-resolution.ts";
import { exactReviewDraftScope } from "../domain/exact-review-draft.ts";
import type { ExactReviewDraftKey } from "../domain/exact-review-draft.ts";
import type { FeedbackRecord } from "../domain/feedback.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { confirmPinPlacement, pinChoice, placePin } from "../domain/pin-placement.ts";
import type { PinDocument, PinPlacement, PinTargets } from "../domain/pin-placement.ts";
import { sameReference } from "../domain/retained-reference.ts";
import {
	ReviewConflictError,
	reviewAnnotationId,
	reviewDigest,
	reviewPlainComment,
	reviewReadInput,
	reviewReceipt,
	submitReviewInput,
} from "../domain/review-journal.ts";
import type {
	ReviewCommit,
	ReviewHead,
	ReviewOperation,
	ReviewReceipt,
	ReviewSubmissionPoint,
	SubmitReviewInput,
} from "../domain/review-journal.ts";
import type { ReviewOwner } from "../domain/review-owner.ts";
import type { SavedPlacement } from "../domain/review-placement.ts";
import type { ReplyPage } from "../domain/review-reply.ts";
import { quoteAt, quoteRange } from "../domain/review-text.ts";
import type { QuoteRange } from "../domain/review-text.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import type { LockScope } from "../storage/kernel-lock.ts";
import { PublishedReads } from "../storage/published-reads.ts";
import { checkedPublishedReference } from "../storage/retained-reference-metadata.ts";
import type { ReferenceFence } from "../storage/retained-references.ts";
import { RetainedReferences } from "../storage/retained-references.ts";
import { ReviewJournals } from "../storage/review-journals.ts";
import type {
	CheckedDocumentJournal,
	FeedbackJournal,
	DocumentJournalSnapshot,
	ReviewJournalContinuation,
} from "../storage/review-journals.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { deliverFeedback, feedbackRequest } from "./annotation-feedback.ts";
import type { FeedbackObservation, FeedbackRequest, FeedbackDelivery } from "./annotation-feedback.ts";

interface DocumentAnnotationSelection {
	readonly canSaveDrafts: boolean;
	readonly key: ExactReviewDraftKey;
	readonly workspaceId: string;
	readonly generation: Generation;
}

interface AnnotationAuthority {
	readonly scope: LockScope;
	readonly requireCurrent: () => void;
}

export interface AnnotationBindingAuthority extends AnnotationAuthority {
	readonly useBinding: (use: (scope: LockScope) => Promise<void>) => Promise<void>;
}

type AnnotationTarget =
	| { readonly pin?: OriginalPinAnchor; readonly quote?: never }
	| { readonly pin?: never; readonly quote: OriginalQuoteAnchor };

export type SubmitDocumentAnnotationInput = SubmitReviewInput & {
	readonly userComment: string;
	readonly draftRevision?: number;
} & AnnotationTarget;

export type ReviseDocumentAnnotationInput = SubmitReviewInput & { readonly annotationId: AnnotationId } & (
		| { readonly action: "edit"; readonly userComment: string }
		| { readonly action: "delete" }
	);

type AnnotationInput = SubmitDocumentAnnotationInput | ReviseDocumentAnnotationInput;

function checkedRevision(value: unknown): ReviseDocumentAnnotationInput {
	return validateInput(() => {
		const base = ["operationId", "expectedRevision", "annotationId", "action"];
		const fields = fixedDataFields(value, [base, [...base, "userComment"]]);
		const id = parseIdentifier("annotation", fields.get("annotationId"));
		if (!id.ok) {
			throw new InputValidationError("Expected an annotation identifier.");
		}
		const identity = {
			...submitReviewInput({
				operationId: fields.get("operationId"),
				expectedRevision: fields.get("expectedRevision"),
			}),
			annotationId: id.value,
		};
		const action = fields.get("action");
		if (action === "edit" && fields.has("userComment")) {
			return { ...identity, action, userComment: reviewPlainComment(fields.get("userComment")) };
		}
		if (action === "delete" && !fields.has("userComment")) {
			return { ...identity, action };
		}
		throw new InputValidationError("Supply comment text only when editing an annotation.");
	});
}

function submissionTarget(fields: ReadonlyMap<string, unknown>): AnnotationTarget {
	if (fields.has("pin")) {
		const pin = submittedAnnotationAnchor(fields.get("pin"));
		if (pin.kind !== "pin") {
			throw new InputValidationError("Expected an original element pin.");
		}
		return { pin };
	}
	if (fields.has("quote")) {
		const quote = submittedAnnotationAnchor(fields.get("quote"));
		if (quote.kind !== "quote") {
			throw new InputValidationError("Expected an original text quote.");
		}
		return { quote };
	}
	return {};
}

function checkedSubmission(value: unknown): SubmitDocumentAnnotationInput {
	return validateInput(() => {
		const base = ["operationId", "expectedRevision", "userComment"];
		const shapes = [base, [...base, "draftRevision"]].flatMap((shape) => [
			shape,
			[...shape, "pin"],
			[...shape, "quote"],
		]);
		const fields = fixedDataFields(value, shapes);
		const draftRevision = fields.get("draftRevision");
		if (
			fields.has("draftRevision") &&
			(typeof draftRevision !== "number" || !Number.isSafeInteger(draftRevision) || draftRevision < 1)
		) {
			throw new InputValidationError("Expected a positive private draft revision.");
		}
		return {
			...submitReviewInput({
				operationId: fields.get("operationId"),
				expectedRevision: fields.get("expectedRevision"),
			}),
			userComment: reviewPlainComment(fields.get("userComment")),
			...(typeof draftRevision === "number" ? { draftRevision } : {}),
			...submissionTarget(fields),
		};
	});
}

function sameHead(left: ReviewHead, right: ReviewHead): boolean {
	return left.scope === right.scope && left.commit === right.commit && left.revision === right.revision;
}

interface InspectedSubmission {
	readonly input: AnnotationInput;
	readonly digest: string;
	readonly snapshot: DocumentJournalSnapshot;
	readonly operation: ReviewOperation | undefined;
}

type AnnotationOperationMode = "write" | "replay";

function requireReceipt({ receipt }: CheckedOperation): ReviewReceipt {
	if (receipt === undefined) {
		throw new ReviewConflictError("authority");
	}
	return receipt;
}

interface CheckedOperation {
	readonly receipt: ReviewReceipt | undefined;
}

interface AnnotationPageContinuations {
	readonly requested: ReviewJournalContinuation | undefined;
	readonly next: ReviewJournalContinuation | undefined;
}

type EarlierMatch =
	| PinPlacement["match"]
	| { readonly kind: "document" }
	| { readonly kind: "quote"; readonly anchor: OriginalQuoteAnchor; readonly confirmed?: QuoteRange };

interface AnnotationFeedback {
	readonly batchId: BatchId;
	readonly status: "pending" | "sent";
}

function annotationFeedback(record: { readonly batchId: BatchId; readonly entryId?: string }): AnnotationFeedback {
	return { batchId: record.batchId, status: record.entryId === undefined ? "pending" : "sent" };
}

export interface EarlierAnnotation extends Omit<PinPlacement, "match"> {
	readonly match: EarlierMatch;
	readonly feedback?: AnnotationFeedback;
	readonly comment: string;
	readonly version: number;
}

export type EarlierAnnotations = Page<EarlierAnnotation>;

type OriginalTarget =
	| { readonly point: ElementPinPoint }
	| { readonly quote: OriginalQuoteAnchor }
	| { readonly document: true };
export type OriginalAnnotation = { readonly snapshot: ReadSnapshot } & OriginalTarget;

interface EarlierHistoryPosition {
	readonly throughVersion: number;
	readonly at?: ReviewJournalContinuation;
}

interface EarlierSource {
	readonly commitId: string;
	readonly annotation: EarlierAnnotation;
	readonly original: OriginalTarget;
}

interface IssuedAnnotation extends EarlierSource {
	readonly revision: number;
}

interface EarlierBatch {
	readonly comments: readonly EarlierSource[];
	readonly position?: EarlierHistoryPosition;
}

interface EarlierContinuation {
	readonly token: string;
	readonly head: ReviewHead;
	readonly position: EarlierHistoryPosition;
}

const earlierVersionLimit = 8;
const earlierCommentLimit = 10;

type DocumentAnnotation = AnnotationSnapshot & {
	readonly feedback?: AnnotationFeedback;
} & (
		| { readonly kind: "document"; readonly pin?: never; readonly quote?: never }
		| { readonly kind: "pin"; readonly pin: OriginalPinAnchor; readonly quote?: never }
		| { readonly kind: "quote"; readonly pin?: never; readonly quote: OriginalQuoteAnchor }
	);

export interface DocumentAnnotationPage extends Page<DocumentAnnotation> {
	readonly revision: number;
}

export class DocumentAnnotationCursorError extends Error {
	override readonly name = "DocumentAnnotationCursorError";

	constructor() {
		super("The annotation page continuation is no longer available");
	}
}

export class DocumentAnnotationSubmissionUnverifiedError extends Error {
	override readonly name = "DocumentAnnotationSubmissionUnverifiedError";

	constructor() {
		super("The annotation submission could not be verified against the current journal head");
	}
}

export class DocumentAnnotations {
	readonly #root: StoreRoot;
	readonly #owner: ReviewOwner;
	readonly #selection: DocumentAnnotationSelection;
	readonly #submissionPoint: ReviewSubmissionPoint;
	readonly #journals: Pick<
		ReviewJournals,
		| "inspectDocumentOperation"
		| "inspectDocumentPage"
		| "withFeedback"
		| "inspectDocumentHistory"
		| "inspectDocumentHistoryHead"
		| "placements"
		| "savePlacement"
	>;
	readonly #retained: Pick<RetainedReferences, "run">;
	readonly #issuedAnnotations = new WeakMap<EarlierAnnotation, IssuedAnnotation>();
	#earlierContinuation: EarlierContinuation | undefined;
	#continuations: AnnotationPageContinuations | undefined;

	constructor(
		root: StoreRoot,
		selection: DocumentAnnotationSelection,
		journals = new ReviewJournals(root),
		retained = new RetainedReferences(root),
	) {
		this.#root = root;
		this.#selection = selection;
		this.#journals = journals;
		this.#retained = retained;
		const { leafId, ancestryDigest } = selection.key.point;
		this.#submissionPoint = { leafDigest: reviewDigest(["pi-artefacts:annotation-leaf:v1", leafId]), ancestryDigest };
		this.#owner = this.#ownerFor(selection.key.ref);
	}

	#ownerFor(ref: VersionRef): ReviewOwner {
		const { key, workspaceId } = this.#selection;
		return {
			sessionId: reviewDigest(["pi-artefacts:annotation-session:v1", key.point.sessionId]),
			workspaceId: reviewDigest(["pi-artefacts:annotation-workspace:v1", workspaceId]),
			bindingId: key.bindingId,
			branchId: reviewDigest([
				"pi-artefacts:document-annotations:v1",
				key.file.path,
				key.file.dev,
				key.file.ino,
				key.file.birthtimeNs,
				ref.artefactId,
				ref.version,
			]),
		};
	}

	async page(
		value: unknown,
		{ scope, requireCurrent, useBinding }: AnnotationBindingAuthority,
		present?: (page: DocumentAnnotationPage) => undefined,
	): Promise<DocumentAnnotationPage> {
		const fields = fixedDataFields(value, [[], ["limit"], ["cursor"], ["limit", "cursor"]]);
		const { ref } = this.#selection.key;
		const { limit, cursor } = reviewReadInput({ ...Object.fromEntries(fields), ref });
		requireCurrent();
		const requested = this.#findContinuation(cursor);
		const { snapshot, page } = await this.#journals.inspectDocumentPage(this.#owner, scope, {
			limit,
			continuation: requested,
		});
		const items = page.items.map(({ annotation: saved, anchor, feedback }): DocumentAnnotation => {
			const annotation = feedback ? { ...saved, feedback: annotationFeedback(feedback) } : saved;
			if (!sameReference(annotation.ref, ref)) {
				throw new ReviewConflictError("authority");
			}
			if (anchor.kind === "pin") {
				return { ...annotation, kind: anchor.kind, pin: anchor };
			}
			if (anchor.kind === "quote") {
				return { ...annotation, kind: anchor.kind, quote: anchor };
			}
			return { ...annotation, kind: anchor.kind };
		});
		const result = {
			items,
			revision: snapshot.head.revision,
			...(page.next === undefined ? {} : { nextCursor: page.next.token }),
		};
		let admitted = false;
		await useBinding((bindingScope) =>
			snapshot.run(bindingScope, (journal, journalScope) => {
				requireCurrent();
				if (!sameHead(snapshot.head, journal.head)) {
					throw new ReviewConflictError("revision");
				}
				return this.#retained.run(journalScope, async (_fence, fenceScope) => {
					await checkedPublishedReference(this.#root, ref, fenceScope);
					requireCurrent();
					this.#continuations = { requested, next: page.next };
					present?.(result);
					admitted = true;
				});
			}),
		);
		requireCurrent();
		if (!admitted) {
			throw new ReviewConflictError("authority");
		}
		return result;
	}

	async earlierAnnotations(
		value: unknown,
		authority: AnnotationBindingAuthority,
		pinTargets: PinTargets,
		present?: (page: EarlierAnnotations) => undefined,
	): Promise<EarlierAnnotations> {
		const fields = fixedDataFields(value, [[], ["cursor"]]);
		const cursor = fields.get("cursor");
		const { scope, requireCurrent, useBinding } = authority;
		requireCurrent();
		const continuation = fields.has("cursor") ? this.#earlierContinuation : undefined;
		if (fields.has("cursor") && (continuation === undefined || continuation.token !== cursor)) {
			throw new DocumentAnnotationCursorError();
		}
		const { ref } = this.#selection.key;
		const position = continuation?.position ?? { throughVersion: ref.version - 1 };
		const target = { ref, bindingGeneration: this.#selection.generation, pinTargets };
		const batch = await this.#earlierBatch(position, authority, target);
		const snapshot = await this.#journals.inspectDocumentHistoryHead(this.#owner, scope);
		if (continuation !== undefined && !sameHead(continuation.head, snapshot.head)) {
			throw new ReviewConflictError("revision");
		}
		const next =
			batch.position === undefined
				? undefined
				: {
						token: reviewDigest([
							this.#owner,
							this.#submissionPoint,
							this.#selection.generation,
							snapshot.head,
							batch.position,
						]),
						head: snapshot.head,
						position: batch.position,
					};
		const result: { value?: EarlierAnnotations } = {};
		await useBinding((bindingScope) =>
			snapshot.run(bindingScope, (head, journalScope) => {
				requireCurrent();
				if (!sameHead(snapshot.head, head)) {
					throw new ReviewConflictError("revision");
				}
				return this.#retained.run(journalScope, async (_fence, fenceScope) => {
					await checkedPublishedReference(this.#root, ref, fenceScope);
					requireCurrent();
					const items = await this.#placedComments(batch.comments, fenceScope, pinTargets);
					requireCurrent();
					result.value = { items, ...(next === undefined ? {} : { nextCursor: next.token }) };
					this.#earlierContinuation = next;
					present?.(result.value);
				});
			}),
		);
		requireCurrent();
		if (result.value === undefined) {
			throw new ReviewConflictError("authority");
		}
		return result.value;
	}

	async #placedComments(sources: readonly EarlierSource[], scope: LockScope, targets: PinTargets) {
		if (sources.length === 0) {
			return [];
		}
		const saved = await this.#journals.placements(
			this.#owner,
			scope,
			sources.map(({ commitId }) => commitId),
		);
		return sources.map((source) => {
			const choice = saved.get(source.commitId);
			let { match } = source.annotation;
			if (choice?.match.kind === "quote") {
				if (match.kind !== "quote") {
					throw new ReviewConflictError("revision");
				}
				match = { ...match, confirmed: choice.match.range };
			}
			if (choice?.match.kind === "confirmed") {
				if (match.kind === "document" || match.kind === "quote") {
					throw new ReviewConflictError("revision");
				}
				match = targets.has(choice.match.point.nodeId) ? choice.match : { kind: "missing" };
			}
			return this.#issueAnnotation(source, match, choice?.revision ?? 0);
		});
	}

	#issueAnnotation(source: EarlierSource, match: EarlierMatch, revision: number): EarlierAnnotation {
		const pin = { ...source.annotation, match };
		const item = structuredClone(pin);
		this.#issuedAnnotations.set(item, { ...source, annotation: pin, revision });
		return item;
	}

	#issuedAnnotation(pin: EarlierAnnotation): IssuedAnnotation {
		const issued = this.#issuedAnnotations.get(pin);
		if (issued === undefined || !isDeepStrictEqual(issued.annotation, pin)) {
			throw new ReviewConflictError("authority");
		}
		return issued;
	}

	async originalAnnotation(pin: EarlierAnnotation, authority: AnnotationBindingAuthority): Promise<OriginalAnnotation> {
		authority.requireCurrent();
		const issued = this.#issuedAnnotation(pin);
		const ref = { artefactId: this.#selection.key.ref.artefactId, version: issued.annotation.version };
		await this.#checkSelection(authority);
		const snapshot = await new PublishedReads(this.#root).read({ ref }, authority.scope);
		await this.#checkSelection(authority);
		return { snapshot, ...structuredClone(issued.original) };
	}

	async #checkSelection({ useBinding, requireCurrent }: AnnotationBindingAuthority): Promise<void> {
		let admitted = false;
		await useBinding((scope) =>
			this.#retained.run(scope, async (_fence, fenceScope) => {
				requireCurrent();
				await checkedPublishedReference(this.#root, this.#selection.key.ref, fenceScope);
				admitted = true;
			}),
		);
		requireCurrent();
		if (!admitted) {
			throw new ReviewConflictError("authority");
		}
	}

	confirmEarlierQuote(
		item: EarlierAnnotation,
		value: unknown,
		authority: AnnotationBindingAuthority,
		text: string,
	): Promise<EarlierAnnotation> {
		return this.#savePlacement(item, authority, ({ match, resolvedAgainst }) => {
			if (match.kind !== "quote") {
				throw new InputValidationError("Choose a quotation to move.");
			}
			const fields = fixedDataFields(value, [["source", "range", "digest"]]);
			const source = fields.get("source");
			const range = quoteRange(fields.get("range"));
			const passage = quoteAt(text, range);
			if (
				!passage ||
				(source !== "manual" && source !== "candidate") ||
				reviewDigest(passage.exact) !== fields.get("digest")
			) {
				throw new InputValidationError("Select a passage in the current preview.");
			}
			if (source === "candidate") {
				const located = matchQuote(match.anchor, { ref: resolvedAgainst, text, elements: [] });
				if (match.confirmed || located.kind !== "ambiguous" || !located.candidates.has(range)) {
					throw new InputValidationError("Choose a matching passage in the current preview.");
				}
			}
			return { kind: "quote", source, range };
		});
	}

	confirmEarlierPin(
		pin: EarlierAnnotation,
		value: unknown,
		authority: AnnotationBindingAuthority,
		pinTargets: PinTargets,
	): Promise<EarlierAnnotation> {
		return this.#savePlacement(pin, authority, (annotation) => {
			const { ref } = this.#selection.key;
			const target = { ref, bindingGeneration: this.#selection.generation, pinTargets };
			const previous = annotation.match;
			if (previous.kind === "quote" || previous.kind === "document") {
				throw new InputValidationError("Choose an element pin to move.");
			}
			const { match } = confirmPinPlacement({ ...annotation, match: previous }, target, pinChoice(value));
			return match;
		});
	}

	async #savePlacement(
		item: EarlierAnnotation,
		{ scope, requireCurrent, useBinding }: AnnotationBindingAuthority,
		choose: (annotation: EarlierAnnotation) => SavedPlacement["match"],
	): Promise<EarlierAnnotation> {
		requireCurrent();
		const issued = this.#issuedAnnotation(item);
		const match = choose(issued.annotation);
		const { ref } = this.#selection.key;
		const change = {
			commitId: issued.commitId,
			sourceOwner: this.#ownerFor({ artefactId: ref.artefactId, version: issued.annotation.version }),
			target: ref,
			expectedRevision: issued.revision,
			match,
		};
		const snapshot = await this.#journals.inspectDocumentHistoryHead(this.#owner, scope);
		const result: { value?: EarlierAnnotation } = {};
		await useBinding((bindingScope) =>
			snapshot.run(bindingScope, (head, journalScope) =>
				this.#retained.run(journalScope, async (fence, fenceScope) => {
					requireCurrent();
					await checkedPublishedReference(this.#root, ref, fenceScope);
					await this.#retainReview(fence, head, requireCurrent);
					requireCurrent();
					const saved = await this.#journals.savePlacement(this.#owner, fenceScope, change, requireCurrent);
					const previous = issued.annotation.match;
					if (saved.match.kind === "quote" && previous.kind === "quote") {
						result.value = this.#issueAnnotation(issued, { ...previous, confirmed: saved.match.range }, saved.revision);
						return;
					}
					if (saved.match.kind !== "confirmed" || match.kind !== "confirmed") {
						throw new ReviewConflictError("revision");
					}
					result.value = this.#issueAnnotation(issued, saved.match, saved.revision);
				}),
			),
		);
		requireCurrent();
		if (result.value === undefined) {
			throw new ReviewConflictError("authority");
		}
		return result.value;
	}

	async #earlierBatch(
		position: EarlierHistoryPosition,
		{ scope, requireCurrent, useBinding }: AnnotationBindingAuthority,
		target: PinDocument,
	): Promise<EarlierBatch> {
		const history: { refs?: readonly VersionRef[] } = {};
		await useBinding((bindingScope) =>
			this.#retained.run(bindingScope, async (_fence, fenceScope) => {
				const { ref } = target;
				await checkedPublishedReference(this.#root, ref, fenceScope);
				requireCurrent();
				history.refs = await this.#root
					.publications(fenceScope)
					.earlierReferences(ref.artefactId, position.throughVersion, earlierVersionLimit + 1);
				requireCurrent();
			}),
		);
		const { refs } = history;
		if (refs === undefined) {
			throw new ReviewConflictError("authority");
		}
		if (position.at !== undefined && refs[0]?.version !== position.throughVersion) {
			throw new DocumentAnnotationCursorError();
		}
		return this.#scanEarlierComments(refs, position.at, [], earlierVersionLimit, { scope, requireCurrent }, target);
	}

	async #scanEarlierComments(
		refs: readonly VersionRef[],
		at: ReviewJournalContinuation | undefined,
		comments: readonly EarlierSource[],
		remaining: number,
		authority: AnnotationAuthority,
		target: PinDocument,
	): Promise<EarlierBatch> {
		const { scope, requireCurrent } = authority;
		const [ref, ...older] = refs;
		if (ref === undefined) {
			return { comments };
		}
		if (remaining === 0 || comments.length === earlierCommentLimit) {
			return { comments, position: { throughVersion: ref.version } };
		}
		requireCurrent();
		const { records, next } = await this.#journals.inspectDocumentHistory(
			this.#ownerFor(ref),
			ref,
			scope,
			earlierCommentLimit - comments.length,
			at,
		);
		const found = [
			...comments,
			...records.map(({ id: commitId, value: { submitted }, feedback }): EarlierSource => {
				const { anchor, annotation } = submitted;
				const summary = {
					annotationId: annotation.id,
					resolvedAgainst: target.ref,
					bindingGeneration: this.#selection.generation,
					comment: annotation.userComment,
					version: ref.version,
					...(feedback ? { feedback: annotationFeedback(feedback) } : {}),
				};
				switch (anchor.kind) {
					case "document": {
						return { commitId, original: { document: true }, annotation: { ...summary, match: anchor } };
					}
					case "quote": {
						return {
							commitId,
							original: { quote: anchor },
							annotation: { ...summary, match: { kind: "quote", anchor } },
						};
					}
					case "pin": {
						return {
							commitId,
							original: { point: { nodeId: anchor.nodeId, position: anchor.position } },
							annotation: { ...summary, match: placePin(annotation, anchor, target).match },
						};
					}
					default: {
						return anchor satisfies never;
					}
				}
			}),
		];
		if (next !== undefined) {
			return { comments: found, position: { throughVersion: ref.version, at: next } };
		}
		return this.#scanEarlierComments(older, undefined, found, remaining - 1, authority, target);
	}

	#findContinuation(cursor: string | undefined): ReviewJournalContinuation | undefined {
		if (cursor === undefined) {
			return undefined;
		}
		const { next, requested } = this.#continuations ?? {};
		const issued = [next, requested].find((candidate) => candidate?.token === cursor);
		if (issued === undefined) {
			throw new DocumentAnnotationCursorError();
		}
		return issued;
	}

	#commit(journal: CheckedDocumentJournal, input: SubmitDocumentAnnotationInput, digest: string): ReviewCommit {
		const { key, generation } = this.#selection;
		const { ref } = key;
		const { operationId, userComment } = input;
		const id = reviewAnnotationId(journal.head.scope, operationId);
		const anchor = input.pin ?? input.quote ?? { kind: "document" };
		return {
			schemaVersion: 1,
			scope: journal.head.scope,
			...(journal.head.commit === undefined ? {} : { previous: journal.head.commit }),
			operation: { action: "submit", digest, annotationId: id, operationId, revision: journal.head.revision + 1 },
			ref,
			bindingGeneration: generation,
			submitted: {
				bindingGeneration: generation,
				anchor,
				submissionPoint: this.#submissionPoint,
				annotation: { id, ref, kind: anchor.kind, userComment, submittedFrom: "trusted-shell" },
			},
		};
	}

	feedback(
		value: unknown,
		authority: AnnotationBindingAuthority,
		observe: (record: FeedbackRecord, action: FeedbackRequest["action"], title: string) => Promise<FeedbackObservation>,
	): Promise<FeedbackDelivery> {
		const request = feedbackRequest(value);
		const { key, generation } = this.#selection;
		return this.#withFeedback(authority, (journal, title) =>
			deliverFeedback(
				request,
				journal,
				{ ...key.point, ref: key.ref, bindingId: key.bindingId, bindingGeneration: generation },
				(record, action) => observe(record, action, title),
				authority.requireCurrent,
			),
		);
	}

	answer(
		operation: OperationKey,
		input: Pick<ReplyReceipt, "batchId" | "annotationId" | "text">,
		authority: AnnotationBindingAuthority,
		verify: (record: FeedbackRecord, title: string) => void,
	): Promise<ReplyReceipt> {
		return this.#withFeedback(authority, async (journal, title) => {
			const record = await journal.get(input.batchId);
			if (
				!record ||
				record.entryId === undefined ||
				record.selection.bindingGeneration !== this.#selection.generation ||
				record.selection.bindingId !== this.#selection.key.bindingId ||
				!sameReference(record.selection.ref, this.#selection.key.ref) ||
				!record.selection.annotationIds.includes(input.annotationId)
			) {
				throw new ReviewConflictError("authority");
			}
			const validate = () => {
				authority.requireCurrent();
				verify(record, title);
			};
			validate();
			return journal.reply(
				{
					operation,
					selection: record.selection,
					entryId: record.entryId,
					annotationId: input.annotationId,
					text: input.text,
				},
				validate,
			);
		});
	}

	replies(
		source: AnnotationId | EarlierAnnotation,
		before: ReplyId | undefined,
		limit: number,
		authority: AnnotationBindingAuthority,
		present: (page: ReplyPage) => undefined,
	): Promise<ReplyPage> {
		const { id, ref } = this.#replyTarget(source);
		return this.#withFeedback(
			authority,
			async (journal) => {
				const page = await journal.replies(id, before, limit);
				authority.requireCurrent();
				present(page);
				return page;
			},
			ref,
		);
	}

	#replyTarget(source: AnnotationId | EarlierAnnotation) {
		const { ref } = this.#selection.key;
		if (typeof source === "string") {
			return { id: source, ref };
		}
		const { annotation } = this.#issuedAnnotation(source);
		if (annotation.feedback?.status !== "sent") {
			throw new ReviewConflictError("authority");
		}
		return { id: annotation.annotationId, ref: { artefactId: ref.artefactId, version: annotation.version } };
	}

	async #withFeedback<Value extends object>(
		{ requireCurrent, useBinding }: AnnotationBindingAuthority,
		use: (journal: FeedbackJournal, title: string) => Promise<Value>,
		ref = this.#selection.key.ref,
	): Promise<Value> {
		requireCurrent();
		let result: Value | undefined = undefined;
		await useBinding(async (bindingScope) => {
			result = await this.#journals.withFeedback(this.#ownerFor(ref), bindingScope, (journal, journalScope) =>
				this.#retained.run(
					journalScope,
					async (_fence, fenceScope) => {
						if (!sameReference(ref, this.#selection.key.ref)) {
							await checkedPublishedReference(this.#root, this.#selection.key.ref, fenceScope);
						}
						const { title } = await checkedPublishedReference(this.#root, ref, fenceScope);
						requireCurrent();
						return use(journal, title);
					},
					{ existingOnly: true },
				),
			);
		});
		if (result === undefined) {
			throw new ReviewConflictError("authority");
		}
		return result;
	}

	async submit(value: unknown, authority: AnnotationBindingAuthority): Promise<ReviewReceipt> {
		return requireReceipt(await this.#checkOperation(checkedSubmission(value), authority, "write"));
	}

	async revise(value: unknown, authority: AnnotationBindingAuthority): Promise<ReviewReceipt> {
		return requireReceipt(await this.#checkOperation(checkedRevision(value), authority, "write"));
	}

	async replayRevision(value: unknown, authority: AnnotationBindingAuthority): Promise<ReviewReceipt | undefined> {
		const { receipt } = await this.#checkOperation(checkedRevision(value), authority, "replay");
		return receipt;
	}

	async replay(value: unknown, authority: AnnotationBindingAuthority): Promise<ReviewReceipt | undefined> {
		const { receipt } = await this.#checkOperation(checkedSubmission(value), authority, "replay");
		return receipt;
	}

	async #checkOperation(
		input: AnnotationInput,
		authority: AnnotationBindingAuthority,
		mode: AnnotationOperationMode,
	): Promise<CheckedOperation> {
		if ("draftRevision" in input && input.draftRevision !== undefined && !this.#selection.canSaveDrafts) {
			throw new ReviewConflictError("authority");
		}
		const checked =
			(await this.#checkAtHead(input, authority, mode)) ?? (await this.#checkAtHead(input, authority, mode));
		if (checked === undefined) {
			throw new DocumentAnnotationSubmissionUnverifiedError();
		}
		return checked;
	}

	async #checkAtHead(
		input: AnnotationInput,
		{ scope, requireCurrent, useBinding }: AnnotationBindingAuthority,
		mode: AnnotationOperationMode,
	): Promise<CheckedOperation | undefined> {
		const { key, generation } = this.#selection;
		requireCurrent();
		const { snapshot, operation } = await this.#journals.inspectDocumentOperation(this.#owner, scope, {
			ref: key.ref,
			operationId: input.operationId,
			existingOnly: mode === "replay",
		});
		const digest = reviewDigest([snapshot.head.scope, generation, this.#submissionPoint, input]);
		const inspected = { input, digest, snapshot, operation };
		const result: { checked?: CheckedOperation; headChanged?: true } = {};
		try {
			await useBinding(async (bindingScope) => {
				const admitted = await this.#admitOperation(
					inspected,
					{ scope: bindingScope, requireCurrent },
					mode,
					(checked) => {
						result.checked = checked;
					},
				);
				if (!admitted) {
					result.headChanged = true;
				}
			});
		} catch (error) {
			if (mode === "replay" || result.checked?.receipt === undefined) {
				throw error;
			}
		}
		if (mode === "replay") {
			requireCurrent();
		}
		if (result.headChanged) {
			return undefined;
		}
		if (result.checked === undefined) {
			throw new ReviewConflictError("authority");
		}
		return result.checked;
	}

	#admitOperation(
		{ input, digest, snapshot, operation }: InspectedSubmission,
		{ scope, requireCurrent }: AnnotationAuthority,
		mode: AnnotationOperationMode,
		checked: (result: CheckedOperation) => void,
	): Promise<boolean> {
		const { ref } = this.#selection.key;
		const { head } = snapshot;
		return snapshot.run(scope, async (journal, journalScope) => {
			requireCurrent();
			if (!sameHead(head, journal.head)) {
				return false;
			}
			await this.#retained.run(
				journalScope,
				async (fence, fenceScope) => {
					await checkedPublishedReference(this.#root, ref, fenceScope);
					requireCurrent();
					if (operation !== undefined) {
						if (operation.digest !== digest) {
							throw new ReviewConflictError("operation");
						}
						checked({ receipt: reviewReceipt(operation) });
						return;
					}
					if (mode === "replay") {
						checked({ receipt: undefined });
						return;
					}
					if (input.expectedRevision !== head.revision) {
						throw new ReviewConflictError("revision");
					}
					if ("action" in input) {
						const revised = await journal.revise(
							{
								...input,
								ref,
								scopeId: head.scope,
								bindingGeneration: this.#selection.generation,
								digest,
							},
							requireCurrent,
						);
						checked({ receipt: reviewReceipt(revised) });
						return;
					}
					const next = this.#commit(journal, input, digest);
					const savedDraft =
						input.draftRevision === undefined
							? undefined
							: {
									scope: exactReviewDraftScope(this.#selection.key),
									revision: input.draftRevision,
								};
					await this.#retainReview(fence, head, requireCurrent);
					requireCurrent();
					await journal.append(
						next,
						requireCurrent,
						() => {
							checked({ receipt: reviewReceipt(next.operation) });
						},
						savedDraft,
					);
				},
				{ existingOnly: mode === "replay" },
			);
			return true;
		});
	}

	#retainReview(fence: ReferenceFence, head: ReviewHead, requireCurrent: () => void) {
		const { ref } = this.#selection.key;
		return fence.retainPublished(
			{
				id: `review-composition:${head.scope}:${ref.artefactId}:${ref.version}`,
				owner: { kind: "review-composition", ...this.#owner },
				ref,
			},
			requireCurrent,
		);
	}
}
