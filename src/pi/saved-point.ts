import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";

import type { ExtensionContext, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { parseIdentifier } from "../api/identifiers.ts";
import type { BatchId } from "../api/types.ts";
import type { ReviewAncestryPoint, ReviewSavedFile, ReviewSavedPoint } from "../domain/exact-review-draft.ts";
import { hasFileErrorCode } from "../storage/atomic-errors.ts";
import { errorCause, UnsupportedFilesystemError } from "../storage/errors.ts";
import { withClosedHandle } from "../storage/sealed-tree-io.ts";
import type { PiFeedbackTarget } from "./feedback-delivery.ts";
import type {
	PiSavedPointDescriptor,
	PiSavedPointIo,
	PiSavedPointNamedFile,
	PiSavedPointStat,
} from "./saved-point-io.ts";

const CHUNK_BYTES = 64 * 1024;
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

interface ObservedFeedback {
	readonly target: PiFeedbackTarget;
	readonly entryId: string | undefined;
}

export type PiSavedPointRecheck = (feedback?: ObservedFeedback) => undefined;

interface PiSavedPointOptions {
	readonly cache?: PiSavedPointCache;
	/** For final use, pass the original lifecycle's signal, revoked even if the active point returns. */
	readonly signal?: Readonly<AbortSignal>;
	/** Cancel the observation without revoking a proof reused by later requests. */
	readonly observationSignal?: Readonly<AbortSignal>;
	/** Pin an earlier observed file instance. A matching point in a replacement does not rebind it. */
	readonly expectedFile?: PiSavedPointFileIdentity;
	readonly expectedCustomEntry?: ExpectedCustomEntry;
	readonly feedbackOrigin?: ReviewAncestryPoint;
	/** Final use must be synchronous here. The evidence itself grants no authority and the fence is not a file lock. */
	readonly atFence?: (
		evidence: PiSavedPointEvidence,
		recheck: PiSavedPointRecheck,
		ancestors: Iterable<ReviewAncestryPoint>,
	) => undefined;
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
	readonly id: string;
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

function captureAncestry(manager: Pick<PiSavedPointManager, "getEntry">, leafId: string): readonly CapturedEntry[] {
	const entries: CapturedEntry[] = [];
	const seen = new Set<string>();
	let id: string | null = leafId;
	// Pi's getBranch() does not detect parent cycles in loaded files.
	while (id !== null) {
		const entry = manager.getEntry(id);
		if (!entry || entry.id !== id || seen.has(id) || (entry.parentId !== null && !nonempty(entry.parentId))) {
			throw new PiSavedPointError("malformed");
		}
		const { parentId } = entry;
		seen.add(id);
		entries.push({ id, entry, parentId });
		id = parentId;
	}
	return entries.toReversed();
}

export function checkedPiAncestry(
	manager: Pick<PiSavedPointManager, "getEntry">,
	leafId: string | null,
): readonly ReadonlyDeep<SessionEntry>[] {
	if (leafId === null) {
		return [];
	}
	return captureAncestry(manager, leafId).map(({ entry }) => entry);
}

function checkCurrentAncestry(manager: PiSavedPointManager, ancestry: readonly CapturedEntry[]): void {
	for (const captured of ancestry) {
		const { id } = captured;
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

function sameFile(actual: PiSavedPointFileIdentity, expected: PiSavedPointFileIdentity): boolean {
	return (
		actual.path === expected.path &&
		actual.dev === expected.dev &&
		actual.ino === expected.ino &&
		actual.birthtimeNs === expected.birthtimeNs
	);
}

function requireFile(actual: PiSavedPointFileIdentity, expected: PiSavedPointFileIdentity): void {
	if (!sameFile(actual, expected)) {
		throw new PiSavedPointError("file-changed");
	}
}

function requireMount(actual: PiSavedPointStat, expected: PiSavedPointStat): void {
	if (actual.mountId !== expected.mountId) {
		throw new PiSavedPointError("file-changed");
	}
}

function sameReadStamp(actual: PiSavedPointStat, expected: PiSavedPointStat): boolean {
	return (
		actual.mountId === expected.mountId &&
		actual.size === expected.size &&
		actual.mtimeNs === expected.mtimeNs &&
		actual.ctimeNs === expected.ctimeNs
	);
}

function requireReadStamp(actual: PiSavedPointStat, expected: PiSavedPointStat): void {
	if (!sameReadStamp(actual, expected)) {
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

function chunks(
	descriptor: PiSavedPointDescriptor,
	size: bigint,
	signal: Readonly<AbortSignal> | undefined,
): AsyncIterable<Uint8Array> {
	let remaining = size;
	return {
		[Symbol.asyncIterator]: () => ({
			next: async () => {
				checkCancelled(signal);
				const maximum = Math.min(CHUNK_BYTES, Number(remaining + 1n));
				const value = await descriptor.read(maximum);
				checkCancelled(signal);
				if (remaining === 0n && value.byteLength === 0) {
					return { done: true, value: undefined };
				}
				if (value.byteLength === 0 || value.byteLength > maximum || BigInt(value.byteLength) > remaining) {
					throw new PiSavedPointError("file-changed");
				}
				remaining -= BigInt(value.byteLength);
				return { done: false, value };
			},
		}),
	};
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

/** Compare with disk JSON without invoking the live entry's getters or toJSON hooks. */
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

interface SavedFeedbackEntry {
	readonly id: string;
	readonly parentId: string | null;
	readonly contentDigest: string;
	readonly display: unknown;
	readonly details: unknown;
}

class SavedFeedback {
	readonly #entries = new Map<BatchId, SavedFeedbackEntry | "conflict">();
	readonly #unidentifiedParents = new Set<string>();

	add(id: string, parentId: string | null, row: Readonly<Record<string, unknown>>): void {
		if (row["type"] !== "custom_message" || row["customType"] !== "pi-artefacts:feedback") {
			return;
		}
		const { details } = row;
		const batch = parseIdentifier("batch", object(details) ? details["batchId"] : undefined);
		if (!batch.ok) {
			if (parentId !== null) {
				this.#unidentifiedParents.add(parentId);
			}
			return;
		}
		if (this.#entries.has(batch.value) || typeof row["content"] !== "string") {
			this.#entries.set(batch.value, "conflict");
			return;
		}
		this.#entries.set(batch.value, {
			id,
			parentId,
			contentDigest: createHash("sha256").update(row["content"], "utf16le").digest("hex"),
			display: row["display"],
			details,
		});
	}

	check({ target, entryId }: ObservedFeedback): void {
		const { message, leafId } = target;
		const entry = this.#entries.get(message.details.batchId);
		if (entry === "conflict" || entry?.id !== entryId || this.#unidentifiedParents.has(leafId)) {
			throw new PiSavedPointError("mismatch");
		}
		if (!entry) {
			return;
		}
		if (
			entry.parentId !== leafId ||
			entry.contentDigest !== createHash("sha256").update(message.content, "utf16le").digest("hex") ||
			entry.display !== message.display ||
			!matchesDiskJson(message.details, entry.details)
		) {
			throw new PiSavedPointError("mismatch");
		}
	}
}

interface BranchSnapshot {
	readonly feedback: SavedFeedback;
	readonly fileDigest: string;
	readonly header: Readonly<Record<string, unknown>>;
	readonly entries: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
	readonly ancestryDigest: string;
}

function verifiedAncestors(snapshot: BranchSnapshot, leafId: string): Iterable<ReviewAncestryPoint> {
	return Object.freeze({
		*[Symbol.iterator]() {
			// Only checkedRow guarantees that JSON.stringify reproduces the original bytes in disk key order.
			const digest = createHash("sha256").update(JSON.stringify(snapshot.header)).update("\n");
			for (const [id, row] of snapshot.entries) {
				if (id === leafId) {
					return;
				}
				digest.update(JSON.stringify(row)).update("\n");
				yield Object.freeze({ leafId: id, ancestryDigest: digest.copy().digest("hex") });
			}
		},
	});
}

function checkedHeader(line: string): Readonly<Record<string, unknown>> {
	const header = checkedRow(line);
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
	return header;
}

async function readRows(
	source: AsyncIterable<Uint8Array>,
	ancestry: readonly CapturedEntry[],
): Promise<BranchSnapshot> {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const selected = new Set(ancestry.map(({ id }) => id));
	const entries = new Map<string, Readonly<Record<string, unknown>>>();
	const feedback = new SavedFeedback();
	const seen = new Set<string>();
	const digest = createHash("sha256");
	const fileDigest = createHash("sha256");
	let header: Readonly<Record<string, unknown>> | undefined = undefined;
	let partial = "";
	let endsWithNewline = false;
	for await (const bytes of source) {
		fileDigest.update(bytes);
		endsWithNewline = bytes.at(-1) === 10;
		try {
			const text = decoder.decode(bytes, { stream: true });
			let start = 0;
			for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
				const line = partial + text.slice(start, end);
				start = end + 1;
				partial = "";
				if (!header) {
					header = checkedHeader(line);
					digest.update(line).update("\n");
					continue;
				}
				const row = checkedRow(line);
				const { id, parentId } = row;
				if (
					!nonempty(id) ||
					seen.has(id) ||
					(parentId !== null && (!nonempty(parentId) || !seen.has(parentId))) ||
					!nonempty(row["timestamp"]) ||
					!entryShape(row)
				) {
					throw new PiSavedPointError("malformed");
				}
				seen.add(id);
				// Another Pi manager can append feedback outside the active branch without updating this manager.
				feedback.add(id, parentId, row);
				if (selected.has(id)) {
					entries.set(id, row);
					digest.update(line).update("\n");
				}
			}
			partial += text.slice(start);
		} catch (error) {
			if (error instanceof PiSavedPointError) {
				throw error;
			}
			throw new PiSavedPointError("malformed", { cause: errorCause(error) });
		}
	}
	if (!header || !endsWithNewline) {
		throw new PiSavedPointError("malformed");
	}
	return {
		header,
		entries,
		feedback,
		ancestryDigest: digest.digest("hex"),
		fileDigest: fileDigest.digest("hex"),
	};
}

interface SavedBranch {
	readonly file: PiSavedPointFileIdentity;
	readonly stamp: PiSavedPointStat;
	readonly snapshot: BranchSnapshot;
}

async function hashFile(source: AsyncIterable<Uint8Array>): Promise<string> {
	const digest = createHash("sha256");
	for await (const bytes of source) {
		digest.update(bytes);
	}
	return digest.digest("hex");
}

export class PiSavedPointCache {
	#current: SavedBranch | undefined;

	async read(
		descriptor: PiSavedPointDescriptor,
		expected: PiSavedPointFileIdentity,
		original: PiSavedPointStat,
		ancestry: readonly CapturedEntry[],
		signal: Readonly<AbortSignal> | undefined,
	): Promise<SavedBranch> {
		checkCancelled(signal);
		const stamp = await descriptor.stat();
		checkCancelled(signal);
		const file = Object.freeze(fileIdentity(expected.path, stamp));
		requireFile(file, expected);
		requireMount(stamp, original);
		if (stamp.size <= 0n) {
			throw new PiSavedPointError("malformed");
		}
		const source = chunks(descriptor, stamp.size, signal);
		const snapshot = await this.#snapshot(source, file, stamp, ancestry);
		const final = await descriptor.stat();
		checkCancelled(signal);
		requireFile(fileIdentity(expected.path, final), file);
		requireReadStamp(final, stamp);
		this.#current = { file, stamp, snapshot };
		return this.#current;
	}

	async #snapshot(
		source: AsyncIterable<Uint8Array>,
		file: PiSavedPointFileIdentity,
		stamp: PiSavedPointStat,
		ancestry: readonly CapturedEntry[],
	): Promise<BranchSnapshot> {
		const current = this.#current;
		if (
			!current ||
			!sameFile(current.file, file) ||
			!sameReadStamp(current.stamp, stamp) ||
			current.snapshot.entries.size !== ancestry.length ||
			ancestry.some(({ id }) => !current.snapshot.entries.has(id))
		) {
			return readRows(source, ancestry);
		}
		// Rewriting a sibling can duplicate an ID from this branch without changing the file stamps.
		if ((await hashFile(source)) !== current.snapshot.fileDigest) {
			this.#current = undefined;
			throw new PiSavedPointError("file-changed");
		}
		return current.snapshot;
	}
}

function checkSnapshot(snapshot: BranchSnapshot, head: PiHead, ancestry: readonly CapturedEntry[]): void {
	if (snapshot.header["id"] !== head.sessionId || !matchesDiskJson(head.header, snapshot.header)) {
		throw new PiSavedPointError("mismatch");
	}
	for (const { id, entry } of ancestry) {
		const row = snapshot.entries.get(id);
		if (row && !matchesDiskJson(entry, row)) {
			throw new PiSavedPointError("mismatch");
		}
	}
}

function checkDisk(
	snapshot: BranchSnapshot,
	head: PiHead,
	ancestry: readonly CapturedEntry[],
	expected: ExpectedCustomEntry | undefined,
): ReviewAncestryPoint | undefined {
	checkSnapshot(snapshot, head, ancestry);
	if (snapshot.entries.size !== ancestry.length) {
		return undefined;
	}
	if (expected) {
		const row = snapshot.entries.get(expected.id);
		if (
			row?.["type"] !== "custom" ||
			row["customType"] !== expected.customType ||
			!matchesDiskJson(expected.data, row["data"])
		) {
			throw new PiSavedPointError("mismatch");
		}
	}
	const leaf = ancestry.at(-1);
	if (!leaf) {
		throw new PiSavedPointError("malformed");
	}
	return { leafId: leaf.id, ancestryDigest: snapshot.ancestryDigest };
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

/** Verify the active point or the original destination of a pending send without changing Pi's active branch. */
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
				readonly recheck: PiSavedPointRecheck;
				readonly ancestors: Iterable<ReviewAncestryPoint>;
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
		const origin = options.feedbackOrigin;
		const ancestry = captureAncestry(manager, origin?.leafId ?? leafId);
		const leaf = manager.getEntry(leafId);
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
		const cache = options.cache ?? new PiSavedPointCache();
		const { snapshot, file, stamp } = await withClosedHandle(descriptor, () =>
			cache.read(descriptor, original, named.stat, ancestry, signal),
		);
		checkCancelled(signal);
		checkCurrentHead(active, head);
		checkCurrentAncestry(manager, ancestry);
		const disk = checkDisk(snapshot, head, ancestry, options.expectedCustomEntry);
		checkFence(active, head, file, stamp, io, signal);
		if (disk === undefined) {
			return { status: "missing", reason: "leaf-not-on-disk" };
		}
		if (origin && (origin.leafId !== disk.leafId || origin.ancestryDigest !== disk.ancestryDigest)) {
			throw new PiSavedPointError("mismatch");
		}
		observed = {
			evidence: Object.freeze({
				status: "observed",
				file,
				point: Object.freeze({ sessionId: head.sessionId, ...disk }),
			}),
			ancestors: verifiedAncestors(snapshot, disk.leafId),
			recheck: (feedback): undefined => {
				try {
					checkFence(active, head, file, stamp, io, lifetime);
					checkCurrentAncestry(manager, ancestry);
					checkSnapshot(snapshot, head, ancestry);
					if (feedback) {
						snapshot.feedback.check(feedback);
					}
					checkCancelled(lifetime);
				} catch (error) {
					throw savedPointIoFailure(error);
				}
			},
		};
	} catch (error) {
		throw savedPointIoFailure(error);
	}
	atFence?.(observed.evidence, observed.recheck, observed.ancestors);
	return observed.evidence;
}
