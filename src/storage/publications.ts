import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";

import { parseIdentifier } from "../api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin } from "../api/types.ts";
import { parseCaptureInventory } from "../domain/capture-inventory.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { OwnedFiles } from "../domain/owned-files.ts";
import {
	decodePublicationRecord,
	ownPublication,
	PublicationConflictError,
	PublicationLimitError,
} from "../domain/publication.ts";
import type { CommittedPublication, PublicationInput, PublicationRecord } from "../domain/publication.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";
import { decodeArtefactManifest, decodeBindingSnapshot, operationKeyDigest } from "../domain/storage-model.ts";
import type { ArtefactManifest } from "../domain/storage-model.ts";
import { hasFileErrorCode } from "./atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "./atomic-file-io.ts";
import type { AtomicFileIo } from "./atomic-file-io.ts";
import { finaliseAtomicText, readAtomicText, replaceAtomicText } from "./atomic-file.ts";
import { errorCause, LockCancelledError } from "./errors.ts";
import type { LockScope } from "./kernel-lock.ts";
import { LibraryBundles } from "./library-bundles.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { readReferenceManifest } from "./retained-reference-metadata.ts";
import { RetainedReferences } from "./retained-references.ts";
import { CaptureEvidenceError, SealedCaptures, sealedCaptureInfo } from "./sealed-captures.ts";
import type { StoreRoot } from "./store-root.ts";
import { VERSION_ALLOCATION_LIMITS, VersionAllocations } from "./version-allocations.ts";
import { VersionEnvelopes } from "./version-envelopes.ts";

export interface PublicationGate {
	/** Returns authoritative binding state only while runtime, ancestry and generation match; otherwise undefined. */
	readonly validate: (origin: OperationOrigin) => BindingSnapshot | undefined;
	/** Installs the validated pending successor idempotently. Must not throw or append to Pi. */
	readonly consume: (origin: OperationOrigin, result: CommittedPublication) => void;
}

export interface PublicationOptions {
	readonly now?: () => Date;
	readonly recordIo?: AtomicFileIo;
	readonly manifestIo?: AtomicFileIo;
	readonly rename?: (temporary: string, path: string) => void;
}

function publicationFailure(primaryFailure: unknown, secondaryFailure: unknown, message: string): AggregateError {
	const primary = errorCause(primaryFailure);
	return new AggregateError([primary, errorCause(secondaryFailure)], message, {
		cause: primary,
	});
}

function rejectUnreservedPublication(failure: unknown): Promise<CommittedPublication> {
	return Promise.reject(errorCause(failure));
}

class PublicationRecoveryError extends AggregateError {
	override readonly name = "PublicationRecoveryError";
	constructor(primaryFailure: unknown, recoveryFailure: unknown) {
		const primary = errorCause(primaryFailure);
		super([primary, errorCause(recoveryFailure)], "Publication failed and commit recovery was unavailable", {
			cause: primary,
		});
	}
}

function isPublicationError(value: unknown, errorType: new (...arguments_: readonly never[]) => Error): boolean {
	if (!Error.isError(value)) {
		return false;
	}
	try {
		return value instanceof errorType;
	} catch {
		// Native Errors can retain their identity while their prototype chain becomes uninspectable.
		return false;
	}
}

function mediaType(path: string): string {
	const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	const types: Readonly<Record<string, string>> = {
		html: "text/html",
		htm: "text/html",
		md: "text/markdown",
		css: "text/css",
		js: "text/javascript",
		mjs: "text/javascript",
		json: "application/json",
		txt: "text/plain",
		svg: "image/svg+xml",
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		webp: "image/webp",
		woff: "font/woff",
		woff2: "font/woff2",
		pdf: "application/pdf",
	};
	return types[extension] ?? "application/octet-stream";
}

/** Commits content and reserves a pending successor; it does not attempt Pi registry recording. */
export class Publications {
	readonly #root: StoreRoot;
	readonly #gate: PublicationGate;
	readonly #options: PublicationOptions;
	constructor(root: StoreRoot, gate: PublicationGate, options: PublicationOptions = {}) {
		this.#root = root;
		this.#gate = gate;
		this.#options = options;
	}

	publish(value: unknown, admission: LockScope): Promise<CommittedPublication> {
		const input = ownPublication(value, this.#root.identity.storageId, this.#root.modelLimits);
		const recovery: { committed?: CommittedPublication; outcome?: Promise<CommittedPublication> } = {};
		const remember = (result: CommittedPublication): void => {
			recovery.committed = structuredClone(result);
		};
		return this.#root.track(
			admission,
			() => {
				let inspect = (failure: unknown) => this.#recoverExisting(input, failure, remember);
				const recover = (failure: unknown): Promise<CommittedPublication> => {
					if (recovery.committed) {
						return Promise.resolve(structuredClone(recovery.committed));
					}
					if (recovery.outcome) {
						return rejectUnreservedPublication(failure);
					}
					recovery.outcome = Promise.try(() => inspect(failure));
					return recovery.outcome;
				};
				return this.#locked(
					this.#root.operationPaths(input.operation).lock,
					admission,
					async (scope) => {
						// Once entered, the authoritative record read owns its failures; do not retry a rejected read.
						inspect = rejectUnreservedPublication;
						const existing = await this.#read(input);
						if (existing && existing.requestDigest !== input.requestDigest) {
							throw new PublicationConflictError("operation");
						}
						const reservation = existing ?? (await this.#reserve(input, scope));
						inspect = async (failure: unknown): Promise<CommittedPublication> => {
							const result = await this.#recoverCommit(reservation, failure);
							remember(result);
							this.#consumeIfEligible(reservation);
							return result;
						};
						return this.#publish(input, reservation, scope, recover, remember);
					},
					recover,
				);
			},
			(failure) => {
				if (recovery.committed) {
					return structuredClone(recovery.committed);
				}
				throw errorCause(failure);
			},
		);
	}

	async #locked(
		path: string,
		admission: LockScope,
		use: (scope: LockScope) => Promise<CommittedPublication>,
		recover: (failure: unknown) => Promise<CommittedPublication>,
	): Promise<CommittedPublication> {
		const [acquired] = await Promise.allSettled([
			Promise.try(async () => {
				const ancestor = await ManagedDirectory.admit(this.#root.path);
				const locks = await ancestor.child("locks");
				const before = await locks.file(basename(path));
				const lock = await this.#root.locks.acquire(path, admission.signal ? { signal: admission.signal } : {});
				return { locks, before, lock };
			}),
		]);
		if (acquired.status === "rejected") {
			return recover(acquired.reason);
		}
		const { locks, before, lock } = acquired.value;
		const [result] = await Promise.allSettled([
			Promise.try(async () => {
				await before?.();
				const verify = await locks.file(basename(path));
				if (!verify) {
					throw new InputValidationError("Missing publication lock");
				}
				const output = await lock.run(async (scope) => {
					try {
						return await use(scope);
					} catch (error) {
						// Resolve committed descendants before their native child scope can retain a rejection.
						return recover(error);
					}
				}, admission.signal);
				await verify();
				await locks.verify();
				return output;
			}),
		]);
		const [released] = await Promise.allSettled([Promise.try(() => lock.close())]);
		if (released.status === "rejected") {
			const failure: unknown =
				result.status === "rejected"
					? publicationFailure(result.reason, released.reason, "Publication and lock release failed")
					: released.reason;
			return recover(failure);
		}
		if (result.status === "rejected") {
			return recover(result.reason);
		}
		return result.value;
	}

	async #records(): Promise<ManagedDirectory> {
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		return ancestor.child("operations");
	}

	async #read(input: PublicationInput): Promise<PublicationRecord | undefined> {
		const directory = await this.#records();
		const name = basename(this.#root.operationPaths(input.operation).record);
		const verify = await directory.file(name);
		const stored = await readAtomicText(directory.path, name, VERSION_ALLOCATION_LIMITS.manifestBytes);
		await verify?.();
		await directory.verify();
		if (stored.status === "missing") {
			if (verify) {
				throw new StorageRecordError("publication operation", new InputValidationError("Operation disappeared"));
			}
			return undefined;
		}
		try {
			const value: unknown = JSON.parse(stored.text);
			const record = decodePublicationRecord(value, input.operation, this.#root.modelLimits);
			return record;
		} catch (error) {
			if (isPublicationError(error, PublicationConflictError) || isPublicationError(error, StorageRecordError)) {
				throw error;
			}
			throw new StorageRecordError("publication operation", errorCause(error));
		}
	}

	async #write(record: PublicationRecord, scope: LockScope): Promise<void> {
		const directory = await this.#records();
		const name = basename(this.#root.operationPaths(record.operation).record);
		await directory.file(name);
		await replaceAtomicText(
			directory.path,
			name,
			JSON.stringify(record),
			scope.signal ? { signal: scope.signal } : {},
			this.#options.recordIo,
		);
		await directory.verify();
	}

	#currentBinding(origin: OperationOrigin): BindingSnapshot | undefined {
		const current = this.#gate.validate(origin);
		if (current === undefined) {
			return undefined;
		}
		const binding = decodeBindingSnapshot(current);
		if (
			binding.id !== origin.bindingId ||
			binding.generation !== origin.bindingGeneration ||
			binding.feedback.sessionId !== origin.sessionId
		) {
			return undefined;
		}
		return binding;
	}

	#requireBinding(origin: OperationOrigin, expected?: BindingSnapshot): BindingSnapshot {
		const current = this.#currentBinding(origin);
		if (!current || (expected && JSON.stringify(current) !== JSON.stringify(expected))) {
			throw new PublicationConflictError("generation");
		}
		return current;
	}

	#consumeIfEligible(record: PublicationRecord): void {
		const current = this.#currentBinding(record.origin);
		if (current && JSON.stringify(current) === JSON.stringify(record.binding)) {
			this.#gate.consume(record.origin, structuredClone(record.result));
		}
	}

	async #reserve(input: PublicationInput, scope: LockScope): Promise<PublicationRecord> {
		const binding = this.#requireBinding(input.origin);
		if (binding.id !== input.request.bindingId || binding.generation !== input.request.expectedBindingGeneration) {
			throw new PublicationConflictError("generation");
		}
		const claim = await new VersionAllocations(this.#root).allocate(binding.artefactId, input.operation, scope);
		const manifest = await readReferenceManifest(this.#root, claim.ref, scope);
		this.#checkHead(input, manifest);
		const metadata = manifest ?? input.initialArtefact;
		if (!metadata) {
			throw new InputValidationError("First publication requires initial artefact metadata");
		}
		const entry = "index.html";
		const inventory = parseCaptureInventory(OwnedFiles.inventoryOf(input.files), this.#root.fileLimits);
		if (!inventory.files.some((file) => file.path === entry)) {
			throw new InputValidationError("Missing format entry file");
		}
		const generation = parseIdentifier("generation", `generation_${randomUUID()}`);
		if (!generation.ok) {
			throw new InputValidationError("Invalid generated binding generation");
		}
		const result: CommittedPublication = {
			version: {
				ref: claim.ref,
				title: input.request.title ?? metadata.title,
				versionDescription: input.request.versionDescription,
				createdAt: (this.#options.now?.() ?? new Date()).toISOString(),
				sha256: inventory.digest,
				files: inventory.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256, mediaType: mediaType(path) })),
				libraryBundleId: input.bundleDigest,
			},
			successorBinding: { ...binding, generation: generation.value, selectedVersion: claim.ref },
		};
		const record = decodePublicationRecord(
			{
				schemaVersion: 1,
				kind: "publish",
				operation: input.operation,
				...(input.request.base_version === undefined ? {} : { base_version: input.request.base_version }),
				origin: input.origin,
				binding,
				...(manifest ? {} : { initialArtefact: metadata }),
				requestDigest: input.requestDigest,
				state: "reserved",
				result,
			},
			input.operation,
			this.#root.modelLimits,
		);
		await this.#write(record, scope);
		return record;
	}

	#checkHead(input: PublicationInput, manifest: ArtefactManifest | undefined): void {
		if (manifest?.head?.version !== input.request.base_version) {
			throw new PublicationConflictError("head");
		}
		if ((manifest?.versions.length ?? 0) >= this.#root.modelLimits.versions) {
			throw new PublicationLimitError(this.#root.modelLimits.versions);
		}
	}

	async #committed(
		record: PublicationRecord,
		options: { readonly signal?: Readonly<AbortSignal> | undefined } = {},
	): Promise<CommittedPublication | undefined> {
		const manifest = await readReferenceManifest(this.#root, record.result.version.ref, options);
		const member = manifest?.publications.find(
			(entry) => operationKeyDigest(entry.operation) === operationKeyDigest(record.operation),
		);
		if (!member) {
			if (record.state === "committed") {
				throw new StorageRecordError(
					"publication commit",
					new InputValidationError("Committed operation is not a manifest member"),
				);
			}
			return undefined;
		}
		const version = manifest?.versions.find((entry) => entry.ref.version === member.ref.version);
		if (
			member.requestDigest !== record.requestDigest ||
			JSON.stringify(version) !== JSON.stringify(record.result.version)
		) {
			throw new StorageRecordError(
				"publication commit",
				new InputValidationError("Manifest and reserved operation disagree"),
			);
		}
		return structuredClone(record.result);
	}

	async #publish(
		input: PublicationInput,
		reservation: PublicationRecord,
		scope: LockScope,
		recover: (failure: unknown) => Promise<CommittedPublication>,
		remember: (result: CommittedPublication) => void,
	): Promise<CommittedPublication> {
		let record = reservation;
		const recovered = await this.#committed(record, scope);
		if (recovered) {
			remember(recovered);
			if (record.state !== "committed") {
				await this.#complete(record, scope, recover);
			}
			this.#consumeIfEligible(record);
			return recovered;
		}
		this.#requireBinding(record.origin, record.binding);
		const claim = { schemaVersion: 1 as const, operation: record.operation, ref: record.result.version.ref };
		// The pending reference remains conservative until a real registry receipt is completed.
		await new RetainedReferences(this.#root).run(scope, (fence) =>
			fence.retainPendingPublication({
				id: `publication-${operationKeyDigest(record.operation)}`,
				operation: record.operation,
				ref: claim.ref,
				inventoryDigest: record.result.version.sha256,
				libraryBundleId: input.bundleDigest,
			}),
		);
		const captures = new SealedCaptures(this.#root, this.#root.fileLimits);
		const captureExists = await lstat(this.#root.operationPaths(input.operation).capture).then(
			() => true,
			(error: unknown) => {
				if (hasFileErrorCode(error, "ENOENT")) {
					return false;
				}
				throw errorCause(error);
			},
		);
		const create = record.state === "reserved" && !captureExists;
		if (record.state === "reserved") {
			record = { ...record, state: "capturing" };
			await this.#write(record, scope);
		}
		const capture = create
			? await captures.create(input.operation, input.files, scope)
			: await captures.open(input.operation, scope);
		const captured = sealedCaptureInfo(capture);
		const reserved = parseCaptureInventory(
			record.result.version.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
			this.#root.fileLimits,
		);
		if (
			captured.digest !== record.result.version.sha256 ||
			JSON.stringify(captured.files) !== JSON.stringify(reserved.files)
		) {
			throw new CaptureEvidenceError("mismatch", captured.directory);
		}
		await new LibraryBundles(this.#root).ensure(input.bundleFiles, scope);
		const envelopes = new VersionEnvelopes(this.#root, this.#root.fileLimits);
		const prepared = await envelopes.prepare(capture, scope);
		await new VersionAllocations(this.#root).run(
			record.binding.artefactId,
			input.operation,
			scope,
			(allocated, _paths, allocationScope) => {
				if (allocated.ref.version !== claim.ref.version) {
					throw new PublicationConflictError("operation");
				}
				return envelopes.install(prepared, claim, allocationScope);
			},
		);
		// Durable pending retention already excludes deletion; only binding and artefact CAS locks remain.
		return this.#locked(
			join(this.#root.paths.locks, `binding-${record.binding.id}.lock`),
			scope,
			(bindingScope) =>
				this.#locked(
					this.#root.artefactPaths(record.binding.artefactId).lock,
					bindingScope,
					(commitScope) => this.#commit(input, record, commitScope, recover, remember),
					recover,
				),
			recover,
		);
	}

	async #commit(
		input: PublicationInput,
		record: PublicationRecord,
		scope: LockScope,
		recover: (failure: unknown) => Promise<CommittedPublication>,
		remember: (result: CommittedPublication) => void,
	): Promise<CommittedPublication> {
		const paths = this.#root.artefactPaths(record.binding.artefactId);
		const ancestor = await ManagedDirectory.admit(this.#root.path);
		const artefacts = await ancestor.child("artefacts");
		const directory = await artefacts.child(record.binding.artefactId);
		const manifest = await readReferenceManifest(this.#root, record.result.version.ref, scope);
		this.#checkHead(input, manifest);
		const initial = manifest ?? record.initialArtefact;
		if (!initial) {
			throw new InputValidationError("Missing initial artefact metadata");
		}
		const next = decodeArtefactManifest(
			{
				...initial,
				schemaVersion: 1,
				storageId: this.#root.identity.storageId,
				id: record.binding.artefactId,
				revision: (manifest?.revision ?? 0) + 1,
				title: record.result.version.title,
				head: record.result.version.ref,
				versions: [...(manifest?.versions ?? []), record.result.version],
				publications: [
					...(manifest?.publications ?? []),
					{ operation: record.operation, requestDigest: record.requestDigest, ref: record.result.version.ref },
				],
			},
			this.#root.identity.storageId,
			record.binding.artefactId,
			this.#root.modelLimits,
		);
		const text = JSON.stringify(next);
		if (Buffer.byteLength(text) > VERSION_ALLOCATION_LIMITS.manifestBytes) {
			throw new InputValidationError("Manifest exceeds its byte limit");
		}
		await directory.verify();
		await directory.file("manifest.json");
		try {
			await finaliseAtomicText(
				paths.directory,
				"manifest.json",
				text,
				(temporary, path) => {
					if (scope.signal?.aborted === true) {
						throw new LockCancelledError(path);
					}
					this.#requireBinding(record.origin, record.binding);
					(this.#options.rename ?? nodeAtomicMetadataIo.rename)(temporary, path);
					remember(record.result);
					this.#consumeIfEligible(record);
				},
				scope.signal ? { signal: scope.signal } : {},
				this.#options.manifestIo ?? nodeAtomicFileIo,
			);
		} catch (error) {
			// Read independent of cancellation while native locks and the admitted pipeline remain alive.
			await recover(error);
			this.#consumeIfEligible(record);
		}
		await this.#complete(record, scope, recover);
		return structuredClone(record.result);
	}

	async #recoverExisting(
		input: PublicationInput,
		primaryFailure: unknown,
		remember: (result: CommittedPublication) => void,
	): Promise<CommittedPublication> {
		let record: PublicationRecord | undefined = undefined;
		try {
			// The owned key and canonical digest are available even before the first lock callback.
			record = await this.#read(input);
		} catch (error) {
			throw new PublicationRecoveryError(primaryFailure, error);
		}
		if (record && record.requestDigest !== input.requestDigest) {
			throw new PublicationConflictError("operation", { cause: errorCause(primaryFailure) });
		}
		if (!record) {
			throw errorCause(primaryFailure);
		}
		const result = await this.#recoverCommit(record, primaryFailure);
		remember(result);
		this.#consumeIfEligible(record);
		return result;
	}

	async #recoverCommit(record: PublicationRecord, primaryFailure: unknown): Promise<CommittedPublication> {
		let committed: CommittedPublication | undefined = undefined;
		try {
			committed = await this.#committed(record);
		} catch (error) {
			throw new PublicationRecoveryError(primaryFailure, error);
		}
		if (!committed) {
			throw errorCause(primaryFailure);
		}
		return committed;
	}

	async #complete(
		record: PublicationRecord,
		scope: LockScope,
		recover: (failure: unknown) => Promise<CommittedPublication>,
	): Promise<void> {
		try {
			await this.#write({ ...record, state: "committed" }, scope);
		} catch (error) {
			// A failed completion write cannot undo independently checked manifest membership.
			await recover(error);
		}
	}
}
