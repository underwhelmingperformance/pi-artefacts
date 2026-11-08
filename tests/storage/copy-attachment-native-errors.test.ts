/// <reference lib="esnext.error" />

import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { CommittedBinding } from "../../src/domain/binding-create.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { CopyAttachments } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { copyGate, copyInput, copyRecord } from "./copy-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

type Poison = "sentinel" | "original" | "revoked";
type Invocation = "awaited" | "detached";
type CommitPhase = "origin" | "before-rename" | "after-rename";

function poisonedNativeError(poison: Poison) {
	const failure = new Error("Native COPY commit failure with a poisoned prototype");
	const sentinel = new Error("Prototype trap must not replace the original native failure");
	const prototype = Proxy.revocable(Error.prototype, {
		getPrototypeOf: () => {
			if (poison === "original") {
				throw failure;
			}
			throw sentinel;
		},
	});
	Object.setPrototypeOf(failure, prototype.proxy);
	if (poison === "revoked") {
		prototype.revoke();
	}
	return { failure, sentinel };
}

async function captureFailure(pending: Promise<unknown>): Promise<{ readonly failure: unknown }> {
	try {
		await pending;
	} catch (error) {
		return { failure: error };
	}
	throw new Error("Expected a COPY commit failure");
}

function atomicFailure(value: unknown): AtomicFileError | undefined {
	try {
		return Error.isError(value) && value instanceof AtomicFileError ? value : undefined;
	} catch {
		return undefined;
	}
}

function atomicFailureFacts(value: unknown, original: Readonly<Error>, sentinel: Readonly<Error>) {
	const atomic = atomicFailure(value);
	return {
		native: Error.isError(value),
		atomic: atomic !== undefined,
		kind: atomic?.kind,
		path: atomic?.path,
		retainsOriginal: atomic?.cause === original,
		returnsSentinel: value === sentinel,
	};
}

function invoke(root: StoreRoot, attachments: CopyAttachments, input: unknown, mode: Invocation) {
	const tracked: { receipt?: Promise<CommittedBinding>; receiptSettled: boolean } = { receiptSettled: false };
	const observeReceipt = async (receipt: Promise<CommittedBinding>): Promise<void> => {
		try {
			await receipt;
		} finally {
			tracked.receiptSettled = true;
		}
	};
	const admission = root.run<CommittedBinding | string>((scope) => {
		tracked.receipt = attachments.attach(input, scope);
		void Promise.allSettled([observeReceipt(tracked.receipt)]);
		if (mode === "awaited") {
			return tracked.receipt;
		}
		return Promise.resolve("callback returned");
	});
	return {
		admission,
		get receiptSettled(): boolean {
			return tracked.receiptSettled;
		},
		get receipt(): Promise<CommittedBinding> {
			if (!tracked.receipt) {
				throw new Error("COPY admission has not invoked the attachment");
			}
			return tracked.receipt;
		},
	};
}

async function reserveCopy(root: StoreRoot, input: ReturnType<typeof copyInput>) {
	const interruption = new Error("Interrupt native COPY binding installation before rename");
	const { failure } = await captureFailure(
		root.run((scope) =>
			new CopyAttachments(root, copyGate(), {
				rename: () => {
					throw interruption;
				},
			}).attach(input, scope),
		),
	);
	if (!Error.isError(failure) || !(failure instanceof AtomicFileError) || failure.cause !== interruption) {
		throw new Error("Expected native atomic interruption while preparing the COPY reservation", { cause: failure });
	}
	return copyRecord(root, input);
}

function commitFault(root: StoreRoot, phase: CommitPhase, failure: Readonly<Error>) {
	const gate = copyGate();
	const observed = {
		reservationValidated: false,
		finalGateFailed: false,
		renameInvoked: false,
		stagedRegularFile: false,
		renamed: false,
		installedRegularFile: false,
	};
	return {
		gate,
		observed,
		attachments: new CopyAttachments(
			root,
			{
				validate: (origin) => {
					// The stored reservation is eligible; the next authority check rejects its final binding commit.
					if (phase === "origin" && observed.reservationValidated) {
						observed.finalGateFailed = true;
						throw errorCause(failure);
					}
					observed.reservationValidated = true;
					return gate.validate(origin);
				},
				consume: (origin, result) => {
					gate.consume(origin, result);
				},
			},
			{
				rename: (temporary, destination) => {
					observed.renameInvoked = true;
					observed.stagedRegularFile = nodeAtomicMetadataIo.lstat(temporary).isFile();
					if (phase === "after-rename") {
						nodeAtomicMetadataIo.rename(temporary, destination);
						observed.renamed = true;
						observed.installedRegularFile = nodeAtomicMetadataIo.lstat(destination).isFile();
					}
					throw errorCause(failure);
				},
			},
		),
	};
}

describe("copy attachment genuine native commit errors", () => {
	it.each([
		{ phase: "origin", poison: "sentinel", mode: "awaited" },
		{ phase: "origin", poison: "sentinel", mode: "detached" },
		{ phase: "origin", poison: "original", mode: "awaited" },
		{ phase: "origin", poison: "original", mode: "detached" },
		{ phase: "origin", poison: "revoked", mode: "awaited" },
		{ phase: "origin", poison: "revoked", mode: "detached" },
		{ phase: "before-rename", poison: "sentinel", mode: "awaited" },
		{ phase: "before-rename", poison: "sentinel", mode: "detached" },
		{ phase: "before-rename", poison: "original", mode: "awaited" },
		{ phase: "before-rename", poison: "original", mode: "detached" },
		{ phase: "before-rename", poison: "revoked", mode: "awaited" },
		{ phase: "before-rename", poison: "revoked", mode: "detached" },
	] as const)("cleans native staging at $phase with $poison poison for $mode work", async ({ phase, poison, mode }) => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = copyInput(source.version.ref);
			const manifestPath = root.artefactPaths(source.version.ref.artefactId).manifest;
			const originalManifest = await readFile(manifestPath);
			const reserved = await reserveCopy(root, input);
			const before = await readdir(root.paths.operations);
			const { failure, sentinel } = poisonedNativeError(poison);
			expect(Error.isError(failure)).toBe(true);
			const fault = commitFault(root, phase, failure);
			const invocation = invoke(root, fault.attachments, input, mode);
			const { failure: admissionFailure } = await captureFailure(invocation.admission);
			const { failure: receiptFailure } = await captureFailure(invocation.receipt);
			const names = await readdir(root.paths.operations);
			const expectedFault = {
				origin: {
					reservationValidated: true,
					finalGateFailed: true,
					renameInvoked: false,
					stagedRegularFile: false,
					renamed: false,
					installedRegularFile: false,
				},
				"before-rename": {
					reservationValidated: true,
					finalGateFailed: false,
					renameInvoked: true,
					stagedRegularFile: true,
					renamed: false,
					installedRegularFile: false,
				},
			};
			const expectedFailure = {
				native: true,
				atomic: true,
				kind: "io",
				path: root.operationPaths(reserved.operation).record,
				retainsOriginal: true,
				returnsSentinel: false,
			};
			expect({
				admission: atomicFailureFacts(admissionFailure, failure, sentinel),
				receipt: atomicFailureFacts(receiptFailure, failure, sentinel),
				record: await copyRecord(root, input),
				stateBeforeFailure: reserved.state,
				fault: fault.observed,
				operations: names.toSorted(),
				consumed: fault.gate.consumed,
			}).toStrictEqual({
				admission: expectedFailure,
				receipt: expectedFailure,
				record: reserved,
				stateBeforeFailure: "reserved",
				fault: expectedFault[phase],
				operations: before.toSorted(),
				consumed: [],
			});
			const entry = join(reserved.result.binding.draft.directory, "index.html");
			await writeFile(entry, "edited reserved COPY");
			await expect(
				root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope)),
			).resolves.toStrictEqual(reserved.result);
			expect({
				entry: await readFile(entry, "utf8"),
				originalManifest: await readFile(manifestPath),
			}).toStrictEqual({ entry: "edited reserved COPY", originalManifest });
		});
	});

	it.each([
		{ poison: "sentinel", mode: "awaited" },
		{ poison: "sentinel", mode: "detached" },
		{ poison: "original", mode: "awaited" },
		{ poison: "original", mode: "detached" },
		{ poison: "revoked", mode: "awaited" },
		{ poison: "revoked", mode: "detached" },
	] as const)(
		"returns the actual unpublished receipt after native rename with $poison poison for $mode work",
		async ({ poison, mode }) => {
			await withReferenceStore(async (root) => {
				const source = await seedReferenceVersion(root);
				const input = copyInput(source.version.ref);
				const reserved = await reserveCopy(root, input);
				const before = await readdir(root.paths.operations);
				const { failure } = poisonedNativeError(poison);
				expect(Error.isError(failure)).toBe(true);
				const fault = commitFault(root, "after-rename", failure);
				const invocation = invoke(root, fault.attachments, input, mode);
				const outcome = await invocation.admission;
				expect(invocation.receiptSettled).toBe(true);
				const receipt = await invocation.receipt;
				const outputs = { awaited: reserved.result, detached: "callback returned" };
				const names = await readdir(root.paths.operations);
				const artefacts = await readdir(root.paths.artefacts);
				expect({
					outcome,
					receipt,
					stateBeforeRename: reserved.state,
					record: await copyRecord(root, input),
					fault: fault.observed,
					operations: names.toSorted(),
					selected: "selectedVersion" in receipt.binding,
					draftSource: "sourceVersion" in receipt.binding.draft,
					published: artefacts.includes(receipt.binding.artefactId),
					consumed: fault.gate.consumed,
				}).toStrictEqual({
					outcome: outputs[mode],
					receipt: reserved.result,
					stateBeforeRename: "reserved",
					record: { ...reserved, state: "committed" },
					fault: {
						reservationValidated: true,
						finalGateFailed: false,
						renameInvoked: true,
						stagedRegularFile: true,
						renamed: true,
						installedRegularFile: true,
					},
					operations: before.toSorted(),
					selected: false,
					draftSource: false,
					published: false,
					consumed: [{ origin: input.origin, result: reserved.result }],
				});
				const entry = join(receipt.binding.draft.directory, "index.html");
				await writeFile(entry, "edited committed COPY");
				await expect(
					root.run((scope) => new CopyAttachments(root, copyGate()).attach(input, scope)),
				).resolves.toStrictEqual(reserved.result);
				await expect(readFile(entry, "utf8")).resolves.toBe("edited committed COPY");
			});
		},
	);
});
