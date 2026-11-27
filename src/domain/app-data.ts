import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactId, OperationId } from "../api/types.ts";
import { appDataOperationId } from "./app-data-selection.ts";
import {
	arrayValues,
	dataFields,
	fixedDataFields,
	InputLimitError,
	InputValidationError,
	requireWellFormedText,
} from "./input-errors.ts";

type AppDataJson = null | boolean | number | string | readonly AppDataJson[] | { readonly [key: string]: AppDataJson };
export type AppDataAction = "create" | "update" | "delete";

export const APP_DATA_LIMITS = Object.freeze({
	records: 128,
	keyLength: 64,
	inputBytes: 16 * 1024,
	depth: 12,
	nodes: 1024,
	stringBytes: 8 * 1024,
	stateBytes: 256 * 1024,
	pageItems: 16,
	pageBytes: 32 * 1024,
	cursorBytes: 256,
});

export class AppDataConflictError extends Error {
	override readonly name = "AppDataConflictError";
	readonly kind: "operation" | "record" | "incarnation" | "cursor" | "state";
	constructor(kind: AppDataConflictError["kind"]) {
		super("Application data precondition no longer matches");
		this.kind = kind;
	}
}

export class AppDataQuotaError extends Error {
	override readonly name = "AppDataQuotaError";
	readonly kind: "records" | "state-bytes";
	readonly maximum: number;
	constructor(kind: AppDataQuotaError["kind"], maximum: number) {
		super("Application data capacity is full");
		this.kind = kind;
		this.maximum = maximum;
	}
}

export interface AppDataDocument {
	readonly key: string;
	readonly revision: number;
	readonly value: AppDataJson;
}

export interface AppDataGet {
	readonly incarnation?: string;
	readonly document?: AppDataDocument;
}

export interface AppDataPage {
	readonly incarnation?: string;
	readonly revision: number;
	readonly items: readonly AppDataDocument[];
	readonly nextCursor?: string;
}

export interface AppDataReceipt {
	readonly action: AppDataAction;
	readonly key: string;
	readonly incarnation: string;
	readonly revision: number;
}

interface MutationFields {
	readonly key: string;
	readonly operationId: OperationId;
}

export type AppDataMutation = MutationFields &
	(
		| { readonly action: "create"; readonly incarnation: string | undefined; readonly value: AppDataJson }
		| {
				readonly action: "update";
				readonly incarnation: string;
				readonly revision: number;
				readonly value: AppDataJson;
		  }
		| { readonly action: "delete"; readonly incarnation: string; readonly revision: number }
	);

interface ReceiptEntry {
	readonly operation: string;
	readonly digest: string;
	readonly action: AppDataAction;
	readonly key: string;
}

interface AppDataOwner {
	readonly storageId: string;
	readonly artefactId: ArtefactId;
}

interface AppDataEpoch {
	readonly incarnation: string;
	readonly documents: readonly AppDataDocument[];
	// Each retained receipt occupies its original revision (one-based) in this incarnation.
	readonly receipts: readonly ReceiptEntry[];
}

export type ActiveAppData = AppDataOwner & AppDataEpoch;

export interface AppDataRemovalOperation {
	readonly operationId: OperationId;
	readonly authority: string;
}

export interface AppDataRemovalReceipt {
	readonly operationId: OperationId;
	readonly incarnation: string;
	readonly revision: number;
	readonly documentCount: number;
}

interface RetiredAppDataEpoch extends Pick<AppDataEpoch, "incarnation" | "receipts"> {
	readonly removal: AppDataRemovalOperation & { readonly stateDigest: string };
}

interface AppDataStateWithRemovals extends AppDataOwner {
	readonly schemaVersion: 2;
	readonly retired: readonly RetiredAppDataEpoch[];
	readonly active?: AppDataEpoch;
}

export type AppDataState = (ActiveAppData & { readonly schemaVersion: 1 }) | AppDataStateWithRemovals;

type AppDataStateEvidence =
	| { readonly schemaVersion: 1 }
	| (Pick<AppDataStateWithRemovals, "schemaVersion" | "retired"> & { readonly active?: unknown });

export interface AppDataStateDecoder {
	readonly evidence: AppDataStateEvidence;
	readonly decode: () => AppDataState;
}

export function activeAppData(state: AppDataState | undefined): ActiveAppData | undefined {
	if (state?.schemaVersion !== 2) {
		return state;
	}
	const { storageId, artefactId, active } = state;
	return active === undefined ? undefined : { storageId, artefactId, ...active };
}

function bounded(actual: number, maximum: number, kind: ConstructorParameters<typeof InputLimitError>[0]): void {
	if (actual > maximum) {
		throw new InputLimitError(kind, maximum, actual);
	}
}

function detachedJson(value: unknown): AppDataJson {
	let nodes = 0;
	let bytes = 0;
	const ancestors = new Set<object>();
	const inspectText = (text: string): void => {
		bounded(bytes + text.length, APP_DATA_LIMITS.stringBytes, "canonicalStringBytes");
		bytes += Buffer.byteLength(requireWellFormedText(text), "utf8");
		bounded(bytes, APP_DATA_LIMITS.stringBytes, "canonicalStringBytes");
	};
	const visit = (current: unknown, depth: number): AppDataJson => {
		bounded(depth, APP_DATA_LIMITS.depth, "canonicalDepth");
		nodes += 1;
		bounded(nodes, APP_DATA_LIMITS.nodes, "canonicalNodes");
		if (typeof current === "string") {
			inspectText(current);
			return current;
		}
		if (current === null || typeof current === "boolean") {
			return current;
		}
		if (typeof current === "number" && Number.isFinite(current)) {
			return current === 0 ? 0 : current;
		}
		if (typeof current !== "object" || ancestors.has(current)) {
			throw new InputValidationError("Application data must be acyclic JSON");
		}
		ancestors.add(current);
		try {
			if (Array.isArray(current)) {
				return arrayValues(current, Number.MAX_SAFE_INTEGER, (length) => {
					bounded(nodes + length, APP_DATA_LIMITS.nodes, "canonicalNodes");
				}).map((item) => visit(item, depth + 1));
			}
			const fields = dataFields(current, {
				inspectSize: (size) => {
					nodes += size;
					bounded(nodes, APP_DATA_LIMITS.nodes, "canonicalNodes");
				},
				inspectKey: inspectText,
			});
			return Object.fromEntries([...fields.keys()].toSorted().map((key) => [key, visit(fields.get(key), depth + 1)]));
		} finally {
			ancestors.delete(current);
		}
	};
	const owned = visit(value, 1);
	bounded(encodedBytes(owned), APP_DATA_LIMITS.inputBytes, "canonicalBytes");
	return owned;
}

function encodedBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

// Valid removal IDs and digests have fixed JSON widths; these values are used only for sizing.
const removalSizingFields = {
	operationId: appDataOperationId("operation_00000000-0000-4000-8000-000000000000"),
	authority: "0".repeat(64),
	stateDigest: "0".repeat(64),
};

// Common owner, incarnation and receipt bytes cancel out. Even an empty v1 documents array fits this replacement.
export const APP_DATA_FIRST_RETIREMENT_OVERHEAD_BYTES =
	encodedBytes({ retired: [{ incarnation: "", receipts: [], removal: removalSizingFields }] }) -
	encodedBytes({ incarnation: "", documents: [], receipts: [] });

export function appDataStateByteLimit(state: AppDataStateEvidence, stateBytes: number): number {
	// Reserve only the first removal's representation; live data and later retirements keep the original quota.
	return state.schemaVersion === 2 && state.active === undefined && state.retired.length === 1
		? stateBytes + APP_DATA_FIRST_RETIREMENT_OVERHEAD_BYTES
		: stateBytes;
}

export function appDataDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function documentKey(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length > APP_DATA_LIMITS.keyLength ||
		!/^[a-zA-Z0-9]/u.test(value) ||
		/[^a-zA-Z0-9_-]/u.test(value)
	) {
		throw new InputValidationError("Invalid application data document key");
	}
	return value;
}

function positiveRevision(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new InputValidationError("Invalid application data revision");
	}
	return value;
}

export function appDataIncarnation(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length !== 36 ||
		!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(value)
	) {
		throw new InputValidationError("Invalid application data incarnation");
	}
	return value;
}

export function parseAppDataGet(value: unknown): string {
	return documentKey(fixedDataFields(value, [["key"]]).get("key"));
}

interface AppDataCursor {
	readonly artefactId: string;
	readonly incarnation: string;
	readonly revision: number;
	readonly after: string;
	readonly keyPrefix: string | undefined;
}

function parseAppDataCursor(cursor: unknown): AppDataCursor {
	if (
		typeof cursor !== "string" ||
		cursor.length > APP_DATA_LIMITS.cursorBytes ||
		Buffer.byteLength(cursor) > APP_DATA_LIMITS.cursorBytes
	) {
		throw new InputValidationError("Invalid application data cursor");
	}
	const parsed: unknown = JSON.parse(cursor);
	const names = ["artefactId", "incarnation", "revision", "after"];
	const parts = fixedDataFields(parsed, [names, [...names, "keyPrefixLength"]]);
	const artefact = parseIdentifier("artefact", parts.get("artefactId"));
	if (!artefact.ok) {
		throw new InputValidationError("Invalid application data cursor scope");
	}
	const after = documentKey(parts.get("after"));
	const keyPrefixLength = parts.has("keyPrefixLength") ? positiveRevision(parts.get("keyPrefixLength")) : undefined;
	if (keyPrefixLength !== undefined && keyPrefixLength > after.length) {
		throw new InputValidationError("Invalid application data cursor prefix length");
	}
	return {
		artefactId: artefact.value,
		incarnation: appDataIncarnation(parts.get("incarnation")),
		revision: positiveRevision(parts.get("revision")),
		after,
		keyPrefix: keyPrefixLength === undefined ? undefined : after.slice(0, keyPrefixLength),
	};
}

interface AppDataList {
	readonly limit: number;
	readonly keyPrefix: string | undefined;
	readonly cursor?: AppDataCursor;
}

export function parseAppDataList(value: unknown): AppDataList {
	const fields = fixedDataFields(value, [
		["limit"],
		["limit", "cursor"],
		["limit", "keyPrefix"],
		["limit", "keyPrefix", "cursor"],
	]);
	const limit = positiveRevision(fields.get("limit"));
	if (limit > APP_DATA_LIMITS.pageItems) {
		throw new InputValidationError("Application data page limit is too large");
	}
	const keyPrefix = fields.has("keyPrefix") ? documentKey(fields.get("keyPrefix")) : undefined;
	return fields.has("cursor")
		? { limit, keyPrefix, cursor: parseAppDataCursor(fields.get("cursor")) }
		: { limit, keyPrefix };
}

export function parseAppDataMutation(action: AppDataAction, value: unknown): AppDataMutation {
	const names = ["key", "operationId"];
	if (action !== "create") {
		names.push("incarnation", "revision");
	}
	if (action !== "delete") {
		names.push("value");
	}
	const fields = fixedDataFields(value, action === "create" ? [names, [...names, "incarnation"]] : [names]);
	const key = documentKey(fields.get("key"));
	const operationId = appDataOperationId(fields.get("operationId"));
	const expected = fields.get("incarnation");
	if (action === "create") {
		return {
			action,
			key,
			operationId,
			incarnation: fields.has("incarnation") ? appDataIncarnation(expected) : undefined,
			value: detachedJson(fields.get("value")),
		};
	}
	const incarnation = appDataIncarnation(expected);
	const revision = positiveRevision(fields.get("revision"));
	return action === "update"
		? { action, key, operationId, incarnation, revision, value: detachedJson(fields.get("value")) }
		: { action, key, operationId, incarnation, revision };
}

function digestField(value: unknown): string {
	if (typeof value !== "string" || value.length !== 64 || !/^[\da-f]+$/u.test(value)) {
		throw new InputValidationError("Invalid application data digest");
	}
	return value;
}

function parseReceipt(value: unknown): ReceiptEntry {
	const fields = fixedDataFields(value, [["operation", "digest", "action", "key"]]);
	const action = fields.get("action");
	if (action !== "create" && action !== "update" && action !== "delete") {
		throw new InputValidationError("Invalid application data receipt action");
	}
	return {
		operation: digestField(fields.get("operation")),
		digest: digestField(fields.get("digest")),
		action,
		key: documentKey(fields.get("key")),
	};
}

export function parseAppDataDocument(value: unknown): AppDataDocument {
	const fields = fixedDataFields(value, [["key", "revision", "value"]]);
	return {
		key: documentKey(fields.get("key")),
		revision: positiveRevision(fields.get("revision")),
		value: detachedJson(fields.get("value")),
	};
}

function receiptRevisions(receipts: readonly ReceiptEntry[], operations: Set<string>): Map<string, number> {
	if (receipts.length === 0) {
		throw new InputValidationError("Application data state is missing commit evidence");
	}
	const revisions = new Map<string, number>();
	for (const [index, receipt] of receipts.entries()) {
		if (operations.has(receipt.operation) || revisions.has(receipt.key) === (receipt.action === "create")) {
			throw new InputValidationError("Inconsistent application data receipt history");
		}
		operations.add(receipt.operation);
		if (receipt.action === "delete") {
			revisions.delete(receipt.key);
		} else {
			revisions.set(receipt.key, index + 1);
		}
		if (revisions.size > APP_DATA_LIMITS.records) {
			throw new InputValidationError("Application data receipt history exceeds record capacity");
		}
	}
	return revisions;
}

export function appDataStateDecoder(value: unknown, storageId: string, artefactId: ArtefactId): AppDataStateDecoder {
	const fields = fixedDataFields(value, [
		["schemaVersion", "storageId", "artefactId", "incarnation", "documents", "receipts"],
		["schemaVersion", "storageId", "artefactId", "retired"],
		["schemaVersion", "storageId", "artefactId", "retired", "active"],
	]);
	if (fields.get("storageId") !== storageId || fields.get("artefactId") !== artefactId) {
		throw new InputValidationError("Application data state belongs to another owner");
	}
	const incarnations = new Set<string>();
	const operations = new Set<string>();
	const decodeEpoch = (parts: ReadonlyMap<string, unknown>) => {
		const incarnation = appDataIncarnation(parts.get("incarnation"));
		if (incarnations.has(incarnation)) {
			throw new InputValidationError("Duplicate application data incarnation");
		}
		incarnations.add(incarnation);
		const receipts = arrayValues(parts.get("receipts")).map((entry) => parseReceipt(entry));
		return { incarnation, receipts, revisions: receiptRevisions(receipts, operations) };
	};
	const activeDecoder = (parts: ReadonlyMap<string, unknown>): (() => AppDataEpoch) => {
		const { incarnation, receipts, revisions } = decodeEpoch(parts);
		// Validate the shared epoch history eagerly but leave live documents untouched for receipt-only reads.
		return () => {
			const remaining = new Map(revisions);
			const documents = arrayValues(parts.get("documents"), APP_DATA_LIMITS.records).map((entry) => {
				const document = parseAppDataDocument(entry);
				if (remaining.get(document.key) !== document.revision) {
					throw new InputValidationError("Application data document does not match its receipt");
				}
				remaining.delete(document.key);
				return document;
			});
			if (remaining.size > 0) {
				throw new InputValidationError("Application data state is missing documents");
			}
			return { incarnation, documents, receipts };
		};
	};
	const schemaVersion = fields.get("schemaVersion");
	if (schemaVersion === 1 && fields.has("documents")) {
		const decodeActive = activeDecoder(fields);
		return {
			evidence: { schemaVersion },
			decode: () => ({ schemaVersion, storageId, artefactId, ...decodeActive() }),
		};
	}
	if (schemaVersion !== 2 || !fields.has("retired")) {
		throw new InputValidationError("Invalid application data state schema");
	}
	const removals = new Set<OperationId>();
	const retired = arrayValues(fields.get("retired")).map((entry): RetiredAppDataEpoch => {
		const parts = fixedDataFields(entry, [["incarnation", "receipts", "removal"]]);
		const removal = fixedDataFields(parts.get("removal"), [["operationId", "authority", "stateDigest"]]);
		const operationId = appDataOperationId(removal.get("operationId"));
		if (removals.has(operationId)) {
			throw new InputValidationError("Duplicate application data removal operation");
		}
		removals.add(operationId);
		const { incarnation, receipts } = decodeEpoch(parts);
		return {
			incarnation,
			receipts,
			removal: {
				operationId,
				authority: digestField(removal.get("authority")),
				stateDigest: digestField(removal.get("stateDigest")),
			},
		};
	});
	if (retired.length === 0) {
		throw new InputValidationError("Application data state is missing removal evidence");
	}
	const decodeActive = fields.has("active")
		? activeDecoder(fixedDataFields(fields.get("active"), [["incarnation", "documents", "receipts"]]))
		: undefined;
	return {
		evidence: { schemaVersion, retired, ...(decodeActive === undefined ? {} : { active: true }) },
		decode: () => ({
			schemaVersion,
			storageId,
			artefactId,
			retired,
			...(decodeActive === undefined ? {} : { active: decodeActive() }),
		}),
	};
}

export function replayAppDataRemoval(
	state: AppDataStateEvidence | undefined,
	operation: AppDataRemovalOperation,
	approvedDigest?: string,
): AppDataRemovalReceipt | undefined {
	const epoch =
		state?.schemaVersion === 2
			? state.retired.find(({ removal }) => removal.operationId === operation.operationId)
			: undefined;
	if (epoch === undefined) {
		return undefined;
	}
	if (epoch.removal.authority !== operation.authority) {
		throw new AppDataConflictError("operation");
	}
	if (approvedDigest !== undefined && epoch.removal.stateDigest !== approvedDigest) {
		throw new AppDataConflictError("state");
	}
	const { incarnation, receipts } = epoch;
	// The chronological receipts retain exactly which keys were live, not their values.
	const documentCount = receipts.reduce(
		(count, { action }) => count + Number(action === "create") - Number(action === "delete"),
		0,
	);
	return { operationId: operation.operationId, incarnation, revision: receipts.length, documentCount };
}

export function prepareAppDataRemoval(
	state: AppDataState,
	active: Pick<AppDataEpoch, "incarnation" | "receipts">,
	operation: AppDataRemovalOperation,
	stateDigest: string,
): AppDataState {
	const { storageId, artefactId } = state;
	const { incarnation, receipts } = active;
	const retired = state.schemaVersion === 2 ? state.retired : [];
	const { operationId, authority } = operation;
	return {
		schemaVersion: 2,
		storageId,
		artefactId,
		retired: [...retired, { incarnation, receipts, removal: { operationId, authority, stateDigest } }],
	};
}

export function appDataNextRetirementFits(state: AppDataState, stateBytes: number): boolean {
	// The first-retirement allowance already covers v1 even when it has no documents to drop.
	if (state.schemaVersion !== 2 || state.active === undefined) {
		return true;
	}
	const retired = prepareAppDataRemoval(state, state.active, removalSizingFields, removalSizingFields.stateDigest);
	return encodedBytes(retired) <= stateBytes;
}

export function appDataPage(state: ActiveAppData | undefined, request: AppDataList): AppDataPage {
	const { cursor, keyPrefix, limit } = request;
	const revision = state?.receipts.length ?? 0;
	if (
		cursor &&
		(!state ||
			cursor.artefactId !== state.artefactId ||
			cursor.incarnation !== state.incarnation ||
			cursor.revision !== revision ||
			cursor.keyPrefix !== keyPrefix ||
			!state.documents.some(({ key }) => key === cursor.after))
	) {
		throw new AppDataConflictError("cursor");
	}
	if (!state) {
		return { revision, items: [] };
	}
	const { artefactId, incarnation } = state;
	const documents = state.documents
		.filter(
			({ key }) =>
				(keyPrefix === undefined || key.startsWith(keyPrefix)) && (cursor === undefined || key > cursor.after),
		)
		.toSorted((first, second) => (first.key < second.key ? -1 : Number(first.key > second.key)));
	let page: AppDataPage = { incarnation, revision, items: [] };
	for (const [index, current] of documents.slice(0, limit).entries()) {
		const items = [...page.items, current];
		const next: AppDataPage =
			index + 1 === documents.length
				? { incarnation, revision, items }
				: {
						incarnation,
						revision,
						items,
						// The last key already contains the prefix; encoding its length keeps the existing cursor byte cap.
						nextCursor: JSON.stringify({
							artefactId,
							incarnation,
							revision,
							after: current.key,
							keyPrefixLength: keyPrefix?.length,
						}),
					};
		if (encodedBytes(next) > APP_DATA_LIMITS.pageBytes) {
			// One maximum-sized document and the fixed page/cursor envelope always fit.
			return page;
		}
		page = next;
	}
	return page;
}

export function prepareAppDataMutation(
	state: AppDataState | undefined,
	owner: AppDataOwner,
	newIncarnation: () => string,
	authorityScope: string,
	mutation: AppDataMutation,
): { readonly receipt: AppDataReceipt; readonly next?: AppDataState } {
	const { action, key, operationId } = mutation;
	const operation = appDataDigest(["app-data-operation-v1", authorityScope, operationId]);
	const digest = appDataDigest(mutation);
	const active = activeAppData(state);
	const retired = state?.schemaVersion === 2 ? state.retired : [];
	for (const epoch of active === undefined ? retired : [...retired, active]) {
		const original = epoch.receipts.findIndex((entry) => entry.operation === operation);
		const entry = epoch.receipts[original];
		if (entry !== undefined) {
			if (entry.digest !== digest || entry.action !== action || entry.key !== key) {
				throw new AppDataConflictError("operation");
			}
			return { receipt: { action, key, incarnation: epoch.incarnation, revision: original + 1 } };
		}
	}
	if (mutation.incarnation !== active?.incarnation) {
		throw new AppDataConflictError("incarnation");
	}
	const current = active?.documents.find((document) => document.key === key);
	if (action === "create" ? current !== undefined : current?.revision !== mutation.revision) {
		throw new AppDataConflictError("record");
	}
	const documents = active?.documents.filter((document) => document.key !== key) ?? [];
	if (action === "create" && documents.length >= APP_DATA_LIMITS.records) {
		throw new AppDataQuotaError("records", APP_DATA_LIMITS.records);
	}
	const incarnation = active?.incarnation ?? appDataIncarnation(newIncarnation());
	if (active === undefined && retired.some((epoch) => epoch.incarnation === incarnation)) {
		throw new AppDataConflictError("incarnation");
	}
	const receipts = [...(active?.receipts ?? []), { operation, digest, action, key }];
	const revision = receipts.length;
	if (action !== "delete") {
		documents.push({ key, revision, value: mutation.value });
	}
	const epoch = { incarnation, documents, receipts };
	return {
		receipt: { action, key, incarnation, revision },
		next: state?.schemaVersion === 2 ? { ...state, active: epoch } : { schemaVersion: 1, ...owner, ...epoch },
	};
}
