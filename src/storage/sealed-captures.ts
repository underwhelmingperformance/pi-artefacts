import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import type { CaptureInventory } from "../domain/capture-inventory.ts";
import { fixedDataFields, InputLimitError, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles, parseFileInputLimits } from "../domain/owned-files.ts";
import type { CapturedFileInfo, FileInputLimits } from "../domain/owned-files.ts";
import { operationKeyDigest, parseOperationKey } from "../domain/storage-model.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import { FileTreeDestination } from "./file-tree.ts";
import type { FileTreeIo } from "./file-tree.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { mapDrained, readBounded, withClosedHandle, writeComplete } from "./sealed-tree-io.ts";
import { checkTreeCancellation, readSealedTree, requireSameFile, verifySealedTree } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

const DESCRIPTOR_BYTES = 1_048_576;
const captureToken = Symbol("sealed capture");

export class CaptureEvidenceError extends Error {
	override readonly name = "CaptureEvidenceError";
	readonly kind: "missing" | "unsealed" | "corrupt" | "mismatch" | "exists";
	readonly path: string;
	constructor(kind: CaptureEvidenceError["kind"], path: string, cause?: Readonly<Error>) {
		super("Capture evidence is missing, invalid or conflicting", cause ? { cause } : undefined);
		this.kind = kind;
		this.path = path;
	}
}

export interface SealedCaptureInfo extends CaptureInventory {
	readonly operation: OperationKey;
	readonly directory: string;
}

class Capture {
	readonly #info: SealedCaptureInfo;
	constructor(token: symbol, info: SealedCaptureInfo) {
		if (token !== captureToken) {
			throw new InputValidationError("Expected verified capture evidence.");
		}
		this.#info = info;
		Object.freeze(this);
	}

	static infoOf(value: unknown): SealedCaptureInfo {
		if (typeof value !== "object" || value === null || !(#info in value)) {
			throw new InputValidationError("Expected a sealed capture capability.");
		}
		const info = value.#info;
		return {
			...info,
			operation: { ...info.operation },
			files: info.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
		};
	}
}

export type SealedCapture = Capture;

export type CaptureInspection =
	| { readonly ok: true; readonly capture: SealedCapture }
	| { readonly ok: false; readonly error: Error };

export function sealedCaptureInfo(value: unknown): SealedCaptureInfo {
	return Capture.infoOf(value);
}

interface CaptureDescriptor extends CaptureInventory {
	readonly schemaVersion: 1;
	readonly operation: OperationKey;
}

function descriptor(value: unknown, expected: OperationKey, path: string, limits: FileInputLimits): CaptureDescriptor {
	try {
		const fields = fixedDataFields(value, [["schemaVersion", "operation", "files", "totalBytes", "digest"]]);
		const operation = parseOperationKey(fields.get("operation"));
		if (operationKeyDigest(operation) !== operationKeyDigest(expected)) {
			throw new CaptureEvidenceError("mismatch", path);
		}
		const inventory = parseCaptureInventory(fields.get("files"), limits);
		if (
			fields.get("schemaVersion") !== 1 ||
			fields.get("totalBytes") !== inventory.totalBytes ||
			fields.get("digest") !== inventory.digest
		) {
			throw new CaptureEvidenceError("corrupt", path);
		}
		return { schemaVersion: 1, operation, ...inventory };
	} catch (error) {
		if (error instanceof CaptureEvidenceError) {
			throw error;
		}
		throw new CaptureEvidenceError("corrupt", path, errorCause(error));
	}
}

async function captureParent(root: StoreRoot): Promise<ManagedDirectory> {
	const ancestor = await ManagedDirectory.admit(root.path);
	return ancestor.child(basename(root.paths.operations));
}

async function readDescriptor(
	directory: ManagedDirectory,
	io?: TreeReadIo,
	verifyOpened?: (handle: FileHandle) => Promise<void>,
): Promise<{ readonly value: unknown; readonly verify: () => Promise<void> }> {
	const path = join(directory.path, "sealed.json");
	const verify = await directory.file("sealed.json");
	if (!verify) {
		throw new CaptureEvidenceError("unsealed", directory.path);
	}
	const before = await lstat(path);
	if (before.size > DESCRIPTOR_BYTES) {
		throw new CaptureEvidenceError("corrupt", path);
	}
	const handle = await (io?.openRead(path) ??
		open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
	const value = await withClosedHandle(handle, async () => {
		requireSameFile(path, before, await handle.stat());
		await verifyOpened?.(handle);
		const data = await readBounded(handle, before.size);
		if (data.byteLength !== before.size) {
			throw new CaptureEvidenceError("corrupt", path);
		}
		requireSameFile(path, before, await handle.stat());
		await verifyOpened?.(handle);
		try {
			const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
			return parsed;
		} catch (error) {
			throw new CaptureEvidenceError("corrupt", path, errorCause(error));
		}
	});
	return {
		value,
		verify: async () => {
			await verify();
			requireSameFile(path, before, await lstat(path));
		},
	};
}

export async function checkCaptureDescriptor(
	directory: ManagedDirectory,
	key: OperationKey,
	inventory: CaptureInventory,
	limits: FileInputLimits,
	io: TreeReadIo,
	verifyOpened: (handle: FileHandle) => Promise<void>,
): Promise<void> {
	const evidence = await readDescriptor(directory, io, verifyOpened);
	const stored = descriptor(evidence.value, key, directory.path, limits);
	if (stored.digest !== inventory.digest) {
		throw new CaptureEvidenceError("mismatch", directory.path);
	}
	await evidence.verify();
}

async function openCapture(
	root: StoreRoot,
	key: OperationKey,
	limits: FileInputLimits,
	signal?: Readonly<AbortSignal>,
	io?: TreeReadIo,
): Promise<SealedCapture> {
	const path = root.operationPaths(key).capture;
	checkTreeCancellation(path, signal);
	const parent = await captureParent(root);
	const directory = await parent.child(basename(path)).catch((error: unknown) => {
		if (error instanceof StorageIoError && hasFileErrorCode(error.cause, "ENOENT")) {
			throw new CaptureEvidenceError("missing", path, error);
		}
		throw errorCause(error);
	});
	const before = await lstat(directory.path);
	const names = await directory.names(2);
	if (names.length !== 2 || !names.includes("files") || !names.includes("sealed.json")) {
		throw new CaptureEvidenceError("unsealed", path);
	}
	const evidence = await readDescriptor(directory, io);
	const stored = descriptor(evidence.value, key, path, limits);
	const payload = await directory.child("files");
	await verifySealedTree(payload, stored.files, limits, signal, io);
	await evidence.verify();
	await directory.verify();
	requireSameFile(path, before, await lstat(path));
	return new Capture(captureToken, {
		directory: path,
		operation: key,
		files: stored.files,
		totalBytes: stored.totalBytes,
		digest: stored.digest,
	});
}

/**
 * Caller owns bytes with OwnedFiles before awaiting admission or queues, then supplies this store's active lifetime
 * admission and operation serialisation through completion. create() also snapshots input before registering I/O.
 * Capture runs outside global, binding and artefact commit locks. Reservation and retry eligibility belong to the caller.
 * Partial or unknown captures remain untouched. This API provides no fsync or power-loss guarantee.
 */
export class SealedCaptures {
	readonly #root: StoreRoot;
	readonly #limits: FileInputLimits;
	readonly #io: FileTreeIo | undefined;
	readonly #readIo: TreeReadIo | undefined;
	constructor(root: StoreRoot, limits: unknown = DEFAULT_FILE_INPUT_LIMITS, io?: FileTreeIo, readIo?: TreeReadIo) {
		this.#root = root;
		this.#limits = parseFileInputLimits(limits);
		this.#io = io;
		this.#readIo = readIo;
	}

	create(operation: unknown, input: unknown, admission: LockScope): Promise<SealedCapture> {
		const key = parseOperationKey(operation);
		const path = this.#root.operationPaths(key).capture;
		const owned = validateInput(() =>
			Array.isArray(input)
				? new OwnedFiles(input, this.#limits)
				: new OwnedFiles(
						OwnedFiles.filesOf(input).map(({ info, data }) => ({ path: info.path, content: { kind: "bytes", data } })),
						this.#limits,
					),
		);
		const files = OwnedFiles.filesOf(owned);
		const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(owned), this.#limits);
		const stored: CaptureDescriptor = { schemaVersion: 1, operation: key, ...inventory };
		const evidence = new TextEncoder().encode(JSON.stringify(stored));
		if (evidence.byteLength > DESCRIPTOR_BYTES) {
			throw new InputLimitError("canonicalBytes", DESCRIPTOR_BYTES, evidence.byteLength);
		}
		return admission.track(() => this.#create(key, path, files, inventory, evidence, admission.signal));
	}

	/** Keeps actual errors as values so reconciliation can classify them before its child admission settles. */
	inspect(operation: unknown, admission: LockScope): Promise<CaptureInspection> {
		const key = parseOperationKey(operation);
		this.#root.operationPaths(key);
		return admission.track(async () => {
			try {
				return { ok: true, capture: await openCapture(this.#root, key, this.#limits, admission.signal, this.#readIo) };
			} catch (error) {
				return { ok: false, error: errorCause(error) };
			}
		});
	}

	open(operation: unknown, admission: LockScope): Promise<SealedCapture> {
		const key = parseOperationKey(operation);
		this.#root.operationPaths(key);
		return admission.track(() => openCapture(this.#root, key, this.#limits, admission.signal, this.#readIo));
	}

	/** Returns detached, verified bytes from this operation's seal, never an editable source. */
	read(operation: unknown, admission: LockScope): Promise<OwnedFiles> {
		const key = parseOperationKey(operation);
		return admission.track(async () => {
			const capture = await openCapture(this.#root, key, this.#limits, admission.signal, this.#readIo);
			const info = sealedCaptureInfo(capture);
			const parent = await captureParent(this.#root);
			const directory = await parent.child(basename(info.directory));
			const payload = await directory.child("files");
			const read = await readSealedTree(payload, info.files, this.#limits, admission.signal, this.#readIo);
			const after = sealedCaptureInfo(await openCapture(this.#root, key, this.#limits, admission.signal, this.#readIo));
			if (after.digest !== info.digest) {
				throw new CaptureEvidenceError("mismatch", info.directory);
			}
			return new OwnedFiles(
				read.files.map(({ path, data }) => ({ path, content: { kind: "bytes", data } })),
				this.#limits,
			);
		});
	}

	async #create(
		key: OperationKey,
		path: string,
		files: readonly { readonly info: CapturedFileInfo; readonly data: Readonly<Uint8Array> }[],
		inventory: CaptureInventory,
		evidenceData: Readonly<Uint8Array>,
		signal?: Readonly<AbortSignal>,
	): Promise<SealedCapture> {
		checkTreeCancellation(path, signal);
		const parent = await captureParent(this.#root);
		await parent.verify();
		try {
			await mkdir(path, { mode: 0o700 });
		} catch (error) {
			if (hasFileErrorCode(error, "EEXIST")) {
				throw new CaptureEvidenceError("exists", path, errorCause(error));
			}
			throw new StorageIoError(path, errorCause(error));
		}
		const directory = await parent.child(basename(path));
		await mkdir(join(path, "files"), { mode: 0o700 });
		const payload = await directory.child("files");
		const destination = new FileTreeDestination(payload.path, this.#io);
		await mapDrained(files, async ({ info, data }) => {
			checkTreeCancellation(path, signal);
			const handle = await destination.openFile(info.path);
			await withClosedHandle(handle, () => writeComplete(handle, data));
		});
		await verifySealedTree(payload, inventory.files, this.#limits, signal);
		checkTreeCancellation(path, signal);
		const evidence = await new FileTreeDestination(path, this.#io).openFile("sealed.json");
		await withClosedHandle(evidence, () => writeComplete(evidence, evidenceData));
		return openCapture(this.#root, key, this.#limits, signal, this.#readIo);
	}
}
