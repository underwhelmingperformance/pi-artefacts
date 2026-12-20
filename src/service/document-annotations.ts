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
import { submittedAnnotationAnchor } from "../domain/annotation-resolution.ts";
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
import type { ReplyPage } from "../storage/sqlite-reviews.ts";
import type { StoreRoot } from "../storage/store-root.ts";
import { deliverFeedback, feedbackRequest } from "./annotation-feedback.ts";
import type { ObserveFeedback, FeedbackResult } from "./annotation-feedback.ts";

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

export interface EarlierDocumentPin extends PinPlacement {
	readonly comment: string;
	readonly version: number;
}

export type EarlierDocumentPins = Page<EarlierDocumentPin>;

export interface OriginalDocumentPin {
	readonly snapshot: ReadSnapshot;
	readonly point: ElementPinPoint;
}

interface EarlierHistoryPosition {
	readonly throughVersion: number;
	readonly at?: ReviewJournalContinuation;
}

interface EarlierPinSource {
	readonly commitId: string;
	readonly pin: EarlierDocumentPin;
	readonly point: ElementPinPoint;
}

interface IssuedPin extends EarlierPinSource {
	readonly revision: number;
}

interface EarlierPinBatch {
	readonly pins: readonly EarlierPinSource[];
	readonly position?: EarlierHistoryPosition;
}

interface EarlierPinContinuation {
	readonly token: string;
	readonly head: ReviewHead;
	readonly position: EarlierHistoryPosition;
}

const earlierVersionLimit = 8;
const earlierPinLimit = 10;

type DocumentAnnotation = AnnotationSnapshot & {
	readonly feedback?: { readonly batchId: BatchId; readonly status: "pending" | "sent" };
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
		| "pinPlacements"
		| "savePinPlacement"
	>;
	readonly #retained: Pick<RetainedReferences, "run">;
	readonly #issuedPins = new WeakMap<EarlierDocumentPin, IssuedPin>();
	#earlierContinuation: EarlierPinContinuation | undefined;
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
			const annotation = feedback
				? {
						...saved,
						feedback: {
							batchId: feedback.batchId,
							status: feedback.entryId === undefined ? ("pending" as const) : ("sent" as const),
						},
					}
				: saved;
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

	async earlierPins(
		value: unknown,
		authority: AnnotationBindingAuthority,
		pinTargets: PinTargets,
		present?: (page: EarlierDocumentPins) => undefined,
	): Promise<EarlierDocumentPins> {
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
		const batch = await this.#earlierPinBatch(position, authority, target);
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
		const result: { value?: EarlierDocumentPins } = {};
		await useBinding((bindingScope) =>
			snapshot.run(bindingScope, (head, journalScope) => {
				requireCurrent();
				if (!sameHead(snapshot.head, head)) {
					throw new ReviewConflictError("revision");
				}
				return this.#retained.run(journalScope, async (_fence, fenceScope) => {
					await checkedPublishedReference(this.#root, ref, fenceScope);
					requireCurrent();
					const items = await this.#placedPins(batch.pins, fenceScope, pinTargets);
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

	async #placedPins(sources: readonly EarlierPinSource[], scope: LockScope, targets: PinTargets) {
		if (sources.length === 0) {
			return [];
		}
		const saved = await this.#journals.pinPlacements(
			this.#owner,
			scope,
			sources.map(({ commitId }) => commitId),
		);
		return sources.map((source) => {
			const choice = saved.get(source.commitId);
			let { match } = source.pin;
			if (choice !== undefined) {
				match = targets.has(choice.match.point.nodeId) ? choice.match : { kind: "missing" };
			}
			return this.#issuePin(source, match, choice?.revision ?? 0);
		});
	}

	#issuePin(source: EarlierPinSource, match: PinPlacement["match"], revision: number): EarlierDocumentPin {
		const pin = { ...source.pin, match };
		const item = structuredClone(pin);
		this.#issuedPins.set(item, { ...source, pin, revision });
		return item;
	}

	#issuedPin(pin: EarlierDocumentPin): IssuedPin {
		const issued = this.#issuedPins.get(pin);
		if (issued === undefined || !isDeepStrictEqual(issued.pin, pin)) {
			throw new ReviewConflictError("authority");
		}
		return issued;
	}

	async originalPin(pin: EarlierDocumentPin, authority: AnnotationBindingAuthority): Promise<OriginalDocumentPin> {
		authority.requireCurrent();
		const issued = this.#issuedPin(pin);
		const ref = { artefactId: this.#selection.key.ref.artefactId, version: issued.pin.version };
		await this.#checkSelection(authority);
		const snapshot = await new PublishedReads(this.#root).read({ ref }, authority.scope);
		await this.#checkSelection(authority);
		return { snapshot, point: structuredClone(issued.point) };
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

	async confirmEarlierPin(
		pin: EarlierDocumentPin,
		value: unknown,
		{ scope, requireCurrent, useBinding }: AnnotationBindingAuthority,
		pinTargets: PinTargets,
	): Promise<EarlierDocumentPin> {
		requireCurrent();
		const issued = this.#issuedPin(pin);
		const { ref } = this.#selection.key;
		const target = { ref, bindingGeneration: this.#selection.generation, pinTargets };
		const { match } = confirmPinPlacement(issued.pin, target, pinChoice(value));
		const change = {
			commitId: issued.commitId,
			sourceOwner: this.#ownerFor({ artefactId: ref.artefactId, version: issued.pin.version }),
			target: ref,
			expectedRevision: issued.revision,
			match,
		};
		const snapshot = await this.#journals.inspectDocumentHistoryHead(this.#owner, scope);
		const result: { value?: EarlierDocumentPin } = {};
		await useBinding((bindingScope) =>
			snapshot.run(bindingScope, (head, journalScope) =>
				this.#retained.run(journalScope, async (fence, fenceScope) => {
					requireCurrent();
					await checkedPublishedReference(this.#root, ref, fenceScope);
					await this.#retainReview(fence, head, requireCurrent);
					requireCurrent();
					const saved = await this.#journals.savePinPlacement(this.#owner, fenceScope, change, requireCurrent);
					result.value = this.#issuePin(issued, saved.match, saved.revision);
				}),
			),
		);
		requireCurrent();
		if (result.value === undefined) {
			throw new ReviewConflictError("authority");
		}
		return result.value;
	}

	async #earlierPinBatch(
		position: EarlierHistoryPosition,
		{ scope, requireCurrent, useBinding }: AnnotationBindingAuthority,
		target: PinDocument,
	): Promise<EarlierPinBatch> {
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
		return this.#scanEarlierPins(refs, position.at, [], earlierVersionLimit, { scope, requireCurrent }, target);
	}

	async #scanEarlierPins(
		refs: readonly VersionRef[],
		at: ReviewJournalContinuation | undefined,
		pins: readonly EarlierPinSource[],
		remaining: number,
		authority: AnnotationAuthority,
		target: PinDocument,
	): Promise<EarlierPinBatch> {
		const { scope, requireCurrent } = authority;
		const [ref, ...older] = refs;
		if (ref === undefined) {
			return { pins };
		}
		if (remaining === 0 || pins.length === earlierPinLimit) {
			return { pins, position: { throughVersion: ref.version } };
		}
		requireCurrent();
		const { records, next } = await this.#journals.inspectDocumentHistory(
			this.#ownerFor(ref),
			ref,
			scope,
			earlierPinLimit - pins.length,
			at,
		);
		const found = [
			...pins,
			...records.flatMap(({ id: commitId, value: { submitted } }) => {
				if (submitted.anchor.kind !== "pin") {
					return [];
				}
				const placement = placePin(submitted.annotation, submitted.anchor, target);
				return [
					{
						commitId,
						point: { nodeId: submitted.anchor.nodeId, position: submitted.anchor.position },
						pin: { ...placement, comment: submitted.annotation.userComment, version: ref.version },
					},
				];
			}),
		];
		if (next !== undefined) {
			return { pins: found, position: { throughVersion: ref.version, at: next } };
		}
		return this.#scanEarlierPins(older, undefined, found, remaining - 1, authority, target);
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

	feedback(value: unknown, authority: AnnotationBindingAuthority, observe: ObserveFeedback): Promise<FeedbackResult> {
		const request = feedbackRequest(value);
		const { key, generation } = this.#selection;
		return this.#withFeedback(authority, (journal) =>
			deliverFeedback(
				request,
				journal,
				{ ...key.point, ref: key.ref, bindingId: key.bindingId, bindingGeneration: generation },
				observe,
				authority.requireCurrent,
			),
		);
	}

	answer(
		operation: OperationKey,
		input: Pick<ReplyReceipt, "batchId" | "annotationId" | "text">,
		authority: AnnotationBindingAuthority,
		verify: (record: FeedbackRecord) => void,
	): Promise<ReplyReceipt> {
		return this.#withFeedback(authority, async (journal) => {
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
				verify(record);
			};
			validate();
			return journal.reply(
				{ operation, selection: record.selection, annotationId: input.annotationId, text: input.text },
				validate,
			);
		});
	}

	replies(
		id: AnnotationId,
		before: ReplyId | undefined,
		limit: number,
		authority: AnnotationBindingAuthority,
		present: (page: ReplyPage) => undefined,
	): Promise<ReplyPage> {
		return this.#withFeedback(authority, async (journal) => {
			const page = await journal.replies(id, before, limit);
			authority.requireCurrent();
			present(page);
			return page;
		});
	}

	async #withFeedback<Value extends object>(
		{ requireCurrent, useBinding }: AnnotationBindingAuthority,
		use: (journal: FeedbackJournal) => Promise<Value>,
	): Promise<Value> {
		requireCurrent();
		let result: Value | undefined = undefined;
		await useBinding(async (bindingScope) => {
			result = await this.#journals.withFeedback(this.#owner, bindingScope, (journal, journalScope) =>
				this.#retained.run(
					journalScope,
					async (_fence, fenceScope) => {
						await checkedPublishedReference(this.#root, this.#selection.key.ref, fenceScope);
						requireCurrent();
						return use(journal);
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
