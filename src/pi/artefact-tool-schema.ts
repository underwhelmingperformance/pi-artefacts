import { types } from "node:util";

import { decodeWireFiles } from "../api/wire-files.ts";
import { answerInput } from "../domain/answer-input.ts";
import { CHECK_VIEWPORTS } from "../domain/check-viewports.ts";
import { FILE_PATH_LIMITS } from "../domain/file-path.ts";
import { arrayValues, dataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS } from "../domain/owned-files.ts";
import { referenceRef } from "../domain/retained-reference.ts";
import { REVIEW_COMMENT_MAXIMUM_UNITS, reviewPlainComment } from "../domain/review-journal.ts";
import { RENDER_LIMITS } from "../render/bounds.ts";
import { GALLERY_HISTORY_LIMIT, GALLERY_PAGE_LIMIT } from "../service/gallery-reads.ts";
import { RECOVERY_CURSOR_LIMIT, RECOVERY_PAGE_LIMIT } from "../service/recovery-page.ts";
import { galleryLaunchInstruction } from "./artefact-gallery-command.ts";

type Schema =
	| { readonly description: string }
	| { readonly type: "string"; readonly minLength?: number; readonly maxLength: number; readonly pattern?: string }
	| { readonly type: "integer"; readonly minimum: number; readonly maximum: number }
	| { readonly enum: readonly (string | number | boolean)[] }
	| { readonly anyOf: readonly Schema[] }
	| { readonly type: "array"; readonly items: Schema; readonly minItems?: number; readonly maxItems: number }
	| {
			readonly type: "object";
			readonly properties: Readonly<Record<string, Schema>>;
			readonly required: readonly string[];
			readonly additionalProperties: false;
	  };

type ObjectSchema = Extract<Schema, { type: "object" }>;

type Fields<Value> = { [Key in keyof Value]: Value[Key] };

type ObjectValue<Definition extends ObjectSchema> = {
	readonly [Key in Definition["required"][number]]: SchemaValue<Definition["properties"][Key]>;
} & {
	readonly [Key in Exclude<keyof Definition["properties"], Definition["required"][number]>]?: SchemaValue<
		Definition["properties"][Key]
	>;
};

type SchemaValue<Definition> = Definition extends {
	readonly anyOf: readonly (infer Branch)[];
}
	? SchemaValue<Branch>
	: Definition extends { readonly enum: readonly (infer Value)[] }
		? Value
		: Definition extends { readonly type: "string" }
			? string
			: Definition extends { readonly type: "integer" }
				? number
				: Definition extends { readonly type: "array"; readonly items: infer Item }
					? readonly SchemaValue<Item>[]
					: Definition extends ObjectSchema
						? Fields<ObjectValue<Definition>>
						: unknown;

const text: Schema = { type: "string", maxLength: 65_536 };
const label: Schema = { type: "string", maxLength: 4096 };
export const literal = <const Value extends string | number | boolean>(...values: readonly Value[]) => ({
	enum: values,
});
export const union = <const Branches extends readonly Schema[]>(...schemas: Branches) => ({ anyOf: schemas });
export function object<
	const Properties extends Readonly<Record<string, Schema>>,
	Optional extends keyof Properties & string = never,
>(properties: Properties, optional: readonly Optional[] = []) {
	const excluded: ReadonlySet<string> = new Set(optional);
	return {
		type: "object",
		properties,
		required: Object.keys(properties).filter(
			(key): key is Exclude<keyof Properties & string, Optional> => !excluded.has(key),
		),
		additionalProperties: false,
	} as const;
}
export const id = (kind: string) =>
	({
		type: "string",
		maxLength: 64,
		pattern: `^${kind}_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`,
	}) as const;
const operationId = id("operation");
const answerFields = {
	batchId: id("batch"),
	annotationId: id("annotation"),
	text: {
		type: "string",
		minLength: 1,
		maxLength: REVIEW_COMMENT_MAXIMUM_UNITS,
		pattern: "^[^\\u0000-\\u0009\\u000B-\\u001F\\u007F-\\u009F\\uD800-\\uDFFF]+$",
	},
} as const;
const replyReceipt = object({ operationId, replyId: id("reply"), bindingId: id("binding"), ...answerFields });
const catalogueText: Schema = { type: "string", maxLength: 1024 };
const catalogueScopes = ["session", "workspace", "global"] as const;
const catalogueScope = literal(...catalogueScopes);
const catalogueLimit: Schema = { type: "integer", minimum: 1, maximum: 100 };
export const ref = object({
	artefactId: id("artefact"),
	version: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
});
const draft = object({ id: id("draft"), directory: text, entryFile: literal("index.html"), sourceVersion: ref }, [
	"sourceVersion",
]);
const feedback = union(
	object({ kind: literal("pi"), sessionId: label, bindingId: id("binding") }),
	object({ kind: literal("consumer"), sessionId: label, bindingId: id("binding"), consumerId: label }),
);
const binding = object(
	{
		id: id("binding"),
		artefactId: id("artefact"),
		generation: id("generation"),
		selectedVersion: ref,
		draft,
		feedback,
	},
	["selectedVersion", "draft"],
);
const registry = union(
	object({ status: literal("recorded"), recordId: label, persistence: literal("session-managed") }),
	object({
		status: literal("pending"),
		recordId: label,
		reason: literal("transition", "stale-branch", "append-failed", "unrecorded"),
	}),
);
const receiptFields = { operationId, binding, registry };
const receipt = object(receiptFields);
const sha256: Schema = { type: "string", maxLength: 64, pattern: "^[0-9a-f]{64}$" };
const filePath: Schema = { type: "string", minLength: 1, maxLength: FILE_PATH_LIMITS.characters };
const fileInfo = object({
	path: filePath,
	mediaType: { type: "string", maxLength: 256 },
	bytes: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
	sha256,
});
const fileArray = <const Item extends Schema>(items: Item, minItems = 0) =>
	({
		type: "array",
		items,
		minItems,
		maxItems: DEFAULT_FILE_INPUT_LIMITS.files,
	}) as const;
const wireContent = union(
	object({ kind: literal("utf8"), text: { type: "string", maxLength: DEFAULT_FILE_INPUT_LIMITS.versionBytes } }),
	object({
		kind: literal("base64"),
		data: {
			type: "string",
			maxLength: 4 * Math.ceil(DEFAULT_FILE_INPUT_LIMITS.versionBytes / 3),
			pattern: "^[A-Za-z0-9+/]*={0,2}$",
		},
	}),
);
const wireFile = object({ path: filePath, content: wireContent });
export const publicationGuidance = `Each publication must include index.html and may contain up to ${DEFAULT_FILE_INPUT_LIMITS.files} files and ${DEFAULT_FILE_INPUT_LIMITS.versionBytes / (1024 * 1024)} MiB in total after decoding.`;
const source = {
	description: publicationGuidance,
	anyOf: [
		object({ kind: literal("draft"), draftId: id("draft") }),
		object({ kind: literal("files"), files: fileArray(wireFile, 1) }),
	],
};
const bindingTarget = object({ kind: literal("binding"), bindingId: id("binding") });
const versionTarget = object({ kind: literal("version"), ref });
const contentTarget = union(bindingTarget, versionTarget);
const openTarget = union(bindingTarget, versionTarget, object({ kind: literal("gallery"), scope: catalogueScope }));
const versionNumber: Schema = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const scroll: Schema = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const limitBytes: Schema = { type: "integer", minimum: 0, maximum: DEFAULT_FILE_INPUT_LIMITS.versionBytes };
const paths = fileArray(filePath);
export const defaultReadBytes = 64 * 1024;
export const readInstructions =
	`Use paths to select files, content "all" for complete content or "base64" for binary data. Return up to ${DEFAULT_FILE_INPUT_LIMITS.files} files and ${DEFAULT_FILE_INPUT_LIMITS.versionBytes / (1024 * 1024)} MiB per read.` as const;
export const readGuidance = `Read returns the inventory in version.files and defaults to "text" with a ${defaultReadBytes / 1024} KiB budget for whole UTF-8 text and JSON files, starting with index.html. ${readInstructions} Set limitBytes to change the byte budget. Check omitted and truncated before treating a read as complete.`;
const readContent = { ...literal("text", "all", "base64"), description: readGuidance };
const version = object(
	{
		ref,
		title: text,
		versionDescription: text,
		createdAt: { type: "string", maxLength: 24, pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" },
		sha256,
		// Version metadata describes configured store limits, independently of bounded wire content.
		files: { type: "array", items: fileInfo, maxItems: 10_000 },
		libraryBundleId: sha256,
		appData: literal(true, false),
	},
	["appData"],
);
const publicationReceipt = object({ ...receiptFields, version });
const readFiles = fileArray(object({ info: fileInfo, content: wireContent }));
const readOmission = object({
	path: filePath,
	reason: literal("not-requested", "non-text", "file-limit", "byte-limit"),
});
const readSnapshot = union(
	object({ version, files: readFiles, truncated: literal(false) }),
	object({
		version,
		files: readFiles,
		truncated: literal(true),
		omitted: {
			type: "array",
			items: readOmission,
			minItems: 1,
			maxItems: version.properties.files.maxItems,
		},
		next: literal(readInstructions),
	}),
);
const failure = object(
	{
		code: literal(
			"invalid_input",
			"conflict",
			"source_changed",
			"limit_exceeded",
			"missing",
			"stale_runtime",
			"session_busy",
			"binding_pending",
			"owner_unavailable",
			"browser_unavailable",
			"cancelled",
			"timeout",
			"io",
			"unavailable",
			"incompatible",
			"ambiguous",
		),
		message: text,
		retryable: literal(true, false),
		operationId,
		currentBindingGeneration: id("generation"),
		currentHead: ref,
	},
	["operationId", "currentBindingGeneration", "currentHead"],
);
const operationBase = {
	operationId,
	origin: object(
		{
			sessionId: label,
			consumerId: label,
			anchorEntryId: label,
			bindingId: id("binding"),
			bindingGeneration: id("generation"),
		},
		["anchorEntryId", "bindingId", "bindingGeneration"],
	),
	requestDigest: sha256,
};
const bindingOperationKind = literal("create", "attach", "checkout");
const operationKind = literal("create", "attach", "checkout", "publish");
const operation = union(
	object({
		...operationBase,
		kind: operationKind,
		status: literal("pending"),
		phase: literal("capturing", "recovering", "awaiting-branch", "needs-confirmation"),
	}),
	object({ ...operationBase, kind: operationKind, status: literal("failed"), error: failure }),
	object({ ...operationBase, kind: bindingOperationKind, status: literal("committed"), receipt }),
	object({ ...operationBase, kind: literal("publish"), status: literal("committed"), receipt: publicationReceipt }),
);

const cursor: Schema = { type: "string", maxLength: RECOVERY_CURSOR_LIMIT, pattern: "^[A-Za-z0-9_-]+$" };
const versionCursor: Schema = { type: "string", maxLength: 1024 };
const versionPageInput = { cursor: versionCursor, limit: { type: "integer", minimum: 1, maximum: 100 } as const };
const pageInput = { cursor, limit: { type: "integer", minimum: 1, maximum: RECOVERY_PAGE_LIMIT } as const };
const operationStatus = literal("pending", "committed", "failed");

export const artefactToolParameters = {
	$id: "urn:pi-artefacts:tool:authoring-input:v1",
	...object(
		{
			action: literal(
				"create",
				"attach",
				"checkout",
				"publish",
				"answer",
				"check",
				"read",
				"open",
				"bindings",
				"operations",
				"operation",
				"reconcile",
				"versions",
				"list",
			),
			scope: catalogueScope,
			query: catalogueText,
			format: literal("html"),
			title: text,
			description: text,
			ref,
			scroll,
			artefactId: id("artefact"),
			mode: literal("reference", "copy"),
			bindingId: id("binding"),
			expectedBindingGeneration: id("generation"),
			operation_id: operationId,
			...answerFields,
			...versionPageInput,
			status: operationStatus,
			base_version: versionNumber,
			app_data: literal(true, false),
			versionDescription: text,
			source,
			target: openTarget,
			viewer: literal("static"),
			launch: literal(true, false),
			content: readContent,
			paths,
			limitBytes,
		},
		[
			"format",
			"title",
			"description",
			"ref",
			"scroll",
			"artefactId",
			"mode",
			"bindingId",
			"expectedBindingGeneration",
			"operation_id",
			"batchId",
			"annotationId",
			"text",
			"cursor",
			"limit",
			"status",
			"base_version",
			"app_data",
			"versionDescription",
			"source",
			"target",
			"viewer",
			"launch",
			"content",
			"paths",
			"limitBytes",
			"scope",
			"query",
		],
	),
	...union(
		object(
			{ action: literal("create"), format: literal("html"), title: text, description: text, operation_id: operationId },
			["operation_id"],
		),
		object({ action: literal("attach"), ref, mode: literal("reference", "copy"), operation_id: operationId }, [
			"operation_id",
		]),
		object(
			{
				action: literal("checkout"),
				bindingId: id("binding"),
				expectedBindingGeneration: id("generation"),
				ref,
				operation_id: operationId,
			},
			["operation_id"],
		),
		object(
			{
				action: literal("list"),
				scope: catalogueScope,
				query: catalogueText,
				cursor: catalogueText,
				limit: catalogueLimit,
			},
			["query", "cursor", "limit"],
		),
		object({ action: literal("versions"), artefactId: id("artefact"), ...versionPageInput }, ["cursor", "limit"]),
		object({ action: literal("bindings"), ...pageInput }, ["cursor", "limit"]),
		object({ action: literal("operations"), ...pageInput, status: operationStatus }, ["cursor", "limit", "status"]),
		object(
			{
				action: literal("publish"),
				bindingId: id("binding"),
				expectedBindingGeneration: id("generation"),
				base_version: versionNumber,
				app_data: literal(true, false),
				versionDescription: text,
				title: text,
				source,
				operation_id: operationId,
			},
			["base_version", "title", "app_data", "operation_id"],
		),
		object({ action: literal("answer"), ...answerFields, operation_id: operationId }, ["operation_id"]),
		object({ action: literal("check"), ref, scroll }, ["scroll"]),
		object({ action: literal("open"), target: openTarget, viewer: literal("static"), launch: literal(true, false) }, [
			"launch",
		]),
		object({ action: literal("read"), target: contentTarget, content: readContent, paths, limitBytes }, [
			"content",
			"paths",
			"limitBytes",
		]),
		object({ action: literal("operation", "reconcile"), operation_id: operationId }),
	),
};
export type ArtefactToolInput = SchemaValue<typeof artefactToolParameters>;

const bindingItems = object(
	{ items: { type: "array", items: binding, maxItems: RECOVERY_PAGE_LIMIT }, nextCursor: cursor },
	["nextCursor"],
);
const operationItems = object(
	{ items: { type: "array", items: operation, maxItems: RECOVERY_PAGE_LIMIT }, nextCursor: cursor },
	["nextCursor"],
);
const versionItems = object({ items: { type: "array", items: version, maxItems: 100 }, nextCursor: versionCursor }, [
	"nextCursor",
]);
const artefactSummary = object(
	{
		id: id("artefact"),
		format: literal("html"),
		title: text,
		description: text,
		head: ref,
		workspaceId: label,
		sessionId: label,
		versionCount: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
	},
	["head"],
);
const catalogueItems = object(
	{ items: { type: "array", items: artefactSummary, maxItems: 100 }, nextCursor: catalogueText },
	["nextCursor"],
);
const galleryEntry = object(
	{ ...artefactSummary.properties, publishedAt: version.properties.createdAt, passage: label },
	["head", "publishedAt", "passage"],
);
const galleryPage = union(
	object({ kind: literal("missing") }),
	object({
		kind: literal("listing"),
		catalogue: object(
			{
				items: { type: "array", items: galleryEntry, maxItems: GALLERY_PAGE_LIMIT },
				nextCursor: catalogueText,
				previousCursor: catalogueText,
			},
			["nextCursor", "previousCursor"],
		),
	}),
	object({
		kind: literal("detail"),
		artefact: galleryEntry,
		versions: object(
			{
				items: { type: "array", items: version, maxItems: GALLERY_HISTORY_LIMIT },
				nextCursor: versionCursor,
				previousCursor: versionCursor,
			},
			["nextCursor", "previousCursor"],
		),
	}),
);

export function validateGalleryPage(value: unknown): void {
	validateInput(() => {
		if (!matchesSchema(galleryPage, value, true)) {
			throw new InputValidationError("Invalid gallery page");
		}
	});
}

const openLaunch = literal("not-requested", "opened", "failed");
const privatePreviewReceipt = object({
	viewerId: label,
	url: {
		type: "string",
		maxLength: 4096,
		pattern: "^http://127[.]0[.]0[.]1:[1-9][0-9]{0,4}/p/[0-9a-f]{64}/viewer$",
	},
	launch: openLaunch,
	execution: object({ status: literal("inert"), reason: text }),
});
export function isPreviewReceipt(value: unknown): value is SchemaValue<typeof privatePreviewReceipt> {
	return matchesSchema(privatePreviewReceipt, value, true);
}
export const previewInstructions = {
	binding: "Use /artefacts open and choose the publication on this branch.",
	version: 'Use /artefacts list {"scope":"global"} and choose Version history.',
} as const;
const previewFields = {
	ref,
	title: text,
	access: literal("read-only", "comment-controls"),
	execution: object({ status: literal("inert") }),
};
const unlaunched = { ...previewFields, launch: literal("not-requested", "failed") };
const exactVersionOpenReceipt = union(
	object({ ...previewFields, kind: literal("version", "binding"), launch: literal("opened") }),
	object({ ...unlaunched, kind: literal("binding"), instruction: literal(previewInstructions.binding) }),
	object({ ...unlaunched, kind: literal("version"), instruction: literal(previewInstructions.version) }),
);
const galleryInstructions = catalogueScopes.map((scope) => galleryLaunchInstruction(scope));
const galleryOpenReceipt = union(
	object({ kind: literal("gallery"), launch: literal("opened") }),
	object({
		kind: literal("gallery"),
		launch: literal("not-requested", "failed", "unavailable"),
		instruction: literal(...galleryInstructions),
	}),
);
const viewport = union(
	...CHECK_VIEWPORTS.map(({ width, height }) => object({ width: literal(width), height: literal(height) })),
);
const scheme = literal("light", "dark");
const shot = object({
	viewport,
	scheme,
	image: object({
		mediaType: literal("image/png"),
		bytes: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
		sha256,
		path: { type: "string", minLength: 1, maxLength: 65_536 },
	}),
});
const diagnostic = object(
	{
		kind: literal(
			"console-error",
			"console-warning",
			"blocked-load",
			"overflow",
			"load-timeout",
			"measurement-failed",
			"bridge-missing",
		),
		message: { type: "string", maxLength: RENDER_LIMITS.diagnosticBytes },
		viewport,
		scheme,
	},
	["viewport", "scheme"],
);
const measuredHeight = object({
	width: literal(...CHECK_VIEWPORTS.map(({ width }) => width)),
	height: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
});
export const shotCount = CHECK_VIEWPORTS.length * scheme.enum.length;
export const checkGuidance = `Use check with a published ref and an optional non-negative integer scroll offset in CSS pixels. Reports include up to ${shotCount} local PNG paths and ${RENDER_LIMITS.diagnostics} diagnostics of up to ${RENDER_LIMITS.diagnosticBytes} UTF-8 bytes each.`;
function checkEvidence(status: "complete" | "incomplete") {
	return object({
		status: literal(status),
		ref,
		shots: { type: "array", items: shot, minItems: status === "complete" ? shotCount : 0, maxItems: shotCount },
		heights: {
			type: "array",
			items: measuredHeight,
			minItems: status === "complete" ? CHECK_VIEWPORTS.length : 0,
			maxItems: CHECK_VIEWPORTS.length,
		},
		diagnostics: { type: "array", items: diagnostic, maxItems: RENDER_LIMITS.diagnostics },
		omittedDiagnostics: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
	});
}
const checkReport = union(
	object({ status: literal("unavailable"), ref, reason: text }),
	checkEvidence("complete"),
	checkEvidence("incomplete"),
);
export const artefactToolOutputSchema = {
	$id: "urn:pi-artefacts:tool:authoring-output:v1",
	...union(
		object({
			schemaVersion: literal(1),
			ok: literal(true),
			action: literal("create", "attach", "checkout"),
			value: receipt,
		}),
		object({ schemaVersion: literal(1), ok: literal(true), action: literal("versions"), value: versionItems }),
		object({ schemaVersion: literal(1), ok: literal(true), action: literal("publish"), value: publicationReceipt }),
		object({ schemaVersion: literal(1), ok: literal(true), action: literal("answer"), value: replyReceipt }),
		object({ schemaVersion: literal(1), ok: literal(true), action: literal("check"), value: checkReport }),
		object({ schemaVersion: literal(1), ok: literal(true), action: literal("read"), value: readSnapshot }),
		object({
			schemaVersion: literal(1),
			ok: literal(true),
			action: literal("open"),
			value: union(exactVersionOpenReceipt, galleryOpenReceipt),
		}),
		object({ schemaVersion: literal(1), ok: literal(true), action: literal("list"), value: catalogueItems }),
		object({ schemaVersion: literal(1), ok: literal(true), action: literal("bindings"), value: bindingItems }),
		object({ schemaVersion: literal(1), ok: literal(true), action: literal("operations"), value: operationItems }),
		object({
			schemaVersion: literal(1),
			ok: literal(true),
			action: literal("operation", "reconcile"),
			value: operation,
		}),
		object({ schemaVersion: literal(1), ok: literal(false), error: failure }),
	),
};
export type ArtefactToolOutput = SchemaValue<typeof artefactToolOutputSchema>;

const savedSubject = union(
	object({
		selections: {
			type: "array",
			items: object({ ref, title: text, versionDescription: text }),
			maxItems: RECOVERY_PAGE_LIMIT,
		},
	}),
	object({ title: text }),
	object({ scope: catalogueScope }),
	object({ sourceVersion: versionNumber }),
	object({ text, version: versionNumber }),
);
export type SavedSubject = SchemaValue<typeof savedSubject>;

export function isSavedSubject(value: unknown): value is SavedSubject {
	return matchesSchema(savedSubject, value, true);
}

function codePointLengthWithin(value: string, maximum: number, minimum = 0): boolean {
	if (value.length <= maximum && value.length >= minimum * 2) {
		return true;
	}
	let length = 0;
	for (let index = 0; index < value.length; index += 1) {
		const point = value.codePointAt(index);
		if (point !== undefined && point > 0xff_ff) {
			index += 1;
		}
		length += 1;
		if (length > maximum) {
			return false;
		}
	}
	return length >= minimum;
}

function matchesSchema(schema: Schema, value: unknown, rejectProxies: boolean): boolean {
	if (rejectProxies && types.isProxy(value)) {
		return false;
	}
	if ("anyOf" in schema) {
		return schema.anyOf.some((branch) => matchesSchema(branch, value, rejectProxies));
	}
	if ("enum" in schema) {
		return schema.enum.some((entry) => entry === value);
	}
	if (!("type" in schema)) {
		// The application data adapter checks unconstrained JSON values.
		return true;
	}
	switch (schema.type) {
		case "string": {
			return (
				typeof value === "string" &&
				value.isWellFormed() &&
				value.length <= schema.maxLength * 2 &&
				codePointLengthWithin(value, schema.maxLength, schema.minLength) &&
				(schema.pattern === undefined || new RegExp(schema.pattern, "u").test(value))
			);
		}
		case "integer": {
			return (
				typeof value === "number" && Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum
			);
		}
		case "array": {
			if (!Array.isArray(value)) {
				return false;
			}
			const items = arrayValues(value, schema.maxItems);
			return (
				items.length >= (schema.minItems ?? 0) &&
				items.every((item) => matchesSchema(schema.items, item, rejectProxies))
			);
		}
		case "object": {
			if (typeof value !== "object" || value === null || Array.isArray(value)) {
				return false;
			}
			const fields = dataFields(value);
			return (
				schema.required.every((key) => fields.has(key)) &&
				[...fields].every(([key, field]) => {
					const property = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
					return property !== undefined && matchesSchema(property, field, rejectProxies);
				})
			);
		}
		default: {
			return false;
		}
	}
}

export function matches(schema: Schema, value: unknown): boolean {
	return matchesSchema(schema, value, false);
}

function isArtefactToolInput(value: unknown): value is ArtefactToolInput {
	return matchesSchema(artefactToolParameters, value, true);
}

export function validateArtefactToolInput(value: unknown) {
	return validateInput(() => {
		if (!isArtefactToolInput(value)) {
			throw new InputValidationError("Invalid artefact tool arguments");
		}
		switch (value.action) {
			case "answer": {
				const { batchId, annotationId } = value;
				return { ...value, ...answerInput({ batchId, annotationId, text: value.text }) };
			}
			case "attach":
			case "checkout": {
				return { ...value, ref: { ...value.ref } };
			}
			case "check": {
				return { ...value, ref: referenceRef(value.ref) };
			}
			case "open": {
				const { target } = value;
				return { ...value, target: target.kind === "version" ? { ...target, ref: { ...target.ref } } : { ...target } };
			}
			case "read": {
				const { target } = value;
				const input = {
					...value,
					target: target.kind === "version" ? { ...target, ref: { ...target.ref } } : { ...target },
				};
				return Object.hasOwn(value, "paths") && value.paths !== undefined
					? { ...input, paths: [...value.paths] }
					: input;
			}
			case "publish": {
				const { source: publicationSource } = value;
				return {
					...value,
					source:
						publicationSource.kind === "draft"
							? { ...publicationSource }
							: { kind: publicationSource.kind, files: decodeWireFiles(publicationSource.files) },
				};
			}
			case "bindings":
			case "create":
			case "list":
			case "operation":
			case "operations":
			case "reconcile":
			case "versions": {
				return { ...value };
			}
			default: {
				throw new InputValidationError("Invalid artefact action");
			}
		}
	});
}

export function requireOutputShape(output: unknown): asserts output is ArtefactToolOutput {
	if (!matchesSchema(artefactToolOutputSchema, output, true)) {
		throw new InputValidationError("Invalid artefact tool output");
	}
}

export function validateArtefactToolOutput(output: unknown): asserts output is ArtefactToolOutput {
	validateInput(() => {
		requireOutputShape(output);
		if (output.ok && output.action === "answer") {
			reviewPlainComment(output.value.text);
		}
		if (output.ok && output.action === "check" && output.value.status !== "unavailable") {
			const { heights, shots, diagnostics } = output.value;
			if (
				new Set(heights.map((item) => item.width)).size !== heights.length ||
				new Set(shots.map((item) => `${item.viewport.width}-${item.scheme}`)).size !== shots.length
			) {
				throw new InputValidationError("Duplicate artefact check measurements or screenshots.");
			}
			if (diagnostics.some(({ message }) => Buffer.byteLength(message) > RENDER_LIMITS.diagnosticBytes)) {
				throw new InputValidationError("Artefact check diagnostic exceeds the byte limit.");
			}
		}
		if (output.ok && output.action === "read" && output.value.files.length > 0) {
			decodeWireFiles(output.value.files.map(({ info, content }) => ({ path: info.path, content })));
		}
	});
}

export function serialiseArtefactToolOutput(output: unknown): {
	readonly text: string;
	readonly value: ArtefactToolOutput;
} {
	validateArtefactToolOutput(output);
	const serialised = JSON.stringify(output, undefined, 2);
	// Cloning a built-in object with structuredClone can discard its enumerable fields even with a plain prototype.
	const value: unknown = JSON.parse(serialised);
	requireOutputShape(value);
	return { text: serialised, value };
}
