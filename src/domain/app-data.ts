import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { parseIdentifier } from "../api/identifiers.ts";
import type { ArtefactId, OperationId } from "../api/types.ts";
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
	readonly kind: "operation" | "record" | "incarnation" | "cursor";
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

export interface AppDataState {
	readonly schemaVersion: 1;
	readonly storageId: string;
	readonly artefactId: ArtefactId;
	readonly incarnation: string;
	readonly documents: readonly AppDataDocument[];
	// Each retained receipt occupies its original revision (one-based) in this incarnation.
	readonly receipts: readonly ReceiptEntry[];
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

export function appDataDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function documentKey(value: unknown): string {
	if (typeof value !== "string" || value.length > 64 || !/^[a-zA-Z0-9]/u.test(value) || /[^a-zA-Z0-9_-]/u.test(value)) {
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
}

interface AppDataList {
	readonly limit: number;
	readonly cursor?: AppDataCursor;
}

export function parseAppDataList(value: unknown): AppDataList {
	const fields = fixedDataFields(value, [["limit"], ["limit", "cursor"]]);
	const limit = positiveRevision(fields.get("limit"));
	if (limit > APP_DATA_LIMITS.pageItems) {
		throw new InputValidationError("Application data page limit is too large");
	}
	if (!fields.has("cursor")) {
		return { limit };
	}
	const cursor = fields.get("cursor");
	if (
		typeof cursor !== "string" ||
		cursor.length > APP_DATA_LIMITS.cursorBytes ||
		Buffer.byteLength(cursor) > APP_DATA_LIMITS.cursorBytes
	) {
		throw new InputValidationError("Invalid application data cursor");
	}
	const parsed: unknown = JSON.parse(cursor);
	const parts = fixedDataFields(parsed, [["artefactId", "incarnation", "revision", "after"]]);
	const artefact = parseIdentifier("artefact", parts.get("artefactId"));
	if (!artefact.ok) {
		throw new InputValidationError("Invalid application data cursor scope");
	}
	return {
		limit,
		cursor: {
			artefactId: artefact.value,
			incarnation: appDataIncarnation(parts.get("incarnation")),
			revision: positiveRevision(parts.get("revision")),
			after: documentKey(parts.get("after")),
		},
	};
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
	const operation = fields.get("operationId");
	const parsed = parseIdentifier(
		"operation",
		typeof operation === "string" && operation.length === 46 ? operation : undefined,
	);
	if (!parsed.ok) {
		throw new InputValidationError("Invalid application data operation identifier");
	}
	const operationId = parsed.value;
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

export function decodeAppDataState(value: unknown, storageId: string, artefactId: ArtefactId): AppDataState {
	const fields = fixedDataFields(value, [
		["schemaVersion", "storageId", "artefactId", "incarnation", "documents", "receipts"],
	]);
	if (
		fields.get("schemaVersion") !== 1 ||
		fields.get("storageId") !== storageId ||
		fields.get("artefactId") !== artefactId
	) {
		throw new InputValidationError("Application data state belongs to another schema or owner");
	}
	const incarnation = appDataIncarnation(fields.get("incarnation"));
	const receipts = arrayValues(fields.get("receipts")).map((entry) => parseReceipt(entry));
	const operations = new Set<string>();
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
	const documents = arrayValues(fields.get("documents"), APP_DATA_LIMITS.records).map((entry) => {
		const document = parseAppDataDocument(entry);
		if (revisions.get(document.key) !== document.revision) {
			throw new InputValidationError("Application data document does not match its receipt");
		}
		revisions.delete(document.key);
		return document;
	});
	if (receipts.length === 0 || revisions.size > 0) {
		throw new InputValidationError("Application data state is missing commit evidence");
	}
	return { schemaVersion: 1, storageId, artefactId, incarnation, documents, receipts };
}

export function appDataPage(state: AppDataState | undefined, request: AppDataList): AppDataPage {
	const { cursor, limit } = request;
	const revision = state?.receipts.length ?? 0;
	if (
		cursor &&
		(!state ||
			cursor.artefactId !== state.artefactId ||
			cursor.incarnation !== state.incarnation ||
			cursor.revision !== revision ||
			!state.documents.some(({ key }) => key === cursor.after))
	) {
		throw new AppDataConflictError("cursor");
	}
	if (!state) {
		return { revision, items: [] };
	}
	const { artefactId, incarnation } = state;
	const documents = state.documents
		.filter(({ key }) => cursor === undefined || key > cursor.after)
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
						nextCursor: JSON.stringify({ artefactId, incarnation, revision, after: current.key }),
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
	state: AppDataState,
	expected: string | undefined,
	authorityScope: string,
	mutation: AppDataMutation,
): { readonly receipt: AppDataReceipt; readonly next?: AppDataState } {
	const { action, key, operationId } = mutation;
	const operation = appDataDigest(["app-data-operation-v1", authorityScope, operationId]);
	const digest = appDataDigest(mutation);
	const original = state.receipts.findIndex((entry) => entry.operation === operation);
	const entry = state.receipts[original];
	if (entry) {
		if (entry.digest !== digest || entry.action !== action || entry.key !== key) {
			throw new AppDataConflictError("operation");
		}
		return {
			receipt: { action: entry.action, key: entry.key, incarnation: state.incarnation, revision: original + 1 },
		};
	}
	if (mutation.incarnation !== expected) {
		throw new AppDataConflictError("incarnation");
	}
	const current = state.documents.find((document) => document.key === key);
	if (action === "create" ? current !== undefined : current?.revision !== mutation.revision) {
		throw new AppDataConflictError("record");
	}
	if (action === "create" && state.documents.length >= APP_DATA_LIMITS.records) {
		throw new AppDataQuotaError("records", APP_DATA_LIMITS.records);
	}
	const revision = state.receipts.length + 1;
	const documents = state.documents.filter((document) => document.key !== key);
	if (action !== "delete") {
		documents.push({ key, revision, value: mutation.value });
	}
	return {
		receipt: { action, key, incarnation: state.incarnation, revision },
		next: { ...state, documents, receipts: [...state.receipts, { operation, digest, action, key }] },
	};
}
