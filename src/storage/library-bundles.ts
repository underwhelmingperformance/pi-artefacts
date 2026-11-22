import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import type { CaptureInventory } from "../domain/capture-inventory.ts";
import { fixedDataFields, InputLimitError, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { parseLibraryBundleId } from "../domain/library-bundle.ts";
import type { LibraryBundleId } from "../domain/library-bundle.ts";
import { DEFAULT_FILE_INPUT_LIMITS, OwnedFiles, parseFileInputLimits } from "../domain/owned-files.ts";
import type { CapturedFileInfo, FileInputLimits } from "../domain/owned-files.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import type { CheckedRecordMetadataIo } from "./checked-json-record.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import { FileTreeDestination } from "./file-tree.ts";
import type { FileTreeIo } from "./file-tree.ts";
import type { LockOptions, LockScope } from "./kernel-lock.ts";
import { decodeLibraryBundleDescriptor, LibraryBundleEvidenceError } from "./library-bundle-evidence.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { mapDrained, withClosedHandle, writeComplete } from "./sealed-tree-io.ts";
import { checkTreeCancellation, readSealedTree, requireSameFile, verifySealedTree } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

export { LibraryBundleEvidenceError } from "./library-bundle-evidence.ts";

const bundleToken = Symbol("verified library bundle");

export interface LibraryBundleLimits extends FileInputLimits {
	readonly descriptorBytes: number;
	readonly maxPreparations: number;
}

export const DEFAULT_LIBRARY_BUNDLE_LIMITS: LibraryBundleLimits = Object.freeze({
	...DEFAULT_FILE_INPUT_LIMITS,
	descriptorBytes: 1_048_576,
	maxPreparations: 8,
});

function parseLimits(value: unknown): LibraryBundleLimits {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["files", "versionBytes", "descriptorBytes", "maxPreparations"]]);
		const files = parseFileInputLimits({ files: fields.get("files"), versionBytes: fields.get("versionBytes") });
		const descriptorBytes = fields.get("descriptorBytes");
		const maxPreparations = fields.get("maxPreparations");
		if (
			typeof descriptorBytes !== "number" ||
			!Number.isSafeInteger(descriptorBytes) ||
			descriptorBytes < 1 ||
			typeof maxPreparations !== "number" ||
			!Number.isSafeInteger(maxPreparations) ||
			maxPreparations < 1
		) {
			throw new InputValidationError("Bundle limits must be positive safe integers.");
		}
		return { ...files, descriptorBytes, maxPreparations };
	});
}

export class BundlePreparationLimitError extends Error {
	override readonly name = "BundlePreparationLimitError";
	readonly maximum: number;
	constructor(maximum: number) {
		super("Library bundle preparation capacity is full.");
		this.maximum = maximum;
	}
}

function bundleReleaseFailure(primaryFailure: unknown, releaseFailure: unknown): AggregateError {
	const primary = errorCause(primaryFailure);
	return new AggregateError([primary, errorCause(releaseFailure)], "Bundle operation and lock release failed", {
		cause: primary,
	});
}

export interface LibraryBundleInfo {
	readonly id: LibraryBundleId;
	readonly files: readonly CapturedFileInfo[];
	readonly totalBytes: number;
}

class VerifiedBundle {
	readonly #info: LibraryBundleInfo;
	constructor(token: symbol, info: LibraryBundleInfo) {
		if (token !== bundleToken) {
			throw new InputValidationError("Expected verified library bundle evidence.");
		}
		this.#info = info;
		Object.freeze(this);
	}

	static infoOf(value: unknown): LibraryBundleInfo {
		if (typeof value !== "object" || value === null || !(#info in value)) {
			throw new InputValidationError("Expected a verified library bundle capability.");
		}
		const info = value.#info;
		return { id: info.id, files: info.files.map((file) => ({ ...file })), totalBytes: info.totalBytes };
	}
}

export type VerifiedLibraryBundle = VerifiedBundle;

export function libraryBundleInfo(value: unknown): LibraryBundleInfo {
	return VerifiedBundle.infoOf(value);
}

/**
 * Supply this store's existing lifetime admission; never re-enters StoreRoot.run(). Resolve ensure/open BEFORE entering
 * binding, artefact or global commit locks. Payload writes and verification acquire only the per-bundle native lock.
 * ensure owns complete input synchronously before any await/queue; preparation capacity is bounded per instance.
 * Verified capabilities describe verification at return, not retained-reference pins or future deletion protection.
 * Unknown/partial envelopes are preserved and block their digest. No deletion, repair, fsync or power-loss guarantee.
 */
export class LibraryBundles {
	readonly #root: StoreRoot;
	readonly #limits: LibraryBundleLimits;
	readonly #writeIo: FileTreeIo | undefined;
	readonly #readIo: TreeReadIo | undefined;
	readonly #recordReader: CheckedJsonRecordReader;
	#preparations = 0;

	constructor(
		root: StoreRoot,
		limits: unknown = DEFAULT_LIBRARY_BUNDLE_LIMITS,
		io: {
			readonly write?: FileTreeIo;
			readonly read?: TreeReadIo;
			readonly recordMetadata?: CheckedRecordMetadataIo;
		} = {},
	) {
		this.#root = root;
		this.#limits = parseLimits(limits);
		this.#writeIo = io.write;
		this.#readIo = io.read;
		this.#recordReader = new CheckedJsonRecordReader(
			{
				maximumBytes: this.#limits.descriptorBytes,
				failure: (kind, path, cause) =>
					new LibraryBundleEvidenceError(kind === "missing" ? "unsealed" : "corrupt", path, cause),
			},
			io.read,
			io.recordMetadata,
		);
	}

	ensure(input: unknown, admission: LockScope): Promise<VerifiedLibraryBundle> {
		if (this.#preparations === this.#limits.maxPreparations) {
			throw new BundlePreparationLimitError(this.#limits.maxPreparations);
		}
		this.#preparations += 1;
		try {
			const owned: unknown = validateInput(() =>
				Array.isArray(input) ? new OwnedFiles(input, this.#limitsForFiles()) : input,
			);
			const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(owned), this.#limitsForFiles());
			const files = OwnedFiles.filesOf(owned);
			const id = parseLibraryBundleId(inventory.digest);
			const evidence = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, ...inventory }));
			if (evidence.byteLength > this.#limits.descriptorBytes) {
				throw new InputLimitError("canonicalBytes", this.#limits.descriptorBytes, evidence.byteLength);
			}
			const pending = this.#finishPreparation(
				admission.track(() => this.#locked(id, admission, (scope) => this.#ensure(files, inventory, evidence, scope))),
			);
			// Admission observes the tracked promise; also observe this derived promise for detached callers.
			void Promise.allSettled([pending]);
			return pending;
		} catch (error) {
			this.#preparations -= 1;
			throw error;
		}
	}

	open(
		value: unknown,
		admission: LockScope,
		options: Pick<LockOptions, "existingOnly"> = {},
	): Promise<VerifiedLibraryBundle> {
		const id = parseLibraryBundleId(value);
		return admission.track(() => this.#locked(id, admission, (scope) => this.#open(id, scope), options));
	}

	/** Reads only a sealed immutable bundle; an absent envelope is not a partial/corrupt one. */
	readExisting(value: unknown, admission: LockScope): Promise<OwnedFiles | undefined> {
		const id = parseLibraryBundleId(value);
		return admission.track(() =>
			this.#locked(id, admission, async (scope): Promise<OwnedFiles | undefined> => {
				try {
					const verified = await this.#open(id, scope);
					const info = libraryBundleInfo(verified);
					const parent = await this.#parent();
					const directory = await parent.child(id);
					const payload = await directory.child("files");
					const read = await readSealedTree(payload, info.files, this.#limitsForFiles(), scope.signal, this.#readIo);
					return new OwnedFiles(
						read.files.map(({ path, data }) => ({ path, content: { kind: "bytes", data } })),
						this.#limitsForFiles(),
					);
				} catch (error) {
					if (error instanceof LibraryBundleEvidenceError && error.kind === "missing") {
						return undefined;
					}
					throw error;
				}
			}),
		);
	}

	async #finishPreparation(pending: Promise<VerifiedLibraryBundle>): Promise<VerifiedLibraryBundle> {
		try {
			return await pending;
		} finally {
			this.#preparations -= 1;
		}
	}

	#limitsForFiles(): FileInputLimits {
		return { files: this.#limits.files, versionBytes: this.#limits.versionBytes };
	}

	async #locked<Value>(
		id: LibraryBundleId,
		admission: LockScope,
		use: (scope: LockScope) => Promise<Value>,
		options: Pick<LockOptions, "existingOnly"> = {},
	): Promise<Value> {
		const lock = await this.#root.locks.acquire(join(this.#root.paths.locks, `library-${id}.lock`), {
			...options,
			...(admission.signal ? { signal: admission.signal } : {}),
		});
		const [result] = await Promise.allSettled([Promise.try(() => lock.run(use, admission.signal))]);
		try {
			await lock.close();
		} catch (error) {
			if (result.status === "rejected") {
				throw bundleReleaseFailure(result.reason, error);
			}
			throw error;
		}
		if (result.status === "rejected") {
			throw errorCause(result.reason);
		}
		return result.value;
	}

	async #parent(): Promise<ManagedDirectory> {
		const root = await ManagedDirectory.admit(this.#root.path);
		return root.child("libraries");
	}

	async #open(id: LibraryBundleId, scope: LockScope): Promise<VerifiedLibraryBundle> {
		const path = join(this.#root.paths.libraries, id);
		checkTreeCancellation(path, scope.signal);
		const parent = await this.#parent();
		const directory = await parent.child(id).catch((error: unknown) => {
			if (error instanceof StorageIoError && hasFileErrorCode(error.cause, "ENOENT")) {
				throw new LibraryBundleEvidenceError("missing", path, error);
			}
			throw errorCause(error);
		});
		const before = await lstat(path);
		const names = await directory.names(2);
		if (names.length !== 2 || !names.includes("files") || !names.includes("sealed.json")) {
			throw new LibraryBundleEvidenceError("unsealed", path);
		}
		const evidence = await this.#recordReader.read(directory, "sealed.json", scope);
		const stored = decodeLibraryBundleDescriptor(evidence.value, id, path, this.#limitsForFiles());
		await verifySealedTree(
			await directory.child("files"),
			stored.files,
			this.#limitsForFiles(),
			scope.signal,
			this.#readIo,
		);
		await evidence.verify();
		await directory.verify();
		requireSameFile(path, before, await lstat(path));
		return new VerifiedBundle(bundleToken, { id, files: stored.files, totalBytes: stored.totalBytes });
	}

	async #ensure(
		files: readonly { readonly info: CapturedFileInfo; readonly data: Readonly<Uint8Array> }[],
		inventory: CaptureInventory,
		evidence: Readonly<Uint8Array>,
		scope: LockScope,
	): Promise<VerifiedLibraryBundle> {
		const id = parseLibraryBundleId(inventory.digest);
		const path = join(this.#root.paths.libraries, id);
		checkTreeCancellation(path, scope.signal);
		const parent = await this.#parent();
		await parent.verify();
		try {
			await mkdir(path, { mode: 0o700 });
		} catch (error) {
			if (hasFileErrorCode(error, "EEXIST")) {
				return this.#open(id, scope);
			}
			throw new StorageIoError(path, errorCause(error));
		}
		const directory = await parent.child(id);
		await mkdir(join(path, "files"), { mode: 0o700 });
		const payload = await directory.child("files");
		const destination = new FileTreeDestination(payload.path, this.#writeIo);
		await mapDrained(files, async ({ info, data }) => {
			checkTreeCancellation(path, scope.signal);
			const handle = await destination.openFile(info.path);
			await withClosedHandle(handle, () => writeComplete(handle, data));
		});
		await verifySealedTree(payload, inventory.files, this.#limitsForFiles(), scope.signal, this.#readIo);
		checkTreeCancellation(path, scope.signal);
		const seal = await new FileTreeDestination(path, this.#writeIo).openFile("sealed.json");
		await withClosedHandle(seal, () => writeComplete(seal, evidence));
		return this.#open(id, scope);
	}
}
