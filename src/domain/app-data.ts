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
	keyLength: 64,
	inputBytes: 16 * 1024,
	depth: 12,
	nodes: 1024,
	stringBytes: 8 * 1024,
	backupBytes: 16 * 1024 * 1024,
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

export interface AppDataCommit extends AppDataReceipt {
	readonly operation: string;
	readonly digest: string;
}

export interface ActiveAppData {
	readonly storageId: string;
	readonly artefactId: ArtefactId;
	readonly incarnation: string;
	readonly revision: number;
	readonly documents: readonly AppDataDocument[];
}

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

export interface AppDataRemovalCommit extends AppDataRemovalReceipt {
	readonly authority: string;
	readonly stateDigest: string;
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

export interface AppDataList {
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

export function parseAppDataCommit(value: unknown): AppDataCommit {
	const fields = fixedDataFields(value, [["operation", "digest", "action", "key", "incarnation", "revision"]]);
	const action = fields.get("action");
	if (action !== "create" && action !== "update" && action !== "delete") {
		throw new InputValidationError("Invalid application data receipt action");
	}
	return {
		incarnation: appDataIncarnation(fields.get("incarnation")),
		revision: positiveRevision(fields.get("revision")),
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

export function parseAppDataRemovalCommit(value: unknown): AppDataRemovalCommit {
	const fields = fixedDataFields(value, [
		["operationId", "incarnation", "revision", "documentCount", "authority", "stateDigest"],
	]);
	const count = fields.get("documentCount");
	const revision = positiveRevision(fields.get("revision"));
	if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > revision) {
		throw new InputValidationError("Invalid application data document count");
	}
	return {
		operationId: appDataOperationId(fields.get("operationId")),
		incarnation: appDataIncarnation(fields.get("incarnation")),
		revision,
		documentCount: count,
		authority: digestField(fields.get("authority")),
		stateDigest: digestField(fields.get("stateDigest")),
	};
}

export class AppDataHistory {
	#documentCount = 0;
	#incarnation: string | undefined;
	#revision = 0;

	get incarnation(): string | undefined {
		return this.#incarnation;
	}

	get revision(): number {
		return this.#revision;
	}

	get documentCount(): number {
		return this.#documentCount;
	}

	append(commit: AppDataCommit, replacesDocument: boolean, removal?: AppDataRemovalCommit): void {
		const { incarnation, revision, action } = commit;
		if (
			(this.#incarnation !== undefined && this.#incarnation !== incarnation) ||
			revision !== this.#revision + 1 ||
			replacesDocument === (action === "create")
		) {
			throw new InputValidationError("Inconsistent application data receipt history");
		}
		if (action === "delete") {
			this.#documentCount -= 1;
		}
		if (action === "create") {
			this.#documentCount += 1;
		}
		if (!removal) {
			this.#incarnation = incarnation;
			this.#revision = revision;
			return;
		}
		if (
			removal.incarnation !== incarnation ||
			removal.revision !== revision ||
			removal.documentCount !== this.#documentCount
		) {
			throw new InputValidationError("Application data removal does not match its history");
		}
		this.#documentCount = 0;
		this.#incarnation = undefined;
		this.#revision = 0;
	}
}

export function replayAppDataRemoval(
	commit: AppDataRemovalCommit,
	operation: AppDataRemovalOperation,
	approvedDigest?: string,
): AppDataRemovalReceipt {
	if (commit.operationId !== operation.operationId || commit.authority !== operation.authority) {
		throw new AppDataConflictError("operation");
	}
	if (approvedDigest !== undefined && commit.stateDigest !== approvedDigest) {
		throw new AppDataConflictError("state");
	}
	const { operationId, incarnation, revision, documentCount } = commit;
	return { operationId, incarnation, revision, documentCount };
}

export function appDataPage(state: ActiveAppData | undefined, request: AppDataList): AppDataPage {
	const { cursor, keyPrefix, limit } = request;
	const revision = state?.revision ?? 0;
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

export function appDataOperation(authorityScope: string, mutation: AppDataMutation): string {
	return appDataDigest(["app-data-operation-v1", authorityScope, mutation.operationId]);
}

export function replayAppDataMutation(entry: AppDataCommit, mutation: AppDataMutation): AppDataReceipt {
	const { action, key, incarnation, revision } = entry;
	if (entry.digest !== appDataDigest(mutation) || action !== mutation.action || key !== mutation.key) {
		throw new AppDataConflictError("operation");
	}
	return { action, key, incarnation, revision };
}

export function prepareAppDataMutation(
	active: Pick<ActiveAppData, "incarnation" | "revision"> | undefined,
	current: AppDataDocument | undefined,
	newIncarnation: string,
	mutation: AppDataMutation,
): AppDataReceipt {
	const { action, key } = mutation;
	if (mutation.incarnation !== active?.incarnation) {
		throw new AppDataConflictError("incarnation");
	}
	if (action === "create" ? current !== undefined : current?.revision !== mutation.revision) {
		throw new AppDataConflictError("record");
	}
	const incarnation = active?.incarnation ?? appDataIncarnation(newIncarnation);
	return { action, key, incarnation, revision: positiveRevision((active?.revision ?? 0) + 1) };
}
