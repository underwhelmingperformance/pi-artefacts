import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import type { CallOptions, Failure, OperationId, ReadSnapshot, Scope } from "../api/types.ts";
import { decodeWireFiles } from "../api/wire-files.ts";
import { encodeWireReadSnapshot } from "../api/wire-read.ts";
import { BindingCheckoutConflictError } from "../domain/binding-checkout.ts";
import { BindingCreateConflictError } from "../domain/binding-create.ts";
import { CopyAttachmentConflictError } from "../domain/copy-attachment.ts";
import { DraftDirectoryLimitError, DraftSourceChangedError } from "../domain/draft.ts";
import { dataFields, InputLimitError, InputValidationError } from "../domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS } from "../domain/owned-files.ts";
import { PublicationConflictError, PublicationFailedError, PublicationLimitError } from "../domain/publication.ts";
import { ReferenceAttachmentConflictError } from "../domain/reference-attachment.ts";
import { ReferenceLimitError } from "../domain/retained-reference.ts";
import {
	AuthoringAdmissionError,
	AuthoringCallCancelledError,
	AuthoringReadMissingError,
} from "../service/authoring-service.ts";
import { CatalogueCursorError } from "../storage/artefact-catalogue.ts";
import { AtomicFileError } from "../storage/atomic-errors.ts";
import { HeadTextLimitError } from "../storage/catalogue-head-text.ts";
import { errorCause, LockCancelledError, LockTimeoutError, StorageIoError } from "../storage/errors.ts";
import { PublicationOperationLimitError, PublicationOperationMissingError } from "../storage/publication-namespace.ts";
import { PublishedReferenceMissingError } from "../storage/retained-reference-metadata.ts";
import { VersionCursorError } from "../storage/version-pages.ts";
import { galleryLaunchInstruction } from "./artefact-gallery-command.ts";
import {
	artefactToolOutputSchema,
	artefactToolParameters,
	publicationGuidance,
	validateArtefactToolInput,
	validateArtefactToolOutput,
} from "./artefact-tool-schema.ts";
import type { AdmittedGalleryLaunch, AuthoringClient, GalleryLaunchResult } from "./authoring-runtime.ts";
import { resolveToolOperationKey } from "./tool-operation-identity.ts";
import type { ToolOperationScope } from "./tool-operation-identity.ts";

export type ArtefactToolClient = Pick<
	AuthoringClient,
	| "signal"
	| "create"
	| "attach"
	| "checkout"
	| "publish"
	| "read"
	| "open"
	| "admitGalleryLaunch"
	| "bindingsPage"
	| "operationsPage"
	| "operation"
	| "reconcile"
	| "versions"
	| "list"
>;

export interface ArtefactToolAdmission {
	readonly client: ArtefactToolClient;
	readonly scope: ToolOperationScope;
}

export interface ArtefactToolOptions {
	/** The consumer supplies the client and the exact identity under which it was admitted. */
	readonly resolve: (ctx: ReadonlyDeep<ExtensionToolContext>) => ArtefactToolAdmission;
	readonly onDiagnostic?: (error: Readonly<Error>) => void;
}

export class ArtefactToolOutputError extends Error {
	override readonly name = "ArtefactToolOutputError";
	constructor(cause: Readonly<Error>) {
		super("Artefact tool returned an invalid output", { cause });
	}
}

class ArtefactToolCancelledError extends Error {
	override readonly name = "ArtefactToolCancelledError";
}

function failureOf(error: Readonly<Error>, operationId: OperationId | undefined): Failure {
	const identity = operationId === undefined ? {} : { operationId };
	if (error instanceof PublicationFailedError) {
		return { ...error.failure, ...identity };
	}
	if (error instanceof AuthoringAdmissionError) {
		return { code: error.reason, message: "Authoring admission is unavailable.", retryable: true, ...identity };
	}
	if (error instanceof VersionCursorError) {
		return {
			code: "invalid_input",
			message: "Version cursor is invalid or stale; restart versions without cursor.",
			retryable: false,
			...identity,
		};
	}
	if (error instanceof CatalogueCursorError) {
		return {
			code: "invalid_input",
			message: "Catalogue cursor is invalid or stale; restart listing without a cursor.",
			retryable: false,
			...identity,
		};
	}
	if (error instanceof HeadTextLimitError) {
		return { code: "unavailable", message: error.message, retryable: false, ...identity };
	}
	if (error instanceof InputValidationError) {
		return { code: "invalid_input", message: "Invalid artefact tool input.", retryable: false, ...identity };
	}
	if (error instanceof PublicationLimitError) {
		return {
			code: "limit_exceeded",
			message: "Artefact has reached its published version limit.",
			retryable: false,
			...identity,
		};
	}
	if (
		error instanceof InputLimitError ||
		error instanceof DraftDirectoryLimitError ||
		error instanceof PublicationOperationLimitError ||
		error instanceof ReferenceLimitError
	) {
		return { code: "limit_exceeded", message: "Artefact operation exceeds a limit.", retryable: false, ...identity };
	}
	if (
		error instanceof BindingCreateConflictError ||
		error instanceof BindingCheckoutConflictError ||
		error instanceof CopyAttachmentConflictError ||
		error instanceof ReferenceAttachmentConflictError ||
		error instanceof PublicationConflictError
	) {
		return {
			code: "conflict",
			message: "Artefact operation conflicts with current state.",
			retryable: false,
			...identity,
		};
	}
	if (error instanceof DraftSourceChangedError) {
		return { code: "source_changed", message: "The authoring source changed.", retryable: false, ...identity };
	}
	if (error instanceof AuthoringReadMissingError) {
		return {
			code: "missing",
			message:
				error.reason === "binding" ? "Artefact binding was not found." : "Artefact binding has no published version.",
			retryable: false,
			...identity,
		};
	}
	if (error instanceof PublishedReferenceMissingError) {
		return { code: "missing", message: "Artefact version was not found.", retryable: false, ...identity };
	}
	if (error instanceof PublicationOperationMissingError) {
		return { code: "missing", message: "Artefact operation was not found.", retryable: false, ...identity };
	}
	if (
		error instanceof AuthoringCallCancelledError ||
		error instanceof LockCancelledError ||
		error instanceof ArtefactToolCancelledError ||
		(error instanceof AtomicFileError && error.kind === "cancelled")
	) {
		return { code: "cancelled", message: "Artefact operation was cancelled.", retryable: true, ...identity };
	}
	if (error instanceof LockTimeoutError) {
		return { code: "timeout", message: "Artefact operation timed out.", retryable: true, ...identity };
	}
	if (error instanceof StorageIoError) {
		return { code: "io", message: "Artefact storage is unavailable.", retryable: true, ...identity };
	}
	return {
		code: "unavailable",
		message: "Artefact tool result is unavailable; inspect operations before retrying.",
		retryable: true,
		...identity,
	};
}

type ToolResult = AgentToolResult<unknown>;

function resultOf(value: unknown, toolCallId: string, scope?: ToolOperationScope): ToolResult {
	validateArtefactToolOutput(value);
	// Pi persists details and text, not structuredContent. These are detached copies, not another receipt store.
	const serialised = JSON.stringify(value, undefined, 2);
	return {
		content: [{ type: "text", text: serialised }],
		structuredContent: structuredClone(value),
		details: {
			schemaVersion: 1,
			tool: "artefact",
			toolCallId,
			...(scope === undefined ? {} : { scope: { ...scope } }),
			result: structuredClone(value),
		},
		...(dataFields(value).get("ok") === false ? { isError: true } : {}),
	};
}

function successResult(action: unknown, value: unknown, toolCallId: string, scope: ToolOperationScope): ToolResult {
	try {
		return resultOf({ schemaVersion: 1, ok: true, action, value }, toolCallId, scope);
	} catch (error) {
		throw new ArtefactToolOutputError(errorCause(error));
	}
}

function galleryOpenValue(scope: Scope, launch: GalleryLaunchResult | "not-requested") {
	return launch === "opened"
		? { kind: "gallery", launch }
		: { kind: "gallery", launch, instruction: galleryLaunchInstruction(scope) };
}

function requestedGalleryScope(fields: ReadonlyMap<string, unknown>): Scope | undefined {
	if (fields.get("action") !== "open") {
		return undefined;
	}
	const target = dataFields(fields.get("target"));
	if (target.get("kind") !== "gallery") {
		return undefined;
	}
	const scope = target.get("scope");
	if (scope !== "session" && scope !== "workspace" && scope !== "global") {
		throw new InputValidationError("Invalid gallery scope");
	}
	return scope;
}

function encodeBoundedRead(snapshot: ReadonlyDeep<ReadSnapshot>) {
	const { files: maxFiles, versionBytes } = DEFAULT_FILE_INPUT_LIMITS;
	let remaining = versionBytes;
	const files: (typeof snapshot.files)[number][] = [];
	for (const file of snapshot.files) {
		const bytes = file.data.byteLength;
		if (file.info.bytes !== bytes) {
			throw new ArtefactToolOutputError(new InputValidationError("Read content does not match its reported size"));
		}
		if (files.length < maxFiles && bytes <= remaining) {
			files.push(file);
			remaining -= bytes;
		}
	}
	return encodeWireReadSnapshot({
		version: snapshot.version,
		files,
		truncated: snapshot.truncated || files.length !== snapshot.files.length,
	});
}

async function invokeAuthoring(
	client: Readonly<ArtefactToolClient>,
	fields: ReadonlyMap<string, unknown>,
	mutation: { readonly operationId?: OperationId; readonly signal?: Readonly<AbortSignal> },
): Promise<unknown> {
	const options: CallOptions = mutation.signal === undefined ? {} : { signal: mutation.signal };
	switch (fields.get("action")) {
		case "create": {
			return client.create(
				{
					format: fields.get("format"),
					title: fields.get("title"),
					description: fields.get("description"),
					feedback: "pi",
				},
				mutation,
			);
		}
		case "attach": {
			return client.attach({ ref: fields.get("ref"), mode: fields.get("mode"), feedback: "pi" }, mutation);
		}
		case "checkout": {
			return client.checkout(
				{
					bindingId: fields.get("bindingId"),
					expectedBindingGeneration: fields.get("expectedBindingGeneration"),
					ref: fields.get("ref"),
				},
				mutation,
			);
		}
		case "versions": {
			return client.versions(
				{
					artefactId: fields.get("artefactId"),
					...(fields.has("cursor") ? { cursor: fields.get("cursor") } : {}),
					...(fields.has("limit") ? { limit: fields.get("limit") } : {}),
				},
				options,
			);
		}
		case "list": {
			return client.list(
				{
					scope: fields.get("scope"),
					...(fields.has("query") ? { query: fields.get("query") } : {}),
					...(fields.has("cursor") ? { cursor: fields.get("cursor") } : {}),
					...(fields.has("limit") ? { limit: fields.get("limit") } : {}),
				},
				options,
			);
		}
		case "publish": {
			return client.publish(
				{
					bindingId: fields.get("bindingId"),
					expectedBindingGeneration: fields.get("expectedBindingGeneration"),
					versionDescription: fields.get("versionDescription"),
					source: fields.get("source"),
					...(fields.has("base_version") ? { base_version: fields.get("base_version") } : {}),
					...(fields.has("app_data") ? { appData: fields.get("app_data") } : {}),
					...(fields.has("title") ? { title: fields.get("title") } : {}),
				},
				mutation,
			);
		}
		case "open": {
			return client.open(
				{
					target: fields.get("target"),
					viewer: fields.get("viewer"),
					...(fields.has("launch") ? { launch: fields.get("launch") } : {}),
				},
				options,
			);
		}
		case "read": {
			return encodeBoundedRead(
				await client.read(
					{
						target: fields.get("target"),
						...(fields.has("paths") ? { paths: fields.get("paths") } : {}),
						...(fields.has("limitBytes") ? { limitBytes: fields.get("limitBytes") } : {}),
					},
					options,
				),
			);
		}
		case "bindings": {
			return client.bindingsPage(
				{
					...(fields.has("cursor") ? { cursor: fields.get("cursor") } : {}),
					...(fields.has("limit") ? { limit: fields.get("limit") } : {}),
				},
				options,
			);
		}
		case "operations": {
			return client.operationsPage(
				{
					...(fields.has("cursor") ? { cursor: fields.get("cursor") } : {}),
					...(fields.has("limit") ? { limit: fields.get("limit") } : {}),
					...(fields.has("status") ? { status: fields.get("status") } : {}),
				},
				options,
			);
		}
		case "operation": {
			return client.operation(mutation.operationId, options);
		}
		case "reconcile": {
			return client.reconcile(mutation.operationId, options);
		}
		default: {
			throw new InputValidationError("Invalid artefact action");
		}
	}
}

/** Internal registration; no storage startup, shell transport or agent turn is performed here. */
export function registerArtefactTool(
	pi: Readonly<Pick<ExtensionAPI, "registerTool">>,
	options: ArtefactToolOptions,
): void {
	const definition: ToolDefinition = {
		name: "artefact",
		label: "Artefact",
		namespace: { name: "pi-artefacts", description: "Local HTML artefact authoring" },
		promptSnippet: "Create and recover local HTML artefact drafts; inspect published versions",
		promptGuidelines: [
			"Author artefacts as HTML with `index.html` at the root of the draft.",
			"Use the draft directory from the tool result. Keep supporting files inside it and use relative paths in the HTML.",
			"If a tool response is lost, inspect `bindings` and `operations` before repeating a mutation.",
			"Use publish `app_data: true` to opt in to local application data. Omission preserves the previous head setting (off on first publish); false disables access without deleting records. Opt-in does not grant access.",
			"Use `versions` with an artefactId to page published metadata; restart without cursor if it becomes invalid or stale.",
		],
		description: `Create, attach or check out HTML drafts in Pi. Publish drafts or UTF-8/base64 files. ${publicationGuidance} Read published content, open the exact publication source or browse a read-only gallery with target {kind:'gallery', scope:'session'|'workspace'|'global'}. Optional launch requests use the host opener when available. Gallery results never include the URL; if not launched, follow the instructions for the local /artefacts gallery command. List canonical artefact metadata by session, workspace or global provenance, with optional query, cursor and limit (1–100). Nonempty queries search title, description and checked static body text from the current head's index.html within work limits. Empty queries read metadata only. Listing grants no binding or feedback authority. Inspect bindings and operations, reconcile a known operation, or page published version metadata by artefactId. Use Pi file tools on the returned authoring paths. Omitted base_version asserts no published head. Reuse operation_id when retrying a mutation.`,
		parameters: artefactToolParameters,
		outputSchema: artefactToolOutputSchema,
		executionMode: "sequential",
		async execute(toolCallId, params: unknown, signal, _onUpdate, ctx) {
			const recovery: {
				operationId?: OperationId;
				scope?: ToolOperationScope;
				galleryScope?: Scope;
				gallery?: AdmittedGalleryLaunch;
			} = {};
			try {
				// Pi's tool_call hooks may replace arguments after its initial schema validation.
				validateArtefactToolInput(params);
				const fields = new Map(dataFields(params));
				const galleryScope = requestedGalleryScope(fields);
				if (galleryScope !== undefined) {
					recovery.galleryScope = galleryScope;
				}
				if (fields.get("action") === "publish") {
					const source = dataFields(fields.get("source"));
					if (source.get("kind") === "files") {
						fields.set("source", { kind: "files", files: decodeWireFiles(source.get("files")) });
					}
				}
				if (signal?.aborted === true) {
					throw new ArtefactToolCancelledError();
				}
				const { scope, client } = options.resolve(ctx);
				recovery.scope = scope;
				const action = fields.get("action");
				if (galleryScope !== undefined) {
					if (fields.get("launch") !== true) {
						return successResult(action, galleryOpenValue(galleryScope, "not-requested"), toolCallId, scope);
					}
					const gallery = client.admitGalleryLaunch(galleryScope, signal === undefined ? {} : { signal });
					recovery.gallery = gallery;
					const launch = await gallery.launch();
					const result = successResult(action, galleryOpenValue(galleryScope, launch), toolCallId, scope);
					gallery.accept(launch);
					return result;
				}
				if (action === "create" || action === "attach" || action === "checkout" || action === "publish") {
					({ operationId: recovery.operationId } = resolveToolOperationKey(scope, {
						toolCallId,
						...(fields.has("operation_id") ? { operation_id: fields.get("operation_id") } : {}),
					}));
				} else if (action === "operation" || action === "reconcile") {
					({ operationId: recovery.operationId } = resolveToolOperationKey(scope, {
						toolCallId,
						operation_id: fields.get("operation_id"),
					}));
				}
				const value = await invokeAuthoring(client, fields, {
					...(recovery.operationId === undefined ? {} : { operationId: recovery.operationId }),
					...(signal === undefined ? {} : { signal }),
				});
				return successResult(action, value, toolCallId, scope);
			} catch (error) {
				if (recovery.gallery !== undefined) {
					await recovery.gallery.revoke();
				}
				const cause = errorCause(error);
				try {
					options.onDiagnostic?.(cause);
				} catch {
					// Diagnostic observers cannot replace a committed receipt or its recoverable failure.
				}
				const failure = failureOf(cause, recovery.operationId);
				return resultOf(
					{
						schemaVersion: 1,
						ok: false,
						error:
							recovery.galleryScope === undefined
								? failure
								: {
										code: failure.code,
										retryable: failure.retryable,
										message: `Artefact gallery could not be opened. ${galleryLaunchInstruction(recovery.galleryScope)}`,
									},
					},
					toolCallId,
					recovery.scope,
				);
			}
		},
	};
	pi.registerTool(definition);
}
