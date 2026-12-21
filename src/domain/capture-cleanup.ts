import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { ArtefactId, OperationId } from "../api/types.ts";
import { parseCaptureInventory } from "./capture-inventory.ts";
import type { CaptureInventory } from "./capture-inventory.ts";
import type { CopyAttachmentRecord } from "./copy-attachment.ts";
import { FILE_PATH_LIMITS } from "./file-path.ts";
import { arrayValues, fixedDataFields, InputValidationError, validateInput } from "./input-errors.ts";
import type { CapturedFileInfo, FileInputLimits } from "./owned-files.ts";
import type { DurableReference } from "./retained-reference.ts";
import { isUnsignedFileIdentityComponent } from "./runtime-lease.ts";
import { operationKeyDigest, parseOperationKey } from "./storage-model.ts";
import type { OperationKey } from "./storage-model.ts";
import { isCopyAttachment } from "./stored-operation.ts";
import type { StoredOperation } from "./stored-operation.ts";

export class CaptureCleanupConflictError extends Error {
	override readonly name = "CaptureCleanupConflictError";
	readonly reason: "ineligible" | "operation" | "target" | "plan" | "competing-target";
	constructor(reason: CaptureCleanupConflictError["reason"], options?: Readonly<ErrorOptions>) {
		super("Cannot use capture cleanup evidence for this operation", options);
		this.reason = reason;
	}
}

export interface RetiredCapture {
	readonly inventory: CaptureInventory;
	readonly digest: string;
}

export function retiredDraftCopy(copy: CopyAttachmentRecord): RetiredCapture | undefined {
	if (copy.state !== "committed" || !("source" in copy.request) || !copy.capture) {
		return undefined;
	}
	const digest = createHash("sha256")
		.update("pi-artefacts:retired-copy:v1\0")
		.update(JSON.stringify(copy))
		.digest("hex");
	return { inventory: copy.capture, digest };
}

export function retiredCapture(
	record: StoredOperation,
	limits: FileInputLimits,
	protection: DurableReference | undefined,
): RetiredCapture | undefined {
	if (isCopyAttachment(record)) {
		return retiredDraftCopy(record);
	}
	if (record.kind !== "publish" || (record.state !== "committed" && record.state !== "failed")) {
		return undefined;
	}

	const { version } = record.result;
	if (record.state === "failed") {
		if (record.failure.code !== "conflict" || !protection) {
			return undefined;
		}
		if (
			!isDeepStrictEqual(protection.owner, { kind: "operation", operation: record.operation }) ||
			!isDeepStrictEqual(protection.target, {
				kind: "pending-publication",
				ref: version.ref,
				inventoryDigest: version.sha256,
				libraryBundleId: version.libraryBundleId,
			})
		) {
			throw new CaptureCleanupConflictError("target");
		}
	}
	const inventory = parseCaptureInventory(
		version.files.map(({ path, bytes, sha256: hash }) => ({ path, bytes, sha256: hash })),
		limits,
	);
	if (inventory.digest !== version.sha256) {
		throw new InputValidationError("The captured files disagree with the publication.");
	}
	// Pi can record the publication in the conversation after cleanup approval.
	const terminal = { ...record, registry: undefined };
	const digest = createHash("sha256")
		.update("pi-artefacts:retired-publication:v1\0")
		.update(JSON.stringify(terminal))
		.digest("hex");
	return { inventory, digest };
}

interface CaptureSummary {
	readonly captureNumber: number;
	readonly artefactId: ArtefactId;
	readonly title: string;
	readonly bytes: number;
	readonly pending: boolean;
}

export type CaptureCleanupCandidate = CaptureSummary &
	(
		| { readonly copyOperationId: OperationId }
		| {
				readonly publicationOperationId: OperationId;
				readonly version: number;
				readonly status: "committed" | "failed";
		  }
	);

export interface CaptureCleanupRequest {
	readonly operation: OperationKey;
	readonly target: OperationKey;
}

export interface CaptureCleanupPlan extends CaptureCleanupRequest {
	readonly root: string;
	readonly bytes: number;
	readonly captureDigest: string;
	readonly digest: string;
}

export interface CaptureCleanupProof {
	readonly root: string;
	readonly operations: string;
	readonly capture: string;
	readonly seal: string;
	// Payload identities follow the deterministic layout derived from the original capture inventory.
	readonly payload: readonly string[];
}

interface PayloadFile {
	readonly slot: number;
	readonly file: CapturedFileInfo;
}

interface PayloadDirectory {
	readonly slot: number;
	readonly children: Map<string, CapturePayloadNode>;
}

export type CapturePayloadNode = PayloadDirectory | PayloadFile;

export function captureCleanupPayloadLayout(inventory: CaptureInventory): {
	readonly tree: PayloadDirectory;
	readonly slots: string;
} {
	const slots: ("d" | "f")[] = [];
	const newDirectory = (): PayloadDirectory => ({ slot: slots.push("d") - 1, children: new Map() });
	const tree = newDirectory();
	for (const file of inventory.files) {
		const segments = file.path.split("/");
		const name = segments.pop();
		if (name === undefined) {
			throw new TypeError("Capture inventory contains an empty path");
		}
		let directory = tree;
		for (const segment of segments) {
			const child = directory.children.get(segment) ?? newDirectory();
			if (!("children" in child)) {
				throw new TypeError("Capture inventory contains a non-directory ancestor");
			}
			directory.children.set(segment, child);
			directory = child;
		}
		directory.children.set(name, { slot: slots.push("f") - 1, file });
	}
	return { tree, slots: slots.join("") };
}

export interface CaptureCleanupProposal extends CaptureCleanupPlan {
	readonly copyDigest: string;
	readonly proof: CaptureCleanupProof;
}

interface CaptureCleanupCommit extends CaptureCleanupProposal {
	readonly schemaVersion: 1;
	readonly kind: "capture-cleanup";
	readonly state: "committed";
}

export interface PendingCaptureCleanup extends CaptureCleanupCommit {
	readonly deletion: "pending";
}

export type CaptureCleanupRecord = PendingCaptureCleanup | (CaptureCleanupCommit & { readonly deletion: "complete" });

export function bindCaptureCleanupProposal({
	copyDigest,
	proof,
	...plan
}: CaptureCleanupProposal): PendingCaptureCleanup {
	return {
		schemaVersion: 1,
		kind: "capture-cleanup",
		state: "committed",
		...plan,
		deletion: "pending",
		copyDigest,
		proof,
	};
}

export interface CaptureCleanupReceipt extends CaptureCleanupPlan {
	readonly deletion: CaptureCleanupRecord["deletion"];
}

function scopedRequest(fields: ReadonlyMap<string, unknown>): CaptureCleanupRequest {
	const operation = parseOperationKey(fields.get("operation"));
	const target = parseOperationKey(fields.get("target"));
	if (
		operation.storageId !== target.storageId ||
		operation.sessionId !== target.sessionId ||
		operation.consumerId !== target.consumerId ||
		operation.operationId === target.operationId
	) {
		throw new InputValidationError("Invalid capture cleanup scope");
	}
	return { operation, target };
}

const requestFields = ["operation", "target"];
const planFields = [...requestFields, "root", "bytes", "captureDigest", "digest"];

export function parseCaptureCleanupRequest(value: unknown): CaptureCleanupRequest {
	return validateInput(() => scopedRequest(fixedDataFields(value, [requestFields])));
}

function sha256(value: unknown): string {
	if (typeof value !== "string" || !/^[\da-f]{64}$/u.test(value)) {
		throw new InputValidationError("Invalid capture cleanup digest");
	}
	return value;
}

function planFieldsOf(fields: ReadonlyMap<string, unknown>): CaptureCleanupPlan {
	const request = scopedRequest(fields);
	const root = fields.get("root");
	const bytes = fields.get("bytes");
	if (
		typeof root !== "string" ||
		!isAbsolute(root) ||
		!root.isWellFormed() ||
		root.includes("\0") ||
		typeof bytes !== "number" ||
		!Number.isSafeInteger(bytes) ||
		bytes < 0
	) {
		throw new InputValidationError("Invalid capture cleanup plan");
	}
	return {
		...request,
		root,
		bytes,
		captureDigest: sha256(fields.get("captureDigest")),
		digest: sha256(fields.get("digest")),
	};
}

export function parseCaptureCleanupPlan(value: unknown): CaptureCleanupPlan {
	return validateInput(() => planFieldsOf(fixedDataFields(value, [planFields])));
}

export function captureCleanupDigest(
	plan: Omit<CaptureCleanupPlan, "digest">,
	copyDigest: string,
	proof: CaptureCleanupProof,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"pi-artefacts:capture-cleanup:v1",
				operationKeyDigest(plan.operation),
				operationKeyDigest(plan.target),
				plan.root,
				plan.bytes,
				plan.captureDigest,
				copyDigest,
				proof.root,
				proof.operations,
				proof.capture,
				proof.seal,
				proof.payload,
			]),
		)
		.digest("hex");
}

const directoryIdentity = /^(?:0|[1-9]\d{0,19}):[1-9]\d{0,19}:[1-9]\d{0,19}$/u;
const fileIdentity = /^(?:0|[1-9]\d{0,19}):[1-9]\d{0,19}:[1-9]\d{0,19}:[1-9]\d{0,19}$/u;
const payloadIdentity = /^(?:0|[1-9]\d{0,19}):[1-9]\d{0,19}:[1-9]\d{0,19}(?::[1-9]\d{0,19})?$/u;

export function captureCleanupProofSlots(proof: CaptureCleanupProof, fileLimit?: number): string {
	const slots = proof.payload.map((entry) => (fileIdentity.test(entry) ? "f" : "d")).join("");
	if (!slots.startsWith("d") || !slots.endsWith("f")) {
		throw new InputValidationError("Capture cleanup proof must begin with its root directory and end with a file");
	}
	let files = 0;
	let canIncludeEntryFile = false;
	// The first directory is the payload root, not a component of a file's relative path.
	let newDirectories = -1;
	for (const slot of slots) {
		if (slot === "f") {
			files += 1;
			canIncludeEntryFile ||= newDirectories === 0;
			newDirectories = 0;
			continue;
		}
		newDirectories += 1;
		if (newDirectories >= FILE_PATH_LIMITS.components) {
			throw new InputValidationError("Capture cleanup proof exceeds the path component limit");
		}
	}
	if (fileLimit !== undefined && files > fileLimit) {
		throw new InputValidationError("Capture cleanup proof exceeds the file limit");
	}
	if (!canIncludeEntryFile) {
		throw new InputValidationError("Capture cleanup proof requires a slot for the root entry file");
	}
	checkCaptureProofIdentities(proof);
	return slots;
}

function checkCaptureProofIdentities(proof: CaptureCleanupProof): void {
	const [device] = proof.root.split(":", 1);
	if (!isUnsignedFileIdentityComponent(device)) {
		throw new InputValidationError("Invalid capture cleanup device identity");
	}
	const inodes = new Set<string>();
	for (const entry of [proof.root, proof.operations, proof.capture, proof.seal, ...proof.payload]) {
		const [entryDevice, inode] = entry.split(":", 2);
		if (entryDevice !== device || !isUnsignedFileIdentityComponent(inode) || inodes.has(inode)) {
			throw new InputValidationError("Capture cleanup proof requires distinct inodes on the same device");
		}
		inodes.add(inode);
	}
}

function identity(value: unknown, pattern: Readonly<RegExp>): string {
	if (typeof value !== "string" || !pattern.test(value)) {
		throw new InputValidationError("Invalid capture cleanup physical identity");
	}
	return value;
}

export function decodeCaptureCleanupRecord(
	value: unknown,
	expected: OperationKey | undefined,
	limits: FileInputLimits,
): CaptureCleanupRecord {
	const required = [...planFields, "schemaVersion", "kind", "state", "deletion", "copyDigest", "proof"];
	const fields = fixedDataFields(value, [required]);
	const plan = planFieldsOf(fields);
	const deletion = fields.get("deletion");
	if (
		fields.get("schemaVersion") !== 1 ||
		fields.get("kind") !== "capture-cleanup" ||
		fields.get("state") !== "committed" ||
		(deletion !== "pending" && deletion !== "complete") ||
		(expected && operationKeyDigest(expected) !== operationKeyDigest(plan.operation)) ||
		plan.bytes > limits.versionBytes
	) {
		throw new InputValidationError("Invalid capture cleanup record");
	}
	const copyDigest = sha256(fields.get("copyDigest"));
	const entries = fixedDataFields(fields.get("proof"), [["root", "operations", "capture", "seal", "payload"]]);
	const payload = arrayValues(
		entries.get("payload"),
		Math.min(Number.MAX_SAFE_INTEGER, 1 + limits.files * FILE_PATH_LIMITS.components),
	);
	if (payload.length < 2) {
		throw new InputValidationError("Missing capture cleanup payload identities");
	}
	const proof: CaptureCleanupProof = {
		root: identity(entries.get("root"), directoryIdentity),
		operations: identity(entries.get("operations"), directoryIdentity),
		capture: identity(entries.get("capture"), directoryIdentity),
		seal: identity(entries.get("seal"), fileIdentity),
		payload: payload.map((entry) => identity(entry, payloadIdentity)),
	};
	captureCleanupProofSlots(proof, limits.files);
	if (plan.digest !== captureCleanupDigest(plan, copyDigest, proof)) {
		throw new InputValidationError("Capture cleanup digest disagrees with its evidence");
	}
	const pending = bindCaptureCleanupProposal({ ...plan, copyDigest, proof });
	return deletion === "pending" ? pending : { ...pending, deletion };
}
