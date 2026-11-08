import { chmod, lstat, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { CommittedPublication } from "../../src/domain/publication.ts";
import { ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { nodeAtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { readAtomicText } from "../../src/storage/atomic-file.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { PublicationGate } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

vi.mock(import("node:fs/promises"), { spy: true });
vi.mock(import("../../src/storage/atomic-file.ts"), { spy: true });

function poisonedNativeFailure(kind: string): Error {
	const failure = new Error("Native failure with a poisoned prototype");
	const { proxy, revoke } = Proxy.revocable(Error.prototype, {
		getPrototypeOf: () => {
			throw new Error("Native failure classification must not escape through this trap");
		},
	});
	Object.setPrototypeOf(failure, proxy);
	if (kind === "revoked prototype") {
		revoke();
	}
	return failure;
}

function acquisitionFailure(phase: string): unknown {
	if (phase === "typed conflict acquisition") {
		return new PublicationConflictError("operation");
	}
	if (phase === "poisoned native acquisition") {
		return poisonedNativeFailure("throwing prototype");
	}
	if (phase === "revoked prototype acquisition") {
		return poisonedNativeFailure("revoked prototype");
	}
	if (phase === "revoked acquisition") {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		return proxy;
	}
	return new Error("First operation acquisition failed");
}

function firstOperationFault(root: StoreRoot, failure: unknown, beforeFailure: () => void = () => {}) {
	let remaining = 0;
	let faults = 0;
	const acquiredPaths: string[] = [];
	const faultedPaths: string[] = [];
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => {
			acquiredPaths.push(path);
			if (remaining > 0) {
				remaining -= 1;
				if (remaining > 0) {
					return root.locks.acquire(path, options);
				}
				faults += 1;
				faultedPaths.push(path);
				beforeFailure();
				return Promise.try(() => {
					throw failure;
				});
			}
			return root.locks.acquire(path, options);
		},
	};
	return {
		locks,
		observe: () => {
			acquiredPaths.length = 0;
		},
		firstPath: () => {
			const [path] = acquiredPaths;
			if (path === undefined) {
				throw new Error("Expected a publication lock acquisition");
			}
			return path;
		},
		arm: (ordinal = 1) => {
			remaining = ordinal;
		},
		faults: () => faults,
		faultedPaths: () => [...faultedPaths],
	};
}

async function rejected(pending: Promise<unknown>): Promise<Error> {
	const [result] = await Promise.allSettled([pending]);
	if (result.status !== "rejected" || !Error.isError(result.reason)) {
		throw new Error("Expected an error rejection");
	}
	return result.reason;
}

async function earlyReplayEvidence(
	root: StoreRoot,
	phase: string,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const abort = new AbortController();
	const primary = acquisitionFailure(phase);
	const fault = firstOperationFault(root, primary, () => {
		if (phase === "cancelled acquisition") {
			abort.abort();
		}
	});
	const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const publisher = new Publications(admitted, gate, {
		now: () => {
			throw new Error("Replay must not allocate or regenerate metadata");
		},
	});
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	let firstLock: string | undefined = undefined;
	try {
		fault.observe();
		const result = await admitted.run((scope) => new Publications(admitted, gate).publish(input, scope));
		firstLock = fault.firstPath();
		if (phase === "incomplete journal acquisition") {
			const completed = await readFile(paths.record, "utf8");
			await writeFile(paths.record, completed.replace('"state":"committed"', '"state":"capturing"'));
		}
		const record = await readFile(paths.record, "utf8");
		const allocations = await readdir(root.artefactPaths(result.version.ref.artefactId).allocations);
		await rm(paths.capture, { recursive: true });
		gate.anchor = "later-leaf";
		const retry = {
			...input,
			origin: { ...input.origin, anchorEntryId: gate.anchor, bindingGeneration: gate.binding.generation },
		};
		if (phase === "preflight") {
			await chmod(firstLock, 0o644);
		} else {
			fault.arm();
		}
		const replay: { pending?: Promise<CommittedPublication> } = {};
		const drained = await admitted.run<CommittedPublication | void>((scope) => {
			if (phase === "admission") {
				vi.mocked(lstat).mockRejectedValueOnce(primary);
			}
			replay.pending = publisher.publish(retry, scope);
			return detached ? Promise.resolve() : replay.pending;
		}, abort.signal);
		if (!replay.pending) {
			throw new Error("Expected admitted publication");
		}
		return {
			actual: {
				drained,
				result: await replay.pending,
				faults: fault.faults(),
				faultedPaths: fault.faultedPaths(),
				nativePrimary: Error.isError(primary),
				record: await readFile(paths.record, "utf8"),
				allocations: await readdir(root.artefactPaths(result.version.ref.artefactId).allocations),
				consumed: gate.consumed,
				operations: await readdir(root.paths.operations),
			},
			expected: {
				drained: detached ? undefined : result,
				result,
				faults: phase === "preflight" || phase === "admission" ? 0 : 1,
				faultedPaths: phase === "preflight" || phase === "admission" ? [] : [firstLock],
				nativePrimary: phase !== "revoked acquisition",
				record,
				allocations,
				consumed: [{ origin: input.origin, result }],
				operations: [paths.record.slice(paths.record.lastIndexOf("/") + 1)],
			},
		};
	} finally {
		if (firstLock !== undefined) {
			await chmod(firstLock, 0o600);
		}
		await admitted.close();
	}
}

async function rejectedEvidence(
	root: StoreRoot,
	evidence: string,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const primary = new Error("First operation acquisition failed");
	const fault = firstOperationFault(root, primary);
	const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const path = root.operationPaths(owned.operation).record;
	try {
		const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
		const text = await readFile(path, "utf8");
		if (evidence === "absent") {
			await rm(path);
		} else if (evidence === "corrupt") {
			await writeFile(path, "{}");
		} else if (evidence === "wrong scope") {
			await writeFile(path, text.replace('"consumerId":"consumer"', '"consumerId":"other"'));
		} else if (evidence === "unreadable") {
			await chmod(path, 0o644);
		} else if (evidence === "reserved" || evidence === "unproven") {
			if (evidence === "reserved") {
				await writeFile(path, text.replace('"state":"committed"', '"state":"reserved"'));
			}
			await rm(root.artefactPaths(result.version.ref.artefactId).manifest);
		}
		const before = evidence === "absent" ? undefined : await readFile(path, "utf8");
		const retry =
			evidence === "conflict"
				? { ...input, request: { ...input.request, versionDescription: "Conflicting reuse" } }
				: input;
		fault.arm();
		const error = await rejected(admitted.run((scope) => new Publications(admitted, gate).publish(retry, scope)));
		const actual = error instanceof AggregateError ? { cause: error.cause, errors: error.errors } : error;
		const expected: Readonly<Record<string, unknown>> = {
			conflict: new PublicationConflictError("operation", { cause: primary }),
			absent: primary,
			reserved: primary,
			unproven: { cause: primary, errors: [primary, expect.any(StorageRecordError)] },
			corrupt: { cause: primary, errors: [primary, expect.any(StorageRecordError)] },
			"wrong scope": { cause: primary, errors: [primary, expect.any(StorageRecordError)] },
			unreadable: { cause: primary, errors: [primary, expect.any(UnsafeStoreEntryError)] },
		};
		return {
			actual: {
				error: actual,
				preserved: evidence === "absent" ? await readdir(root.paths.operations) : await readFile(path, "utf8"),
			},
			expected: {
				error: expected[evidence],
				preserved: evidence === "absent" ? [root.operationPaths(owned.operation).capture.split("/").at(-1)] : before,
			},
		};
	} finally {
		if (evidence !== "absent") {
			await chmod(path, 0o600);
		}
		await admitted.close();
	}
}

async function poisonedRecordReadEvidence(
	root: StoreRoot,
	kind: string,
	early: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const original = poisonedNativeFailure(kind);
	const primary = new Error("First operation acquisition failed");
	const fault = firstOperationFault(root, primary, () => {
		vi.mocked(readAtomicText).mockRejectedValueOnce(original);
	});
	const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const path = root.operationPaths(owned.operation).record;
	try {
		await root.run((scope) => new Publications(root, gate).publish(input, scope));
		const before = await readFile(path, "utf8");
		const stored = await readAtomicText(root.paths.operations, basename(path), 1_048_576);
		if (stored.status !== "found") {
			throw new Error("Expected existing publication record");
		}
		const poisonedRead = {
			...stored,
			get text(): string {
				throw original;
			},
		};
		try {
			const error = await rejected(
				admitted.run((scope) => {
					if (early) {
						fault.arm();
					} else {
						vi.mocked(readAtomicText).mockResolvedValueOnce(poisonedRead);
					}
					return new Publications(admitted, gate).publish(input, scope);
				}),
			);
			const members: readonly unknown[] = error instanceof AggregateError ? error.errors : [];
			return {
				actual: {
					nativeOriginal: Error.isError(original),
					aggregate: error instanceof AggregateError,
					recordError: error instanceof StorageRecordError,
					causeIsOriginal: error.cause === original,
					causeIsPrimary: error.cause === primary,
					members: members.length,
					firstIsPrimary: members[0] === primary,
					secondIsOriginal: members[1] === original,
					record: await readFile(path, "utf8"),
				},
				expected: {
					nativeOriginal: true,
					aggregate: early,
					recordError: !early,
					causeIsOriginal: !early,
					causeIsPrimary: early,
					members: early ? 2 : 0,
					firstIsPrimary: early,
					secondIsOriginal: early,
					record: before,
				},
			};
		} finally {
			vi.mocked(readAtomicText).mockReset();
		}
	} finally {
		await admitted.close();
	}
}

async function firstReadEvidence(
	root: StoreRoot,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const path = root.operationPaths(owned.operation).record;
	await root.run((scope) => new Publications(root, gate).publish(input, scope));
	const before = await readFile(path, "utf8");
	const primary = new StorageRecordError("publication operation", new Error("First record read failed"));
	const replay: { pending?: Promise<CommittedPublication> } = {};
	vi.mocked(readAtomicText).mockClear();
	try {
		const drained = await rejected(
			root.run<CommittedPublication | void>((scope) => {
				vi.mocked(readAtomicText).mockRejectedValueOnce(primary);
				replay.pending = new Publications(root, gate).publish(input, scope);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected admitted publication");
		}
		return {
			actual: {
				drainedIsPrimary: drained === primary,
				rejectedIsPrimary: (await rejected(replay.pending)) === primary,
				reads: vi.mocked(readAtomicText).mock.calls.length,
				record: await readFile(path, "utf8"),
			},
			expected: { drainedIsPrimary: true, rejectedIsPrimary: true, reads: 1, record: before },
		};
	} finally {
		vi.mocked(readAtomicText).mockReset();
	}
}

async function retainedRecoveryError(
	root: StoreRoot,
	input: ReturnType<typeof publicationInput>,
	result: CommittedPublication,
	gate: PublicationGate,
	kind: string,
): Promise<Error> {
	if (kind === "PublicationRecoveryError") {
		const fault = firstOperationFault(root, new Error("Earlier acquisition failed"), () => {
			vi.mocked(readAtomicText).mockRejectedValueOnce(new Error("Earlier recovery read failed"));
		});
		const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
		try {
			return await rejected(
				admitted.run((scope) => {
					fault.arm();
					return new Publications(admitted, gate).publish(input, scope);
				}),
			);
		} finally {
			vi.mocked(readAtomicText).mockReset();
			await admitted.close();
		}
	}
	const next = nextPublication(input, result);
	const { base_version: _base, ...request } = next.request;
	let writes = 0;
	const publisher = new Publications(root, gate, {
		recordIo: {
			...nodeAtomicFileIo,
			rename: async (source, destination) => {
				writes += 1;
				if (writes === 2) {
					throw new Error("Earlier terminal outcome write failed");
				}
				await nodeAtomicFileIo.rename(source, destination);
			},
		},
	});
	return rejected(root.run((scope) => publisher.publish({ ...next, request }, scope)));
}

async function retainedErrorReplayEvidence(
	root: StoreRoot,
	kind: string,
	ordinal: number,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
	const original = await retainedRecoveryError(root, input, result, gate, kind);
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	await rm(paths.capture, { recursive: true });
	const record = await readFile(paths.record, "utf8");
	const manifest = await readFile(root.artefactPaths(result.version.ref.artefactId).manifest, "utf8");
	const operations = await readdir(root.paths.operations);
	const allocations = await readdir(root.artefactPaths(result.version.ref.artefactId).allocations);
	const fault = firstOperationFault(root, original);
	const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
	const replay: { pending?: Promise<CommittedPublication> } = {};
	try {
		const drained = await admitted.run<CommittedPublication | void>((scope) => {
			fault.observe();
			fault.arm(ordinal);
			replay.pending = new Publications(admitted, gate, {
				now: () => {
					throw new Error("Replay must not allocate metadata");
				},
			}).publish(input, scope);
			return detached ? Promise.resolve() : replay.pending;
		});
		if (!replay.pending) {
			throw new Error("Expected admitted publication");
		}
		return {
			actual: {
				native: Error.isError(original),
				kind: original.name,
				drained,
				result: await replay.pending,
				faults: fault.faults(),
				faultedPaths: fault.faultedPaths(),
				record: await readFile(paths.record, "utf8"),
				manifest: await readFile(root.artefactPaths(result.version.ref.artefactId).manifest, "utf8"),
				operations: await readdir(root.paths.operations),
				allocations: await readdir(root.artefactPaths(result.version.ref.artefactId).allocations),
				consumed: gate.consumed,
			},
			expected: {
				native: true,
				kind,
				drained: detached ? undefined : result,
				result,
				faults: 1,
				faultedPaths: [ordinal === 1 ? fault.firstPath() : paths.lock],
				record,
				manifest,
				operations,
				allocations,
				consumed: [{ origin: input.origin, result }],
			},
		};
	} finally {
		await admitted.close();
	}
}

async function failedAttemptEvidence(
	root: StoreRoot,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
	const manifestPath = root.artefactPaths(result.version.ref.artefactId).manifest;
	const primary = new Error("Current acquisition failed");
	const secondary = new Error("Current manifest proof failed");
	const fault = firstOperationFault(root, primary, () => {
		vi.mocked(open).mockRejectedValueOnce(secondary);
	});
	const admitted = await StoreRoot.open(root.path, { locks: fault.locks });
	const replay: { pending?: Promise<CommittedPublication> } = {};
	vi.mocked(readAtomicText).mockClear();
	vi.mocked(open).mockClear();
	try {
		const drained = await rejected(
			admitted.run<CommittedPublication | void>((scope) => {
				fault.arm(2);
				replay.pending = new Publications(admitted, gate).publish(input, scope);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending || !(drained instanceof AggregateError)) {
			throw new Error("Expected current recovery failure");
		}
		return {
			actual: {
				sameFailure: (await rejected(replay.pending)) === drained,
				cause: drained.cause,
				errors: drained.errors,
				recordReads: vi.mocked(readAtomicText).mock.calls.length,
				manifestOpens: vi.mocked(open).mock.calls.filter(([path]) => path === manifestPath).length,
			},
			expected: { sameFailure: true, cause: primary, errors: [primary, secondary], recordReads: 1, manifestOpens: 1 },
		};
	} finally {
		vi.mocked(readAtomicText).mockReset();
		vi.mocked(open).mockReset();
		await admitted.close();
	}
}

async function committedCleanupEvidence(
	root: StoreRoot,
	phase: string,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const result = await root.run((scope) => new Publications(root, gate).publish(input, scope));
	let observed = false;
	let readsAtFailure = 0;
	let faults = 0;
	const acquired: string[] = [];
	const closed: string[] = [];
	const fault = () => {
		faults += 1;
		readsAtFailure = vi.mocked(open).mock.calls.length;
		vi.mocked(open).mockRejectedValueOnce(new Error("Later lookup must not replace a known commit"));
		throw new Error("Cleanup failed after actual commit proof");
	};
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const target = observed && acquired.push(path) === 2;
			const lock = await root.locks.acquire(path, options);
			return {
				...lock,
				run: async (use, signal) => {
					const output = await lock.run(use, signal);
					if (target && phase === "post-check") {
						fault();
					}
					return output;
				},
				close: async () => {
					await lock.close();
					if (observed) {
						closed.push(path);
					}
					if (target && phase === "close") {
						fault();
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const replay: { pending?: Promise<CommittedPublication> } = {};
	vi.mocked(open).mockClear();
	try {
		const drained = await admitted.run<CommittedPublication | void>((scope) => {
			observed = true;
			replay.pending = new Publications(admitted, gate).publish(input, scope);
			return detached ? Promise.resolve() : replay.pending;
		});
		if (!replay.pending) {
			throw new Error("Expected admitted publication");
		}
		return {
			actual: {
				drained,
				result: await replay.pending,
				faults,
				laterReads: vi.mocked(open).mock.calls.length - readsAtFailure,
				closed: closed.toSorted(),
			},
			expected: {
				drained: detached ? undefined : result,
				result,
				faults: 1,
				laterReads: 0,
				closed: acquired.toSorted(),
			},
		};
	} finally {
		observed = false;
		vi.mocked(open).mockReset();
		await admitted.close();
	}
}

describe("publication early replay recovery", () => {
	it.each([
		{ kind: "PublicationRecoveryError", ordinal: 1, detached: false },
		{ kind: "PublicationRecoveryError", ordinal: 1, detached: true },
		{ kind: "PublicationRecoveryError", ordinal: 2, detached: false },
		{ kind: "PublicationRecoveryError", ordinal: 2, detached: true },
		{ kind: "PublicationFailurePersistenceError", ordinal: 1, detached: false },
		{ kind: "PublicationFailurePersistenceError", ordinal: 1, detached: true },
		{ kind: "PublicationFailurePersistenceError", ordinal: 2, detached: false },
		{ kind: "PublicationFailurePersistenceError", ordinal: 2, detached: true },
	])(
		"inspects a commit after retained $kind at acquisition $ordinal (detached: $detached)",
		async ({ kind, ordinal, detached }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await retainedErrorReplayEvidence(root, kind, ordinal, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each([false, true])("retains this invocation's one failed recovery (detached: %s)", async (detached) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await failedAttemptEvidence(root, detached);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each([
		{ phase: "post-check", detached: false },
		{ phase: "post-check", detached: true },
		{ phase: "close", detached: false },
		{ phase: "close", detached: true },
	])(
		"retains a known commit through $phase failure and drainage (detached: $detached)",
		async ({ phase, detached }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await committedCleanupEvidence(root, phase, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each([false, true])("retains the first authoritative record read failure (detached: %s)", async (detached) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await firstReadEvidence(root, detached);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(["throwing prototype", "revoked prototype"])(
		"retains the native %s original alongside an early recovery read failure",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await poisonedRecordReadEvidence(root, kind, true);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(["throwing prototype", "revoked prototype"])(
		"retains publication record context for a native %s text inspection failure",
		async (kind) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await poisonedRecordReadEvidence(root, kind, false);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each([
		{ phase: "acquisition", detached: false },
		{ phase: "acquisition", detached: true },
		{ phase: "typed conflict acquisition", detached: false },
		{ phase: "typed conflict acquisition", detached: true },
		{ phase: "admission", detached: false },
		{ phase: "admission", detached: true },
		{ phase: "revoked acquisition", detached: false },
		{ phase: "revoked acquisition", detached: true },
		{ phase: "poisoned native acquisition", detached: false },
		{ phase: "poisoned native acquisition", detached: true },
		{ phase: "revoked prototype acquisition", detached: false },
		{ phase: "revoked prototype acquisition", detached: true },
		{ phase: "incomplete journal acquisition", detached: false },
		{ phase: "incomplete journal acquisition", detached: true },
		{ phase: "cancelled acquisition", detached: false },
		{ phase: "cancelled acquisition", detached: true },
		{ phase: "preflight", detached: false },
		{ phase: "preflight", detached: true },
	])(
		"recovers actual committed bytes after the earliest publication $phase (detached: $detached)",
		async ({ phase, detached }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await earlyReplayEvidence(root, phase, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each(["absent", "reserved", "unproven", "corrupt", "unreadable", "conflict", "wrong scope"])(
		"does not adopt or repair %s operation evidence after early acquisition failure",
		async (evidence) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await rejectedEvidence(root, evidence);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});
