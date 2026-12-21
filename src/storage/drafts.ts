import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { ReadonlyDeep } from "type-fest";

import { parseIdentifier } from "../api/identifiers.ts";
import type { DraftId, DraftSnapshot, Format, VersionRef } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import {
	checkDraftPaths,
	decodeDraftRecord,
	DraftConflictError,
	draftEntry,
	draftFormat,
	draftIdentifier,
	DraftSourceChangedError,
	parseDraftAccess,
	parseDraftOwner,
} from "../domain/draft.ts";
import type { DraftOwner, DraftRecord } from "../domain/draft.ts";
import { InputValidationError, validateInput } from "../domain/input-errors.ts";
import { OwnedFiles } from "../domain/owned-files.ts";
import type { CapturedFile } from "../domain/owned-files.ts";
import { publicationFields } from "../domain/publication.ts";
import { referenceRef, sameReference } from "../domain/retained-reference.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../domain/storage-errors.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import { CheckedJsonRecordReader } from "./checked-json-record.ts";
import {
	collectDraftDirectory,
	DEFAULT_DRAFT_DIRECTORY_LIMITS,
	measureDraftDirectory,
	nodeDraftSourceIo,
	parseDraftDirectoryLimits,
} from "./draft-source.ts";
import type { DraftDirectoryLimits, DraftSourceIo } from "./draft-source.ts";
import { errorCause, StorageIoError } from "./errors.ts";
import { FileTreeDestination } from "./file-tree.ts";
import type { FileTreeIo } from "./file-tree.ts";
import { runIoScope } from "./kernel-lock.ts";
import type { LockScope } from "./kernel-lock.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { PublishedReads } from "./published-reads.ts";
import { referenceFailure } from "./reference-fence.ts";
import { RetainedReferences } from "./retained-references.ts";
import { mapDrained, withClosedHandle, writeComplete } from "./sealed-tree-io.ts";
import { checkTreeCancellation, requireSameFile, verifySealedTree } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

export interface DraftInspection {
	readonly draft: DraftSnapshot;
	readonly birthOwner: DraftOwner;
	readonly format: Format;
}

export interface DraftsOptions {
	readonly directoryLimits?: DraftDirectoryLimits;
	readonly sourceIo?: DraftSourceIo;
	readonly destinationIo?: FileTreeIo;
}

async function syncDirectory(path: string): Promise<void> {
	const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(
		(error: unknown) => {
			throw new StorageIoError(path, errorCause(error));
		},
	);
	await withClosedHandle(handle, () => handle.sync());
}

function checkDraftDestination(id: DraftId, path: string): void {
	try {
		nodeAtomicMetadataIo.lstat(path);
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return;
		}
		throw new StorageIoError(path, errorCause(error));
	}
	throw new DraftConflictError(id);
}

interface NewDraft {
	readonly id: DraftId;
	readonly owner: DraftOwner;
	readonly format: Format;
	readonly copiedFrom?: DraftRecord["copiedFrom"];
	readonly captureDigest?: string;
}

interface InitialDraft {
	readonly operation: OperationKey;
	readonly digest: string;
}

function allocation(fields: ReadonlyMap<string, unknown>): { readonly id: DraftId; readonly owner: DraftOwner } {
	return {
		id: draftIdentifier("draft", fields.has("id") ? fields.get("id") : `draft_${randomUUID()}`),
		owner: parseDraftOwner(fields.get("owner")),
	};
}

function snapshot(record: DraftRecord, directory: ManagedDirectory): DraftSnapshot {
	return {
		id: record.id,
		directory: directory.path,
		entryFile: draftEntry(record.format),
		...(record.sourceVersion ? { sourceVersion: { ...record.sourceVersion } } : {}),
	};
}

/**
 * Internal authoring storage, not a branch mutation service. The caller supplies its existing store admission.
 * Lock order: operation/reference fence (if used), draft, then artefact. Never acquire a reference fence under
 * a draft lock. Lifecycle cleanup must take this same per-draft lock before inspecting/removing a generation.
 * External editors do not participate in these locks; collection rejects detected changes, not all possible writes.
 */
export class Drafts {
	readonly #root: StoreRoot;
	readonly #limits: DraftDirectoryLimits;
	readonly #sourceIo: DraftSourceIo;
	readonly #destinationIo: FileTreeIo | undefined;

	constructor(root: StoreRoot, options: DraftsOptions = {}) {
		this.#root = root;
		this.#limits = parseDraftDirectoryLimits(options.directoryLimits ?? DEFAULT_DRAFT_DIRECTORY_LIMITS);
		this.#sourceIo = options.sourceIo ?? nodeDraftSourceIo;
		this.#destinationIo = options.destinationIo;
	}

	create(value: unknown, admission: LockScope): Promise<DraftSnapshot> {
		return this.#create(value, admission, false);
	}

	/** Only a durable CREATE reservation may resume its matching, complete creator-owned generation. */
	createReserved(value: unknown, admission: LockScope): Promise<DraftSnapshot> {
		return this.#create(value, admission, true);
	}

	#create(value: unknown, admission: LockScope, recover: boolean): Promise<DraftSnapshot> {
		const input = validateInput(() => {
			const fields = publicationFields(value, ["owner", "format"], ["id"]);
			return { ...allocation(fields), format: draftFormat(fields.get("format")) };
		});
		return this.#root.track(admission, () =>
			this.#locked(input.id, admission, async (scope) => {
				const exists =
					recover &&
					(await lstat(join(this.#root.paths.drafts, input.id)).then(
						() => true,
						(error: unknown) => {
							if (hasFileErrorCode(error, "ENOENT")) {
								return false;
							}
							throw errorCause(error);
						},
					));
				if (exists) {
					const checked = await this.#open(input.id, input.owner, scope);
					if (
						checked.record.format !== input.format ||
						checked.record.sourceVersion !== undefined ||
						checked.record.copiedFrom !== undefined ||
						checked.record.captureDigest !== undefined
					) {
						throw new DraftConflictError(input.id);
					}
					await collectDraftDirectory(
						checked.files,
						input.format,
						this.#root.fileLimits,
						this.#limits,
						this.#sourceIo,
						scope.signal,
					);
					await checked.verify();
					return snapshot(checked.record, checked.files);
				}
				const files = new OwnedFiles(
					[{ path: draftEntry(input.format), content: { kind: "utf8", text: "" } }],
					this.#root.fileLimits,
				);
				return recover ? this.#installReserved(input, files, scope) : this.#install(input, files, scope);
			}),
		);
	}

	cloneVersion(value: unknown, admission: LockScope): Promise<DraftSnapshot> {
		const input = validateInput(() => {
			const fields = publicationFields(value, ["owner", "ref"], ["id"]);
			return { ...allocation(fields), ref: referenceRef(fields.get("ref")) };
		});
		return this.#root.track(admission, () =>
			runIoScope(async (cloneScope) => {
				const files = await this.#cloneFiles(input.ref, cloneScope);
				const generation = await new RetainedReferences(this.#root).run(cloneScope, async (fence, referenceScope) => {
					const source = await this.#root.publications(referenceScope).publishedReference(input.ref);
					if (!source) {
						throw new StorageRecordError("draft source", new InputValidationError("Missing source publication"));
					}
					checkDraftPaths(
						OwnedFiles.inventoryOf(files).map((file) => file.path),
						source.initialArtefact.format,
					);
					return this.#locked(input.id, referenceScope, async (scope) => {
						const directory = await this.#newGeneration(input.id, scope);
						await fence.retainPublished({
							id: `draft:${input.id}`,
							owner: {
								kind: "draft",
								sessionId: input.owner.sessionId,
								draftId: input.id,
								generation: input.owner.generation,
								recordId: input.owner.bindingId,
							},
							ref: input.ref,
						});
						return { directory, format: source.initialArtefact.format };
					});
				});
				return this.#locked(input.id, cloneScope, (scope) =>
					this.#install({ ...input, format: generation.format }, files, scope, input.ref, generation.directory),
				);
			}, admission.signal),
		);
	}

	/** Only a durable attachment reservation may resume its complete, owner-matching version clone. */
	cloneVersionReserved(value: unknown, admission: LockScope, initialDraft?: InitialDraft): Promise<DraftSnapshot> {
		return this.#cloneVersionReserved(value, admission, initialDraft ?? "reference");
	}

	/** A durable COPY reservation installs an unpublished generation in a new lineage. */
	copyVersionReserved(value: unknown, admission: LockScope): Promise<DraftSnapshot> {
		return this.#cloneVersionReserved(value, admission, "copy");
	}

	#cloneVersionReserved(
		value: unknown,
		admission: LockScope,
		mode: "reference" | "copy" | InitialDraft,
	): Promise<DraftSnapshot> {
		const copy = mode === "copy";
		const input = validateInput(() => {
			const fields = publicationFields(value, ["id", "owner", "ref"]);
			const allocated = allocation(fields);
			const ref = referenceRef(fields.get("ref"));
			if (copy && allocated.owner.artefactId === ref.artefactId) {
				throw new InputValidationError("Copied drafts require independent artefact lineage");
			}
			return { ...allocated, ref };
		});
		return this.#root.track(admission, () =>
			runIoScope(async (cloneScope) => {
				const reserved = await new RetainedReferences(this.#root).run(cloneScope, async (fence, referenceScope) => {
					await fence.retainPublished({
						id: `draft:${input.id}`,
						owner: {
							kind: "draft",
							sessionId: input.owner.sessionId,
							draftId: input.id,
							generation: input.owner.generation,
							recordId: input.owner.bindingId,
						},
						ref: input.ref,
					});
					const source = await this.#root.publications(referenceScope).publishedReference(input.ref);
					if (!source) {
						throw new StorageRecordError("draft source", new InputValidationError("Missing source publication"));
					}
					return { ...input, format: source.initialArtefact.format, ...(copy ? { copiedFrom: input.ref } : {}) };
				});
				const resumed = await this.#locked(input.id, cloneScope, (scope) => this.#resumeVersion(reserved, scope));
				if (resumed) {
					return resumed;
				}
				// The durable draft reference protects the source across the independently pinned content read.
				const files = await this.#cloneFiles(typeof mode === "string" ? input.ref : mode, cloneScope);
				checkDraftPaths(
					OwnedFiles.inventoryOf(files).map((file) => file.path),
					reserved.format,
				);
				return this.#locked(input.id, cloneScope, async (scope) => {
					const existing = await this.#resumeVersion(reserved, scope);
					return existing ?? this.#installReserved(reserved, files, scope, copy ? undefined : input.ref);
				});
			}, admission.signal),
		);
	}

	async #cloneFiles(source: VersionRef | InitialDraft, scope: LockScope): Promise<OwnedFiles> {
		const own = (files: ReadonlyDeep<CapturedFile[]>) =>
			new OwnedFiles(
				files.map(({ info, data }) => ({ path: info.path, content: { kind: "bytes", data } })),
				this.#root.fileLimits,
			);
		if (!("operation" in source)) {
			const read = await new PublishedReads(this.#root).read({ ref: source }, scope);
			return own(read.files);
		}
		const owned = own(await this.#root.publications(scope).referenceDraft(source.operation));
		if (parseCaptureInventory(OwnedFiles.inventoryOf(owned), this.#root.fileLimits).digest !== source.digest) {
			throw new StorageRecordError(
				"reference attachment draft",
				new InputValidationError("Draft files disagree with the reservation"),
			);
		}
		return owned;
	}

	async #resumeVersion(
		input: NewDraft & { readonly ref: NonNullable<DraftRecord["sourceVersion"]> },
		scope: LockScope,
	): Promise<DraftSnapshot | undefined> {
		const exists = await lstat(join(this.#root.paths.drafts, input.id)).then(
			() => true,
			(error: unknown) => {
				if (hasFileErrorCode(error, "ENOENT")) {
					return false;
				}
				throw errorCause(error);
			},
		);
		if (!exists) {
			return undefined;
		}
		const checked = await this.#open(input.id, input.owner, scope);
		if (
			checked.record.format !== input.format ||
			checked.record.captureDigest !== undefined ||
			(input.copiedFrom
				? checked.record.sourceVersion !== undefined ||
					!checked.record.copiedFrom ||
					!sameReference(checked.record.copiedFrom, input.copiedFrom)
				: checked.record.copiedFrom !== undefined ||
					!checked.record.sourceVersion ||
					!sameReference(checked.record.sourceVersion, input.ref))
		) {
			throw new DraftConflictError(input.id);
		}
		await collectDraftDirectory(
			checked.files,
			input.format,
			this.#root.fileLimits,
			this.#limits,
			this.#sourceIo,
			scope.signal,
		);
		await checked.verify();
		return snapshot(checked.record, checked.files);
	}

	/** Only the canonical COPY reservation may install or resume these checked capture bytes. */
	copyCaptureReserved(value: unknown, files: OwnedFiles, admission: LockScope): Promise<DraftSnapshot> {
		const input = validateInput(() => {
			const fields = publicationFields(value, ["id", "owner", "format", "captureDigest"]);
			const format = draftFormat(fields.get("format"));
			const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(files), this.#root.fileLimits);
			if (fields.get("captureDigest") !== inventory.digest) {
				throw new InputValidationError("Capture bytes disagree with the reservation");
			}
			checkDraftPaths(
				inventory.files.map((file) => file.path),
				format,
			);
			return { ...allocation(fields), format, captureDigest: inventory.digest };
		});
		return this.#root.track(admission, () =>
			this.#locked(input.id, admission, async (scope) => {
				const exists = await lstat(join(this.#root.paths.drafts, input.id)).then(
					() => true,
					(error: unknown) => {
						if (hasFileErrorCode(error, "ENOENT")) {
							return false;
						}
						throw errorCause(error);
					},
				);
				if (!exists) {
					return this.#installReserved(input, files, scope);
				}
				const checked = await this.#open(input.id, input.owner, scope);
				if (
					checked.record.format !== input.format ||
					checked.record.captureDigest !== input.captureDigest ||
					checked.record.sourceVersion !== undefined ||
					checked.record.copiedFrom !== undefined
				) {
					throw new DraftConflictError(input.id);
				}
				await checked.verify();
				return snapshot(checked.record, checked.files);
			}),
		);
	}

	inspect(value: unknown, admission: LockScope): Promise<DraftInspection> {
		const id = validateInput(() => {
			const fields = publicationFields(value, ["id"]);
			return draftIdentifier("draft", fields.get("id"));
		});
		return this.#root.track(admission, async () => {
			await this.#existingGeneration(id);
			return this.#locked(id, admission, async (scope) => {
				const checked = await this.#read(id, scope);
				await checked.verify();
				return {
					draft: snapshot(checked.record, checked.files),
					birthOwner: { ...checked.record.owner },
					format: checked.record.format,
				};
			});
		});
	}

	reopen(value: unknown, admission: LockScope): Promise<DraftSnapshot> {
		const input = parseDraftAccess(value);
		return this.#root.track(admission, async () => {
			await this.#existingGeneration(input.id);
			return this.#locked(input.id, admission, async (scope) => {
				const checked = await this.#open(input.id, input.owner, scope);
				await checked.verify();
				return snapshot(checked.record, checked.files);
			});
		});
	}

	collect(value: unknown, admission: LockScope, expectedFormat?: Format): Promise<OwnedFiles> {
		const input = parseDraftAccess(value);
		const format = validateInput(() => (expectedFormat === undefined ? undefined : draftFormat(expectedFormat)));
		return this.#root.track(admission, async () => {
			await this.#existingGeneration(input.id);
			return this.#locked(input.id, admission, async (scope) => {
				const checked = await this.#open(input.id, input.owner, scope);
				if (format !== undefined && checked.record.format !== format) {
					throw new DraftConflictError(input.id);
				}
				const files = await collectDraftDirectory(
					checked.files,
					checked.record.format,
					this.#root.fileLimits,
					this.#limits,
					this.#sourceIo,
					scope.signal,
				);
				await checked.verify();
				return files;
			});
		});
	}

	payloadUsage(
		includesDraft: (draft: Pick<DraftRecord, "id" | "owner">) => boolean,
		admission: LockScope,
	): Promise<{ readonly draftCount: number; readonly checkedDraftPayloadBytes: number }> {
		return this.#root.track(admission, async () => {
			checkTreeCancellation(this.#root.paths.drafts, admission.signal);
			const ancestor = await ManagedDirectory.admit(this.#root.path);
			const drafts = await ancestor.child("drafts");
			const checkCancellation = () => {
				checkTreeCancellation(drafts.path, admission.signal);
			};
			const visitDrafts = (visit: (id: DraftId) => void | Promise<void>) =>
				drafts.inspectEntries(
					Number.MAX_SAFE_INTEGER,
					(name) => {
						const id = parseIdentifier("draft", name);
						if (!id.ok) {
							throw new UnsafeStoreEntryError(drafts.path);
						}
						return visit(id.value);
					},
					checkCancellation,
				);
			const readNamespaceStat = async () => {
				try {
					return await this.#sourceIo.lstat(drafts.path);
				} catch (error) {
					throw new StorageIoError(drafts.path, errorCause(error));
				}
			};
			const before = await readNamespaceStat();
			const inventory = new Set<DraftId>();
			let draftCount = 0;
			let checkedDraftPayloadBytes = 0;
			await visitDrafts(async (id) => {
				if (inventory.has(id)) {
					throw new UnsafeStoreEntryError(drafts.path);
				}
				inventory.add(id);
				const generation = await drafts.child(id);
				const bytes = await this.#measurePayload(id, generation, includesDraft, admission);
				if (bytes === undefined) {
					return;
				}
				draftCount += 1;
				checkedDraftPayloadBytes += bytes;
				if (!Number.isSafeInteger(checkedDraftPayloadBytes)) {
					throw new StorageRecordError("draft payload", new InputValidationError("Usage exceeds safe integer range"));
				}
			});
			await visitDrafts((id) => {
				if (!inventory.delete(id)) {
					throw new DraftSourceChangedError(drafts.path);
				}
			});
			if (inventory.size > 0) {
				throw new DraftSourceChangedError(drafts.path);
			}
			requireSameFile(drafts.path, before, await readNamespaceStat());
			await drafts.verify();
			checkCancellation();
			return { draftCount, checkedDraftPayloadBytes };
		});
	}

	#measurePayload(
		id: DraftId,
		generation: ManagedDirectory,
		includesDraft: (draft: Pick<DraftRecord, "id" | "owner">) => boolean,
		admission: LockScope,
	) {
		return this.#locked(
			id,
			admission,
			async (scope) => {
				const checked = await this.#read(id, scope, generation);
				try {
					const payload = includesDraft(checked.record)
						? await measureDraftDirectory(
								checked.files,
								checked.record.format,
								this.#limits,
								this.#sourceIo,
								scope.signal,
							)
						: undefined;
					await checked.verify();
					return payload;
				} catch (error) {
					if (error instanceof InputValidationError) {
						throw new StorageRecordError("draft payload", error);
					}
					throw errorCause(error);
				}
			},
			true,
		);
	}

	/** Query prechecks avoid creating missing-ID lock inodes; #read repeats this admission under the lock. */
	async #existingGeneration(id: DraftId): Promise<ManagedDirectory> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const drafts = await ancestor.child("drafts");
		return drafts.child(id);
	}

	async #open(id: DraftId, owner: DraftOwner, scope: LockScope, allocated?: ManagedDirectory) {
		const checked = await this.#read(id, scope, allocated);
		if (JSON.stringify(checked.record.owner) !== JSON.stringify(owner)) {
			throw new DraftConflictError(id);
		}
		return checked;
	}

	async #read(id: DraftId, scope: LockScope, allocated?: ManagedDirectory) {
		const generation = allocated ?? (await this.#existingGeneration(id));
		const names = await generation.names(3);
		if (names.length !== 2 || !names.includes("metadata.json") || !names.includes("files")) {
			throw new StorageRecordError(
				"draft generation",
				new InputValidationError("Incomplete or unknown generation entries"),
			);
		}
		const metadata = await new CheckedJsonRecordReader({
			maximumBytes: 16_384,
			failure: (_kind, _path, cause) =>
				new StorageRecordError(
					"draft metadata",
					cause ?? new InputValidationError("Missing or corrupt draft metadata"),
				),
		}).read(generation, "metadata.json", { signal: scope.signal });
		const record = decodeDraftRecord(metadata.value, this.#root.identity.storageId, id);
		const files = await generation.child("files");
		return {
			record,
			files,
			verify: async () => {
				await files.verify();
				await metadata.verify();
				const current = await generation.names(3);
				if (current.length !== 2 || !current.includes("metadata.json") || !current.includes("files")) {
					throw new StorageRecordError("draft generation", new InputValidationError("Generation namespace changed"));
				}
			},
		};
	}

	async #newGeneration(id: DraftId, scope: LockScope): Promise<ManagedDirectory> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const drafts = await ancestor.child("drafts");
		const path = join(drafts.path, id);
		checkTreeCancellation(path, scope.signal);
		try {
			await mkdir(path, { mode: 0o700 });
		} catch (error) {
			if (hasFileErrorCode(error, "EEXIST")) {
				throw new DraftConflictError(id);
			}
			throw new StorageIoError(path, errorCause(error));
		}
		return drafts.child(id);
	}

	async #installReserved(
		input: NewDraft,
		files: OwnedFiles,
		scope: LockScope,
		sourceVersion?: DraftRecord["sourceVersion"],
	): Promise<DraftSnapshot> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const temporary = await ancestor.child("temporary");
		const drafts = await ancestor.child("drafts");
		const path = join(drafts.path, input.id);
		checkTreeCancellation(path, scope.signal);
		const stagingPath = await mkdtemp(join(temporary.path, "draft-"));
		const generation = await temporary.child(basename(stagingPath));
		let installed = false;
		try {
			await this.#install(input, files, scope, sourceVersion, generation);
			const checked = await this.#open(input.id, input.owner, scope, generation);
			await collectDraftDirectory(
				checked.files,
				input.format,
				this.#root.fileLimits,
				this.#limits,
				this.#sourceIo,
				scope.signal,
			);
			if (
				checked.record.format !== input.format ||
				JSON.stringify(checked.record.sourceVersion) !== JSON.stringify(sourceVersion) ||
				JSON.stringify(checked.record.copiedFrom) !== JSON.stringify(input.copiedFrom) ||
				checked.record.captureDigest !== input.captureDigest
			) {
				throw new StorageRecordError(
					"draft generation",
					new InputValidationError("Staged draft disagrees with its reservation"),
				);
			}
			await verifySealedTree(checked.files, OwnedFiles.inventoryOf(files), this.#root.fileLimits, scope.signal);
			await checked.verify();
			await drafts.verify();
			checkTreeCancellation(path, scope.signal);
			// The draft lock excludes cooperating installers; leave no await between the absence guard and rename.
			checkDraftDestination(input.id, path);
			nodeAtomicMetadataIo.rename(generation.path, path);
			installed = true;
			await syncDirectory(drafts.path);
			const destination = await drafts.child(input.id);
			return snapshot(checked.record, await destination.child("files"));
		} catch (error) {
			if (!installed) {
				try {
					await generation.verify();
					await rm(generation.path, { recursive: true });
				} catch (cleanupError) {
					throw referenceFailure(error, cleanupError, "Reserved draft preparation and cleanup failed");
				}
			}
			throw errorCause(error);
		}
	}

	async #install(
		input: NewDraft,
		files: OwnedFiles,
		scope: LockScope,
		sourceVersion?: DraftRecord["sourceVersion"],
		allocated?: ManagedDirectory,
	): Promise<DraftSnapshot> {
		const generation = allocated ?? (await this.#newGeneration(input.id, scope));
		await generation.verify();
		const initialNames = await generation.names(1);
		if (initialNames.length > 0) {
			throw new DraftConflictError(input.id);
		}
		const { path } = generation;
		await mkdir(join(generation.path, "files"), { mode: 0o700 }).catch((error: unknown) => {
			throw new StorageIoError(generation.path, errorCause(error));
		});
		const payload = await generation.child("files");
		const destination = new FileTreeDestination(payload.path, this.#destinationIo);
		await mapDrained(OwnedFiles.filesOf(files), async ({ info, data }) => {
			checkTreeCancellation(path, scope.signal);
			await payload.verify();
			const handle = await destination.openFile(info.path);
			await withClosedHandle(handle, async () => {
				await writeComplete(handle, data);
				await handle.sync();
			});
			await payload.verify();
		});
		let record: DraftRecord = {
			schemaVersion: 1,
			storageId: this.#root.identity.storageId,
			id: input.id,
			owner: input.owner,
			format: input.format,
			...(sourceVersion ? { sourceVersion } : {}),
			...(input.copiedFrom ? { copiedFrom: input.copiedFrom } : {}),
		};
		if (input.captureDigest !== undefined) {
			record = { ...record, captureDigest: input.captureDigest };
		}
		await payload.verify();
		const directories = new Set([payload.path]);
		for (const file of OwnedFiles.inventoryOf(files)) {
			const components = file.path.split("/");
			components.pop();
			let parent = payload.path;
			for (const component of components) {
				parent = join(parent, component);
				directories.add(parent);
			}
		}
		await mapDrained([...directories], (directory) => syncDirectory(directory));
		const names = await generation.names(2);
		if (names.length !== 1 || names[0] !== "files") {
			throw new DraftConflictError(input.id);
		}
		checkTreeCancellation(path, scope.signal);
		const metadataPath = join(generation.path, "metadata.json");
		const metadata = await open(
			metadataPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		).catch((error: unknown) => {
			throw new StorageIoError(metadataPath, errorCause(error));
		});
		await withClosedHandle(metadata, async () => {
			await writeComplete(metadata, new TextEncoder().encode(JSON.stringify(record)));
			await metadata.sync();
		});
		await generation.verify();
		await syncDirectory(generation.path);
		await syncDirectory(dirname(generation.path));
		await generation.verify();
		return snapshot(record, payload);
	}

	async #locked<Value>(
		id: DraftId,
		admission: LockScope,
		use: (scope: LockScope) => Promise<Value>,
		existingOnly = false,
	): Promise<Value> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const locks = await ancestor.child("locks");
		const name = `draft-${id}.lock`;
		const prior = await locks.file(name);
		if (existingOnly && !prior) {
			throw new StorageRecordError("draft lock", new InputValidationError("Missing draft lock"));
		}
		const lock = await this.#root.locks.acquire(join(locks.path, name), {
			...(admission.signal ? { signal: admission.signal } : {}),
			...(existingOnly ? { existingOnly } : {}),
		});
		const [result] = await Promise.allSettled([
			Promise.try(async () => {
				await prior?.();
				const verify = await locks.file(name);
				if (!verify) {
					throw new UnsafeStoreEntryError(locks.path);
				}
				const work = await lock.run(use, admission.signal);
				await verify();
				return work;
			}),
		]);
		try {
			await lock.close();
		} catch (error) {
			if (result.status === "rejected") {
				throw referenceFailure(result.reason, error, "Draft work and native lock release failed");
			}
			throw errorCause(error);
		}
		if (result.status === "rejected") {
			throw errorCause(result.reason);
		}
		return result.value;
	}
}
