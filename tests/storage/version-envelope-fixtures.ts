import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { AllocationClaim, OperationKey } from "../../src/domain/storage-model.ts";
import type { FileTreeIo } from "../../src/storage/file-tree.ts";
import type { LockScope } from "../../src/storage/kernel-lock.ts";
import { SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import type { SealedCapture } from "../../src/storage/sealed-captures.ts";
import type { TreeReadIo } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import type { EnvelopeRecordMetadataIo } from "../../src/storage/version-envelope-evidence.ts";
import type { VersionEnvelopeWriter } from "../../src/storage/version-envelope-io.ts";
import { VersionEnvelopes } from "../../src/storage/version-envelopes.ts";
import type { PreparedVersion, VersionEnvelopeDependencies } from "../../src/storage/version-envelopes.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";

export { closingHandle } from "./version-envelope-handle.ts";

export interface EnvelopeFixture {
	readonly root: StoreRoot;
	readonly key: OperationKey;
	readonly envelopes: VersionEnvelopes;
	readonly captures: SealedCaptures;
	readonly capture: SealedCapture;
	readonly prepared: PreparedVersion;
	readonly admission: LockScope;
	readonly run: <Value>(use: (claim: AllocationClaim, scope: LockScope) => Promise<Value>) => Promise<Value>;
}

export async function withEnvelopeFixture(
	use: (fixture: EnvelopeFixture) => Promise<void>,
	dependencies: VersionEnvelopeDependencies = {},
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-envelopes-"));
	const root = await StoreRoot.open(join(directory, "store"));
	try {
		await root.run(async (admission) => {
			const key: OperationKey = {
				storageId: root.identity.storageId,
				sessionId: "session",
				consumerId: "consumer",
				operationId: newOperationId(),
			};
			const captures = new SealedCaptures(root);
			const envelopes = new VersionEnvelopes(root, undefined, dependencies);
			const capture = await captures.create(
				key,
				[{ path: "index", content: { kind: "utf8", text: "original" } }],
				admission,
			);
			const prepared = await envelopes.prepare(capture, admission);
			await use({
				root,
				key,
				envelopes,
				captures,
				capture,
				prepared,
				admission,
				run: (useClaim) =>
					new VersionAllocations(root).run(allocation.ref.artefactId, key, admission, (claim, _paths, scope) =>
						useClaim(claim, scope),
					),
			});
		});
	} finally {
		await root.close();
		await rm(directory, { recursive: true, force: true });
	}
}

export async function withRejectedEnvelope(
	use: (fixture: EnvelopeFixture, claim: AllocationClaim, scope: LockScope) => Promise<Error>,
	dependencies: VersionEnvelopeDependencies = {},
): Promise<void> {
	const state: { expected?: Error } = {};
	const [result] = await Promise.allSettled([
		withEnvelopeFixture(async (fixture) => {
			await fixture.run(async (claim, scope) => {
				state.expected = await use(fixture, claim, scope);
			});
		}, dependencies),
	]);
	expect({ result, expectedProvided: state.expected instanceof Error }).toStrictEqual({
		result: { status: "rejected", reason: state.expected },
		expectedProvided: true,
	});
}

export function installationEvidence(capture: SealedCapture, claim: AllocationClaim): object {
	const { files, totalBytes, digest } = sealedCaptureInfo(capture);
	return { schemaVersion: 1, ref: claim.ref, operation: claim.operation, files, totalBytes, digest };
}

export function envelopeReadIo(): TreeReadIo {
	return { openRead: (path) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) };
}

export function envelopeMetadataIo(): EnvelopeRecordMetadataIo {
	return { lstat, stat: (handle) => handle.stat() };
}

export function envelopeWriter(): VersionEnvelopeWriter {
	return {
		createPreparation: (prefix) => mkdtemp(prefix),
		createEnvelope: async (path) => {
			await mkdir(path, { mode: 0o700 });
		},
		movePayload: (source, destination) => rename(source, destination),
		removePreparation: (path) => rm(path, { recursive: true }),
	};
}

export function envelopeIo(use?: (path: string, handle: FileHandle) => Promise<void | FileHandle>): FileTreeIo {
	return {
		createDirectory: (path) => mkdir(path, { mode: 0o700 }),
		openExclusive: async (path) => {
			const handle = await open(
				path,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o600,
			);
			return (await use?.(path, handle)) ?? handle;
		},
	};
}
