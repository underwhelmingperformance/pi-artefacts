import { constants } from "node:fs";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RegistryStatus } from "../../src/api/types.ts";
import { decodePublicationRecord, ownPublication, publicationRecordId } from "../../src/domain/publication.ts";
import type { PublicationOperation, PublicationRecord } from "../../src/domain/publication.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { errorCause, LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { LibraryBundles } from "../../src/storage/library-bundles.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { PublicationGate, PublicationOptions } from "../../src/storage/publications.ts";
import { CaptureEvidenceError, SealedCaptures } from "../../src/storage/sealed-captures.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import type { TreeReadIo } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelopes.ts";
import {
	nextPublication,
	publicationInput,
	PublicationProtocol,
	RecordingPublicationProtocol,
} from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

async function stagePublication(
	root: StoreRoot,
	gate: PublicationGate,
	input: ReturnType<typeof publicationInput>,
	options: PublicationOptions = {},
): Promise<PublicationRecord> {
	await expect(
		root.run((scope) =>
			new Publications(root, gate, {
				...options,
				rename: () => {
					throw new Error("Interrupted before manifest replacement");
				},
			}).publish(input, scope),
		),
	).rejects.toBeInstanceOf(AtomicFileError);
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
	return decodePublicationRecord(raw, owned.operation, root.modelLimits);
}

function inspection(record: PublicationRecord, committed: boolean, registry?: RegistryStatus): PublicationOperation {
	const core = {
		kind: "publish" as const,
		operationId: record.operation.operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		recordId: publicationRecordId(record.operation),
	};
	return committed
		? {
				...core,
				status: "committed",
				result: record.result,
				...(registry
					? {
							receipt: {
								operationId: record.operation.operationId,
								binding: record.result.successorBinding,
								version: record.result.version,
								registry,
							},
						}
					: {}),
			}
		: { ...core, status: "pending", phase: "capturing" };
}

function captureReadFailure(failure: Readonly<Error>): TreeReadIo {
	return { openRead: () => Promise.reject(failure) };
}

function inspectedError(
	value: { readonly ok: true } | { readonly ok: false; readonly error: Readonly<Error> },
): Readonly<Error> {
	if (value.ok) {
		throw new Error("Expected capture read failure");
	}
	return value.error;
}

function captureFailure(path: string, kind: string): Error {
	if (kind === "wrapped-cancel") {
		return new CaptureEvidenceError("corrupt", path, new LockCancelledError(path));
	}
	const io = new StorageIoError(path, Object.assign(new Error("Injected device failure"), { code: "EIO" }));
	return kind === "direct" ? io : new CaptureEvidenceError("corrupt", path, io);
}

function captureCloseFaults(path: string, kind: string) {
	const io = new StorageIoError(path, Object.assign(new Error("Device unavailable"), { code: "EIO" }));
	const semantic = new TreeVerificationError(path);
	return kind === "io" ? { primary: io, secondary: semantic } : { primary: semantic, secondary: io };
}

function failingHandleIo(primary: Readonly<Error>, secondary: Readonly<Error>): TreeReadIo {
	return {
		openRead: async (path) => {
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			const close = handle.close.bind(handle);
			handle.stat = (): Promise<never> => Promise.reject(primary);
			handle.close = async () => {
				await close();
				throw errorCause(secondary);
			};
			return handle;
		},
	};
}

async function rejectedError(pending: Promise<unknown>): Promise<Error> {
	try {
		await pending;
	} catch (error) {
		if (error instanceof Error) {
			return error;
		}
		throw new Error("Expected an actual Error", { cause: error });
	}
	throw new Error("Expected an error");
}

function primaryErrors(failure: Readonly<Error>) {
	if (!(failure instanceof AggregateError)) {
		throw new Error("Expected an aggregate error", { cause: failure });
	}
	const errors: readonly unknown[] = failure.errors;
	return { cause: failure.cause, errors };
}

function terminalFailure(
	record: PublicationRecord,
	code: "source_changed" | "conflict" = "source_changed",
): PublicationOperation {
	const core = inspection(record, false);
	return {
		kind: "publish",
		operationId: core.operationId,
		origin: core.origin,
		requestDigest: core.requestDigest,
		recordId: core.recordId,
		status: "failed",
		error: {
			code,
			message:
				code === "conflict"
					? "Publication base version does not match the artefact head"
					: "Publication capture is missing or does not match its sealed inventory",
			retryable: false,
			operationId: core.operationId,
		},
	};
}

function captureFaultOutcome(record: PublicationRecord, primary: string): PublicationOperation {
	return primary === "io" ? inspection(record, false) : terminalFailure(record);
}

function ineligibleState(record: PublicationRecord, kind: string) {
	const state = { active: true, anchor: record.origin.anchorEntryId ?? "anchor", binding: record.binding };
	if (kind === "runtime") {
		return { ...state, active: false };
	}
	if (kind === "anchor") {
		return { ...state, anchor: "other-branch" };
	}
	if (kind === "routing") {
		return {
			...state,
			binding: {
				...record.binding,
				feedback: { ...record.binding.feedback, kind: "consumer" as const, consumerId: "other-route" },
			},
		};
	}
	return { ...state, binding: { ...record.binding, generation: record.result.successorBinding.generation } };
}

function stagedManifest(enter: () => void, release: Promise<void>): AtomicFileIo {
	return {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			return {
				...handle,
				close: async () => {
					await handle.close();
					enter();
					await release;
				},
			};
		},
	};
}

function interruptedCompletion(): AtomicFileIo {
	let writes = 0;
	return {
		...nodeAtomicFileIo,
		rename: async (source, destination) => {
			writes += 1;
			if (writes === 1) {
				throw new Error("Interrupted completion");
			}
			await nodeAtomicFileIo.rename(source, destination);
		},
	};
}

function resumedFaultLocks(
	root: StoreRoot,
	target: string,
	state: Readonly<{ committed: boolean }>,
	kind: string,
): KernelLockProvider {
	let injected = false;
	return {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					if (kind === "operation-close" && path === target && state.committed && !injected) {
						injected = true;
						throw new Error("Closed operation lock before failure");
					}
				},
			};
		},
	};
}

function resumedFaultOptions(kind: string, committed: () => void, abort: () => void): PublicationOptions {
	return {
		...(kind === "completion" ? { recordIo: interruptedCompletion() } : {}),
		rename: (source, destination) => {
			nodeAtomicMetadataIo.rename(source, destination);
			committed();
			if (kind === "rename-throw") {
				throw new Error("Resumed manifest was committed");
			}
			if (kind === "rename-abort") {
				abort();
			}
		},
	};
}

async function rewindEnvelope(root: StoreRoot, record: PublicationRecord, kind: string): Promise<void> {
	const path = root.versionPath(record.result.version.ref);
	if (kind === "missing") {
		await rm(path, { recursive: true });
		return;
	}
	await rm(join(path, "installed.json"));
	if (kind === "intent") {
		await rm(join(path, "files"), { recursive: true });
	}
}

describe("publication sealed-work reconciliation", () => {
	it.each(["missing", "intent", "payload"])(
		"resumes sealed work through a recognised %s envelope state",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const record = await stagePublication(root, gate, input);
				await rewindEnvelope(root, record, kind);
				await expect(
					root.run((scope) => new Publications(root, gate).reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(inspection(record, true));
				const publishedPath = join(root.versionPath(record.result.version.ref), "files", "index.html");
				await expect(readFile(publishedPath, "utf8")).resolves.toBe(input.request.source.files[0].content.text);
			});
		},
	);

	it("durably fails a stored head assertion instead of resuming sealed work against a newer head", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const first = await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope));
			const gate = new PublicationProtocol();
			gate.binding = first.successorBinding;
			const next = nextPublication(input, first);
			const record = await stagePublication(root, gate, next);
			const competitor = new PublicationProtocol();
			competitor.binding = first.successorBinding;
			await root.run((scope) => new Publications(root, competitor).publish(nextPublication(input, first), scope));
			await expect(
				root.run((scope) => new Publications(root, gate).reconcile(originScope, next.operationId, scope)),
			).resolves.toStrictEqual(terminalFailure(record, "conflict"));
			expect(gate.consumed).toStrictEqual([]);
		});
	});

	it.each(["anchor", "runtime", "generation", "routing"])(
		"does not resume or consume %s-ineligible sealed work",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const record = await stagePublication(root, gate, input);
				Object.assign(gate, ineligibleState(record, kind));
				const publisher = new Publications(root, gate);
				await expect(
					root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(inspection(record, false));
				expect(gate.consumed).toStrictEqual([]);
				Object.assign(gate, { active: true, anchor: record.origin.anchorEntryId, binding: record.binding });
				await expect(
					root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(inspection(record, true));
			});
		},
	);

	it.each(["anchor", "runtime", "generation", "routing"])(
		"freshly rejects %s changes at resumed synchronous commit",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const record = await stagePublication(root, gate, input);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const publisher = new Publications(root, gate, {
					manifestIo: stagedManifest(entered.resolve, release.promise),
				});
				const pending = root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
				void Promise.allSettled([pending]);
				try {
					await entered.promise;
					Object.assign(gate, ineligibleState(record, kind));
					release.resolve();
					await expect(pending).rejects.toBeInstanceOf(AtomicFileError);
					expect(gate.consumed).toStrictEqual([]);
					await expect(
						root.run((scope) => publisher.operation(originScope, input.operationId, scope)),
					).resolves.toStrictEqual(inspection(record, false));
				} finally {
					release.resolve();
				}
			});
		},
	);

	it.each(["completion", "operation-close", "rename-throw", "rename-abort"])(
		"recovers the actual resumed commit after %s interruption",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const record = await stagePublication(root, gate, input);
				const state = { committed: false };
				const abort = new AbortController();
				const admitted = await StoreRoot.open(root.path, {
					locks: resumedFaultLocks(root, root.operationPaths(record.operation).lock, state, kind),
				});
				try {
					const publisher = new Publications(
						admitted,
						gate,
						resumedFaultOptions(
							kind,
							() => {
								state.committed = true;
							},
							() => {
								abort.abort();
							},
						),
					);
					await expect(
						admitted.run((scope) => publisher.reconcile(originScope, input.operationId, scope), abort.signal),
					).resolves.toStrictEqual(inspection(record, true));
					await rm(root.operationPaths(record.operation).capture, { recursive: true });
					await expect(
						root.run((scope) => new Publications(root, gate).operation(originScope, input.operationId, scope)),
					).resolves.toStrictEqual(inspection(record, true));
					expect(gate.consumed).toStrictEqual([{ origin: record.origin, result: record.result }]);
				} finally {
					await admitted.close();
				}
			});
		},
	);

	it("attempts registry recording only after the resumed real commit and preserves checked pending/recorded outcomes", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const record = await stagePublication(root, gate, input);
			expect(gate.attempts).toStrictEqual([]);
			const publisher = new Publications(root, gate);
			const recordId = publicationRecordId(record.operation);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(inspection(record, true, { status: "pending", recordId, reason: "transition" }));
			await rm(root.operationPaths(record.operation).capture, { recursive: true });
			gate.transition = false;
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(
				inspection(record, true, { status: "recorded", recordId, persistence: "session-managed" }),
			);
			expect({ attempts: gate.attempts, entries: gate.entries }).toStrictEqual({
				attempts: [recordId, recordId],
				entries: [{ recordId, origin: record.origin, result: record.result }],
			});
		});
	});

	it.each(["io", "semantic"])(
		"classifies the primary %s capture failure independently of a secondary close error",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const record = await stagePublication(root, gate, input);
				const path = join(root.operationPaths(record.operation).capture, "sealed.json");
				const { primary, secondary } = captureCloseFaults(path, kind);
				const captureReadIo = failingHandleIo(primary, secondary);
				const checked = await root.run((scope) =>
					new SealedCaptures(root, root.fileLimits, undefined, captureReadIo).inspect(record.operation, scope),
				);
				const initial = inspectedError(checked);
				expect(primaryErrors(initial)).toStrictEqual({ cause: primary, errors: [primary, secondary] });
				const publisher = new Publications(root, gate, { captureReadIo });
				const attempted = await rejectedError(root.run((scope) => publisher.publish(input, scope)));
				expect(primaryErrors(attempted)).toStrictEqual({ cause: primary, errors: [primary, secondary] });
				expect(attempted.cause).toBe(primary);
				await expect(
					root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(captureFaultOutcome(record, kind));
			});
		},
	);

	it("keeps missing library payload pending without inventing assets, then resumes once it is available", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const record = await stagePublication(root, gate, input);
			const bundlePath = join(root.paths.libraries, record.result.version.libraryBundleId);
			await rm(bundlePath, { recursive: true });
			const publisher = new Publications(root, gate);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(inspection(record, false));
			expect(gate.consumed).toStrictEqual([]);
			await root.run((scope) => new LibraryBundles(root).ensure(input.bundle.files, scope));
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(inspection(record, true));
		});
	});

	it("preserves and rejects an unknown partial version envelope during resume", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const record = await stagePublication(root, gate, input);
			const versionPath = root.versionPath(record.result.version.ref);
			await rm(versionPath, { recursive: true });
			await mkdir(versionPath, { mode: 0o700 });
			const unknown = join(versionPath, "unknown");
			await writeFile(unknown, "preserve", { mode: 0o600 });
			const publisher = new Publications(root, gate);
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).rejects.toStrictEqual(new VersionEnvelopeError("ambiguous", versionPath));
			await expect(readFile(unknown, "utf8")).resolves.toBe("preserve");
			await expect(
				root.run((scope) => publisher.operation(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(inspection(record, false));
			expect(gate.consumed).toStrictEqual([]);
		});
	});

	it("keeps sealed work pending at configured capacity and resumes its original allocation when capacity allows", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const first = await root.run((scope) => new Publications(root, gate).publish(input, scope));
			const next = nextPublication(input, first);
			const record = await stagePublication(root, gate, next);
			const bounded = await StoreRoot.open(root.path, { modelLimits: { ...root.modelLimits, versions: 1 } });
			try {
				await expect(
					bounded.run((scope) => new Publications(bounded, gate).reconcile(originScope, next.operationId, scope)),
				).resolves.toStrictEqual(inspection(record, false));
				await expect(
					root.run((scope) => new Publications(root, gate).reconcile(originScope, next.operationId, scope)),
				).resolves.toStrictEqual(inspection(record, true));
			} finally {
				await bounded.close();
			}
		});
	});

	it("resumes installed sealed work after restart using the stored base rather than selected history", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			const first = await root.run((scope) => publisher.publish(input, scope));
			const secondInput = nextPublication(input, first);
			const second = await root.run((scope) => publisher.publish(secondInput, scope));
			gate.binding = { ...second.successorBinding, selectedVersion: first.version.ref };
			const third = nextPublication(secondInput, second);
			const record = await stagePublication(root, gate, third);
			expect({ base: record.base_version, selected: record.binding.selectedVersion }).toStrictEqual({
				base: 2,
				selected: first.version.ref,
			});
			const restarted = await StoreRoot.open(root.path);
			try {
				const recoveredGate = new PublicationProtocol();
				recoveredGate.binding = record.binding;
				const recovered = new Publications(restarted, recoveredGate);
				await expect(
					restarted.run((scope) => recovered.reconcile(originScope, third.operationId, scope)),
				).resolves.toStrictEqual(inspection(record, true));
				expect(recoveredGate.consumed).toStrictEqual([{ origin: record.origin, result: record.result }]);
				await expect(
					restarted.run((scope) => recovered.operation(originScope, third.operationId, scope)),
				).resolves.toStrictEqual(inspection(record, true));
			} finally {
				await restarted.close();
			}
		});
	});

	it("does not record changed successor feedback with the same ID, session and generation", async () => {
		await withReferenceStore(async (root) => {
			const input = publicationInput();
			const gate = new RecordingPublicationProtocol();
			const publisher = new Publications(root, gate);
			const result = await root.run((scope) => publisher.publish(input, scope));
			gate.transition = false;
			gate.binding = {
				...gate.binding,
				feedback: { ...gate.binding.feedback, kind: "consumer", consumerId: "changed-route" },
			};
			const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
			const expected = {
				kind: "publish",
				operationId: input.operationId,
				origin: input.origin,
				requestDigest: owned.requestDigest,
				recordId: publicationRecordId(owned.operation),
				status: "committed",
				result,
				receipt: {
					operationId: input.operationId,
					binding: result.successorBinding,
					version: result.version,
					registry: { status: "pending", recordId: publicationRecordId(owned.operation), reason: "stale-branch" },
				},
			};
			await expect(
				root.run((scope) => publisher.reconcile(originScope, input.operationId, scope)),
			).resolves.toStrictEqual(expected);
			expect(gate.entries).toStrictEqual([]);
		});
	});

	it.each(["direct", "wrapped", "wrapped-cancel"])(
		"keeps %s typed capture I/O pending and preserves its actual error",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const gate = new PublicationProtocol();
				const record = await stagePublication(root, gate, input);
				const path = join(root.operationPaths(record.operation).capture, "sealed.json");
				const error = captureFailure(path, kind);
				const captureReadIo = captureReadFailure(error);
				const checked = await root.run((scope) =>
					new SealedCaptures(root, root.fileLimits, undefined, captureReadIo).inspect(record.operation, scope),
				);
				expect(checked).toStrictEqual({ ok: false, error });
				expect(inspectedError(checked)).toBe(error);
				const recovered = new Publications(root, gate, { captureReadIo });
				await expect(
					root.run((scope) => recovered.reconcile(originScope, input.operationId, scope)),
				).resolves.toStrictEqual(inspection(record, false));
				await expect(root.run((scope) => recovered.publish(input, scope))).rejects.toBe(error);
				await expect(
					root.run((scope) => recovered.operations(originScope, { status: "failed" }, scope)),
				).resolves.toStrictEqual({ items: [] });
			});
		},
	);
});
