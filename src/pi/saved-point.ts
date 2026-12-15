import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";

import type { ExtensionContext, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import type { ReviewAncestryPoint, ReviewSavedFile, ReviewSavedPoint } from "../domain/exact-review-draft.ts";
import { hasFileErrorCode } from "../storage/atomic-errors.ts";
import { errorCause, UnsupportedFilesystemError } from "../storage/errors.ts";
import { withClosedHandle } from "../storage/sealed-tree-io.ts";
import type {
	PiSavedPointDescriptor,
	PiSavedPointIo,
	PiSavedPointNamedFile,
	PiSavedPointStat,
} from "./saved-point-io.ts";

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 32_768;
const SESSION_FORMAT = 3;

export type PiSavedPointManager = Readonly<
	Pick<ExtensionContext["sessionManager"], "getSessionFile" | "getSessionId" | "getHeader" | "getLeafId" | "getEntry">
>;
type ActiveManager = () => PiSavedPointManager | undefined;

type PiSavedPointFileIdentity = ReviewSavedFile;

export interface PiSavedPointEvidence extends ReviewSavedPoint {
	readonly status: "observed";
}

export type PiSavedPointObservation =
	| { readonly status: "missing"; readonly reason: "no-manager" | "no-file" | "no-leaf" | "leaf-not-on-disk" }
	| PiSavedPointEvidence;

interface ExpectedCustomEntry {
	readonly id: string;
	readonly customType: string;
	readonly data: unknown;
}

interface PiSavedPointOptions {
	/** For final use, pass the original lifecycle's signal, revoked even if the active point returns. */
	readonly signal?: Readonly<AbortSignal>;
	/** Cancel the observation without revoking a proof reused by later requests. */
	readonly observationSignal?: Readonly<AbortSignal>;
	/** Pin an earlier observed file instance. A matching point in a replacement does not rebind it. */
	readonly expectedFile?: PiSavedPointFileIdentity;
	readonly expectedCustomEntry?: ExpectedCustomEntry;
	/** Final use must be synchronous here. The evidence itself grants no authority and the fence is not a file lock. */
	readonly atFence?: (evidence: PiSavedPointEvidence, recheck: () => undefined) => undefined;
}

export class PiSavedPointError extends Error {
	override readonly name = "PiSavedPointError";
	readonly kind:
		| "cancelled"
		| "unsupported-filesystem"
		| "unsafe-path"
		| "unsafe-file"
		| "file-changed"
		| "manager-changed"
		| "malformed"
		| "mismatch"
		| "limit"
		| "io";

	constructor(kind: PiSavedPointError["kind"], options?: Readonly<ErrorOptions>) {
		super(`Pi saved-point evidence: ${kind}`, options);
		this.kind = kind;
	}
}

interface PiHead {
	readonly manager: PiSavedPointManager;
	readonly path: string;
	readonly sessionId: string;
	readonly header: Readonly<SessionHeader>;
	readonly leafId: string;
	readonly leaf: ReadonlyDeep<SessionEntry>;
}

interface CapturedEntry {
	readonly entry: ReadonlyDeep<SessionEntry>;
	readonly parentId: string | null;
}

function checkCancelled(signal: Readonly<AbortSignal> | undefined): void {
	if (signal?.aborted === true) {
		throw new PiSavedPointError("cancelled", { cause: errorCause(signal.reason) });
	}
}

function checkCurrentHead(active: ActiveManager, head: PiHead): void {
	try {
		const manager = active();
		if (
			manager === head.manager &&
			manager.getSessionFile() === head.path &&
			manager.getSessionId() === head.sessionId &&
			manager.getHeader() === head.header &&
			manager.getLeafId() === head.leafId &&
			manager.getEntry(head.leafId) === head.leaf
		) {
			return;
		}
	} catch (error) {
		throw new PiSavedPointError("manager-changed", { cause: errorCause(error) });
	}
	throw new PiSavedPointError("manager-changed");
}

function captureAncestry(
	manager: Pick<PiSavedPointManager, "getEntry">,
	leafId: string,
): ReadonlyMap<string, CapturedEntry> {
	const entries = new Map<string, CapturedEntry>();
	let id: string | null = leafId;
	// The public getBranch() walk is unbounded, including when a loaded file has a parent cycle.
	while (id !== null) {
		if (entries.size >= MAX_ENTRIES) {
			throw new PiSavedPointError("limit");
		}
		const entry = manager.getEntry(id);
		if (!entry || entry.id !== id || entries.has(id) || (entry.parentId !== null && !nonempty(entry.parentId))) {
			throw new PiSavedPointError("malformed");
		}
		const { parentId } = entry;
		entries.set(id, { entry, parentId });
		id = parentId;
	}
	return entries;
}

export function boundedPiAncestry(
	manager: Pick<PiSavedPointManager, "getEntry">,
	leafId: string | null,
): readonly ReadonlyDeep<SessionEntry>[] {
	if (leafId === null) {
		return [];
	}
	return Array.from(captureAncestry(manager, leafId).values(), ({ entry }) => entry).toReversed();
}

function checkCurrentAncestry(manager: PiSavedPointManager, ancestry: ReadonlyMap<string, CapturedEntry>): void {
	for (const [id, captured] of ancestry) {
		if (
			manager.getEntry(id) !== captured.entry ||
			captured.entry.id !== id ||
			captured.entry.parentId !== captured.parentId
		) {
			throw new PiSavedPointError("manager-changed");
		}
	}
}

function fileIdentity(path: string, stat: PiSavedPointStat): PiSavedPointFileIdentity {
	const { dev, ino, birthtimeNs } = stat;
	if (!stat.isFile() || dev <= 0n || ino <= 0n || birthtimeNs <= 0n) {
		throw new PiSavedPointError("unsafe-file");
	}
	return { path, dev: dev.toString(), ino: ino.toString(), birthtimeNs: birthtimeNs.toString() };
}

function namedIdentity(path: string, named: PiSavedPointNamedFile): PiSavedPointFileIdentity {
	if (path !== named.canonicalPath) {
		throw new PiSavedPointError("unsafe-path");
	}
	return fileIdentity(path, named.stat);
}

function savedPointIoFailure(error: unknown): PiSavedPointError {
	return error instanceof PiSavedPointError
		? error
		: new PiSavedPointError(error instanceof UnsupportedFilesystemError ? "unsupported-filesystem" : "io", {
				cause: errorCause(error),
			});
}

export function pinPiSavedPointFile(path: string, io: PiSavedPointIo): PiSavedPointFileIdentity | undefined {
	if (!isAbsolute(path) || path !== normalize(path) || path.includes("\0")) {
		throw new PiSavedPointError("unsafe-path");
	}
	try {
		return Object.freeze(namedIdentity(path, io.inspectAtFence(path)));
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return undefined;
		}
		throw savedPointIoFailure(error);
	}
}

function requireFile(actual: PiSavedPointFileIdentity, expected: PiSavedPointFileIdentity): void {
	if (
		actual.path !== expected.path ||
		actual.dev !== expected.dev ||
		actual.ino !== expected.ino ||
		actual.birthtimeNs !== expected.birthtimeNs
	) {
		throw new PiSavedPointError("file-changed");
	}
}

function requireMount(actual: PiSavedPointStat, expected: PiSavedPointStat): void {
	if (actual.mountId !== expected.mountId) {
		throw new PiSavedPointError("file-changed");
	}
}

function requireReadStamp(actual: PiSavedPointStat, expected: PiSavedPointStat): void {
	requireMount(actual, expected);
	// Mutable metadata is only a short-lived I/O/fence stamp, never saved file identity.
	if (actual.size !== expected.size || actual.mtimeNs !== expected.mtimeNs || actual.ctimeNs !== expected.ctimeNs) {
		throw new PiSavedPointError("file-changed");
	}
}

function checkFence(
	active: ActiveManager,
	head: PiHead,
	file: PiSavedPointFileIdentity,
	stamp: PiSavedPointStat,
	io: PiSavedPointIo,
	signal: Readonly<AbortSignal> | undefined,
): void {
	checkCancelled(signal);
	checkCurrentHead(active, head);
	try {
		const named = io.inspectAtFence(file.path);
		requireFile(namedIdentity(file.path, named), file);
		requireReadStamp(named.stat, stamp);
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			throw new PiSavedPointError("file-changed", { cause: errorCause(error) });
		}
		throw error;
	}
	checkCancelled(signal);
}

async function readDescriptor(
	descriptor: PiSavedPointDescriptor,
	expected: PiSavedPointFileIdentity,
	original: PiSavedPointStat,
	signal: Readonly<AbortSignal> | undefined,
): Promise<{ readonly bytes: Uint8Array; readonly file: PiSavedPointFileIdentity; readonly stamp: PiSavedPointStat }> {
	checkCancelled(signal);
	const stamp = await descriptor.stat();
	checkCancelled(signal);
	const file = fileIdentity(expected.path, stamp);
	requireFile(file, expected);
	requireMount(stamp, original);
	if (stamp.size <= 0n) {
		throw new PiSavedPointError("malformed");
	}
	if (stamp.size > BigInt(MAX_BYTES)) {
		throw new PiSavedPointError("limit");
	}
	const bytes = await descriptor.read(Number(stamp.size));
	checkCancelled(signal);
	if (bytes.byteLength !== Number(stamp.size)) {
		throw new PiSavedPointError("file-changed");
	}
	const final = await descriptor.stat();
	checkCancelled(signal);
	requireFile(fileIdentity(expected.path, final), file);
	requireReadStamp(final, stamp);
	return { bytes, file: Object.freeze(file), stamp };
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function strings(row: Readonly<Record<string, unknown>>, ...fields: readonly string[]): boolean {
	return fields.every((field) => typeof row[field] === "string");
}

function entryShape(row: Readonly<Record<string, unknown>>): boolean {
	switch (row["type"]) {
		case "message": {
			return object(row["message"]) && nonempty(row["message"]["role"]);
		}
		case "thinking_level_change": {
			return strings(row, "thinkingLevel");
		}
		case "model_change": {
			return strings(row, "provider", "modelId");
		}
		case "usage": {
			return strings(row, "kind", "provider", "model") && object(row["usage"]);
		}
		case "compaction": {
			return strings(row, "summary", "firstKeptEntryId") && typeof row["tokensBefore"] === "number";
		}
		case "branch_summary": {
			return strings(row, "fromId", "summary");
		}
		case "custom": {
			return strings(row, "customType");
		}
		case "custom_message": {
			return (
				strings(row, "customType") &&
				(typeof row["content"] === "string" || Array.isArray(row["content"])) &&
				typeof row["display"] === "boolean"
			);
		}
		case "context_edit": {
			const { replacement } = row;
			return (
				strings(row, "targetId") &&
				(replacement === null ||
					(object(replacement) &&
						(typeof replacement["content"] === "string" || Array.isArray(replacement["content"]))))
			);
		}
		case "label": {
			return strings(row, "targetId") && (!Object.hasOwn(row, "label") || typeof row["label"] === "string");
		}
		case "session_info": {
			return !Object.hasOwn(row, "name") || typeof row["name"] === "string";
		}
		default: {
			return false;
		}
	}
}

/** Compare to bounded disk JSON without invoking the live entry's getters or toJSON hooks. */
function matchesDiskJson(live: unknown, disk: unknown): boolean {
	if (live === disk) {
		return true;
	}
	if (Array.isArray(disk)) {
		return (
			Array.isArray(live) &&
			live.length === disk.length &&
			disk.every((value: unknown, index) => {
				const item = Object.getOwnPropertyDescriptor(live, index);
				return item !== undefined && "value" in item && matchesDiskJson(item.value, value);
			})
		);
	}
	if (!object(disk) || !object(live)) {
		return false;
	}
	const prototype: unknown = Object.getPrototypeOf(live);
	if (prototype !== Object.prototype && prototype !== null) {
		return false;
	}
	let count = 0;
	const diskCount = Object.keys(disk).length;
	for (const field in live) {
		if (!Object.hasOwn(live, field)) {
			continue;
		}
		const item = Object.getOwnPropertyDescriptor(live, field);
		if (!item || !("value" in item)) {
			return false;
		}
		if (
			item.value !== undefined &&
			(++count > diskCount || !Object.hasOwn(disk, field) || !matchesDiskJson(item.value, disk[field]))
		) {
			return false;
		}
	}
	return count === diskCount;
}

function checkedRow(line: string): Readonly<Record<string, unknown>> {
	const value: unknown = JSON.parse(line);
	// Pi session format v3 writes one JSON.stringify record per LF, with no omitted or duplicate rows or keys.
	if (!object(value) || JSON.stringify(value) !== line) {
		throw new PiSavedPointError("malformed");
	}
	return value;
}

function checkDisk(
	bytes: Readonly<Uint8Array>,
	head: PiHead,
	ancestry: ReadonlyMap<string, CapturedEntry>,
	expected: ExpectedCustomEntry | undefined,
): { readonly leaf: ReviewAncestryPoint; readonly recheck: () => void } | undefined {
	try {
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		let start = text.indexOf("\n");
		if (start < 0 || !text.endsWith("\n")) {
			throw new PiSavedPointError("malformed");
		}
		const headerLine = text.slice(0, start);
		const header = checkedRow(headerLine);
		if (
			header["type"] !== "session" ||
			header["version"] !== SESSION_FORMAT ||
			!nonempty(header["id"]) ||
			!nonempty(header["timestamp"]) ||
			!strings(header, "cwd") ||
			(Object.hasOwn(header, "parentSession") && !strings(header, "parentSession"))
		) {
			throw new PiSavedPointError("malformed");
		}
		if (header["id"] !== head.sessionId || !matchesDiskJson(head.header, header)) {
			throw new PiSavedPointError("mismatch");
		}
		const digest = createHash("sha256").update(headerLine).update("\n");
		const seen = new Set<string>();
		const matched: { readonly live: CapturedEntry; readonly row: Readonly<Record<string, unknown>> }[] = [];
		let leaf: ReviewAncestryPoint | undefined = undefined;
		let matchedCustomEntry = expected === undefined;
		start++;
		while (start < text.length) {
			if (seen.size >= MAX_ENTRIES) {
				throw new PiSavedPointError("limit");
			}
			const end = text.indexOf("\n", start);
			const line = text.slice(start, end);
			const row = checkedRow(line);
			const { id, parentId: parent } = row;
			if (
				!nonempty(id) ||
				seen.has(id) ||
				(parent !== null && (!nonempty(parent) || !seen.has(parent))) ||
				!nonempty(row["timestamp"]) ||
				!entryShape(row)
			) {
				throw new PiSavedPointError("malformed");
			}
			seen.add(id);
			const live = ancestry.get(id);
			if (live) {
				if (parent !== live.parentId || !matchesDiskJson(live.entry, row)) {
					throw new PiSavedPointError("mismatch");
				}
				// Parents precede children, so only matching ancestry rows reach the digest in root-to-leaf order.
				digest.update(line).update("\n");
				if (id === head.leafId) {
					leaf = { leafId: id, ancestryDigest: digest.digest("hex") };
				}
				matched.push({ live, row });
				if (id === expected?.id) {
					matchedCustomEntry =
						row["type"] === "custom" &&
						row["customType"] === expected.customType &&
						matchesDiskJson(expected.data, row["data"]);
				}
			}
			start = end + 1;
		}
		if (matched.length !== ancestry.size || leaf === undefined) {
			return undefined;
		}
		if (!matchedCustomEntry) {
			throw new PiSavedPointError("mismatch");
		}
		return {
			leaf,
			recheck: () => {
				// Pi returns live entry objects; reference equality alone does not recheck their JSON values.
				if (
					!matchesDiskJson(head.header, header) ||
					matched.some(({ live, row }) => !matchesDiskJson(live.entry, row))
				) {
					throw new PiSavedPointError("mismatch");
				}
			},
		};
	} catch (error) {
		if (error instanceof PiSavedPointError) {
			throw error;
		}
		throw new PiSavedPointError("malformed", { cause: errorCause(error) });
	}
}

async function inspectOriginal(
	active: ActiveManager,
	head: PiHead,
	io: PiSavedPointIo,
	{ signal, expectedFile }: PiSavedPointOptions,
): Promise<PiSavedPointNamedFile | undefined> {
	try {
		return await io.inspect(head.path);
	} catch (error) {
		if (!hasFileErrorCode(error, "ENOENT")) {
			throw error;
		}
		if (expectedFile) {
			throw new PiSavedPointError("file-changed", { cause: errorCause(error) });
		}
		checkCancelled(signal);
		checkCurrentHead(active, head);
		return undefined;
	}
}

/** Read-only proof for the actual active raw leaf; no cursor, flush or persistence acknowledgement from Pi. */
export async function observePiSavedPoint(
	active: ActiveManager,
	io: PiSavedPointIo,
	options: PiSavedPointOptions = {},
): Promise<PiSavedPointObservation> {
	const { signal: lifetime, observationSignal, atFence } = options;
	const signal =
		lifetime !== undefined && observationSignal !== undefined
			? AbortSignal.any([lifetime, observationSignal])
			: (lifetime ?? observationSignal);
	const readOptions = signal === undefined ? options : { ...options, signal };
	let observed:
		| {
				readonly evidence: PiSavedPointEvidence;
				readonly recheck: () => undefined;
		  }
		| undefined = undefined;
	try {
		checkCancelled(signal);
		const manager = active();
		if (!manager) {
			return { status: "missing", reason: "no-manager" };
		}
		const leafId = manager.getLeafId();
		if (leafId === null) {
			return { status: "missing", reason: "no-leaf" };
		}
		const path = manager.getSessionFile();
		if (path === undefined) {
			return { status: "missing", reason: "no-file" };
		}
		if (!isAbsolute(path) || path !== normalize(path) || path.includes("\0")) {
			throw new PiSavedPointError("unsafe-path");
		}
		const ancestry = captureAncestry(manager, leafId);
		const leaf = ancestry.get(leafId)?.entry;
		const header = manager.getHeader();
		if (!leaf || !header) {
			throw new PiSavedPointError("malformed");
		}
		const head = { manager, path, sessionId: manager.getSessionId(), header, leafId, leaf };
		const named = await inspectOriginal(active, head, io, readOptions);
		if (!named) {
			return { status: "missing", reason: "no-file" };
		}
		checkCancelled(signal);
		if (path !== named.canonicalPath) {
			throw new PiSavedPointError("unsafe-path");
		}
		await io.admit(path);
		checkCancelled(signal);
		const original = fileIdentity(path, named.stat);
		if (options.expectedFile) {
			requireFile(original, options.expectedFile);
		}
		const descriptor = await io.open(path);
		const { bytes, file, stamp } = await withClosedHandle(descriptor, () =>
			readDescriptor(descriptor, original, named.stat, signal),
		);
		checkCancelled(signal);
		checkCurrentHead(active, head);
		checkCurrentAncestry(manager, ancestry);
		const disk = checkDisk(bytes, head, ancestry, options.expectedCustomEntry);
		checkFence(active, head, file, stamp, io, signal);
		if (disk === undefined) {
			return { status: "missing", reason: "leaf-not-on-disk" };
		}
		observed = {
			evidence: Object.freeze({
				status: "observed",
				file,
				point: Object.freeze({ sessionId: head.sessionId, ...disk.leaf }),
			}),
			recheck: (): undefined => {
				try {
					checkFence(active, head, file, stamp, io, lifetime);
					checkCurrentAncestry(manager, ancestry);
					disk.recheck();
					checkCancelled(lifetime);
				} catch (error) {
					throw savedPointIoFailure(error);
				}
			},
		};
	} catch (error) {
		throw savedPointIoFailure(error);
	}
	atFence?.(observed.evidence, observed.recheck);
	return observed.evidence;
}
