import { open, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { readAtomicText } from "../../src/storage/atomic-file.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

vi.mock(import("node:fs/promises"), { spy: true });
vi.mock(import("../../src/storage/atomic-file.ts"), { spy: true });

async function rejected(pending: Promise<unknown>): Promise<{ readonly error: Error }> {
	const [outcome] = await Promise.allSettled([pending]);
	if (outcome.status !== "rejected") {
		throw new Error("Expected publication failure, but it succeeded");
	}
	if (!Error.isError(outcome.reason)) {
		throw new TypeError("Expected native publication failure", { cause: outcome.reason });
	}
	return { error: outcome.reason };
}

function inspectionTrap(): never {
	throw new Error("Failure inspection must not replace the original attempt");
}

function opaqueAttemptFailure(kind: string, capturePath: string): Error {
	if (kind === "throwing prototype" || kind === "revoked prototype") {
		const failure = new Error("Opaque native attempt");
		const { proxy, revoke } = Proxy.revocable(Error.prototype, { getPrototypeOf: inspectionTrap });
		Object.setPrototypeOf(failure, proxy);
		if (kind === "revoked prototype") {
			revoke();
		}
		return failure;
	}
	if (kind.startsWith("throwing aggregate") || kind === "revoked aggregate errors") {
		const failure = new AggregateError([new PublicationConflictError("head")], "Opaque aggregate members");
		if (kind === "revoked aggregate errors") {
			const { proxy, revoke } = Proxy.revocable([], {});
			revoke();
			Object.defineProperty(failure, "errors", { value: proxy });
		} else {
			Object.defineProperty(failure, kind === "throwing aggregate cause" ? "cause" : "errors", { get: inspectionTrap });
		}
		return failure;
	}
	if (kind === "throwing head kind") {
		const failure = new PublicationConflictError("head");
		Object.defineProperty(failure, "kind", { get: inspectionTrap });
		return failure;
	}
	if (kind === "throwing storage cause") {
		const failure = new StorageIoError(capturePath, new Error("Original storage failure"));
		Object.defineProperty(failure, "cause", { get: inspectionTrap });
		return failure;
	}
	if (kind === "throwing structural cause") {
		const wrapper = new StorageRecordError("capture", new Error("Original structural failure"));
		Object.defineProperty(wrapper, "cause", { get: inspectionTrap });
		return new CaptureEvidenceError("mismatch", capturePath, wrapper);
	}
	const failure = new CaptureEvidenceError("mismatch", capturePath);
	const fields: Readonly<Record<string, string>> = { "throwing capture kind": "kind", "throwing capture path": "path" };
	Object.defineProperty(failure, fields[kind] ?? "cause", { get: inspectionTrap });
	return failure;
}

function acquisitionCause(kind: string): Error {
	if (kind === "foreign") {
		const failure: unknown = runInNewContext('new Error("Foreign acquisition failed")');
		if (!Error.isError(failure)) {
			throw new TypeError("Expected genuine foreign native error");
		}
		return failure;
	}
	if (kind === "poisoned") {
		return opaqueAttemptFailure("revoked prototype", "unused");
	}
	return kind === "older conflict" ? new PublicationConflictError("head") : new Error("Acquisition failed");
}

async function conflictEvidence(
	root: StoreRoot,
	kind: string,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const protocol = new PublicationProtocol();
	await root.run((scope) => new Publications(root, protocol).publish(input, scope));
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	await rm(paths.capture, { recursive: true });
	const record = await readFile(paths.record, "utf8");
	const primary = acquisitionCause(kind);
	const older = new PublicationConflictError("head");
	let armed = false;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => {
			if (armed) {
				armed = false;
				if (kind === "unavailable older conflict") {
					vi.mocked(readAtomicText).mockRejectedValueOnce(older);
				}
				return Promise.reject(primary);
			}
			return root.locks.acquire(path, options);
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const replay: { pending?: Promise<CommittedPublication> } = {};
	try {
		const { error: drained } = await rejected(
			admitted.run<CommittedPublication | void>((scope) => {
				armed = true;
				const retry = { ...input, request: { ...input.request, versionDescription: "Independent conflicting reuse" } };
				replay.pending = new Publications(admitted, protocol).publish(retry, scope);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected publication admission");
		}
		const { error: failure } = await rejected(replay.pending);
		const unavailable = kind === "unavailable older conflict";
		return {
			actual: {
				nativePrimary: Error.isError(primary),
				sameDrainedFailure: drained === failure,
				localConflict: failure instanceof PublicationConflictError,
				kind: failure instanceof PublicationConflictError ? failure.kind : undefined,
				causeIsAcquisition: failure.cause === primary,
				distinctFromOlder: failure !== older && failure !== primary,
				members: failure instanceof AggregateError ? failure.errors : [],
				record: await readFile(paths.record, "utf8"),
			},
			expected: {
				nativePrimary: true,
				sameDrainedFailure: true,
				localConflict: !unavailable,
				kind: unavailable ? undefined : "operation",
				causeIsAcquisition: true,
				distinctFromOlder: true,
				members: unavailable ? [primary, older] : [],
				record,
			},
		};
	} finally {
		vi.mocked(readAtomicText).mockReset();
		await admitted.close();
	}
}

async function opaqueSettlementEvidence(
	root: StoreRoot,
	kind: string,
	detached: boolean,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const protocol = new PublicationProtocol();
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	const primary = opaqueAttemptFailure(kind, paths.capture);
	const target = join(root.paths.locks, `binding-${protocol.binding.id}.lock`);
	let before = "";
	let faults = 0;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			if (path === target) {
				before = await readFile(paths.record, "utf8");
				faults += 1;
				throw primary;
			}
			return root.locks.acquire(path, options);
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const replay: { pending?: Promise<CommittedPublication> } = {};
	try {
		const { error: drained } = await rejected(
			admitted.run<CommittedPublication | void>((scope) => {
				replay.pending = new Publications(admitted, protocol).publish(input, scope);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected publication admission");
		}
		const { error: publication } = await rejected(replay.pending);
		const names = await readdir(root.artefactPaths(protocol.binding.artefactId).directory);
		return {
			actual: {
				native: Error.isError(primary),
				publicationIsPrimary: publication === primary,
				drainedIsPrimary: drained === primary,
				faults,
				record: await readFile(paths.record, "utf8"),
				consumed: protocol.consumed,
				manifestPresent: names.includes("manifest.json"),
			},
			expected: {
				native: true,
				publicationIsPrimary: true,
				drainedIsPrimary: true,
				faults: 1,
				record: before,
				consumed: [],
				manifestPresent: false,
			},
		};
	} finally {
		await admitted.close();
	}
}

async function cleanupFailureEvidence(
	root: StoreRoot,
	kind: string,
	detached: boolean,
	mode: string,
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const input = publicationInput();
	const protocol = new PublicationProtocol();
	const previous =
		kind === "persistence"
			? await root.run((scope) => new Publications(root, protocol).publish(input, scope))
			: undefined;
	let retry = input;
	if (previous) {
		const next = nextPublication(input, previous);
		const { base_version: _base, ...request } = next.request;
		retry = { ...next, request };
	}
	const owned = ownPublication(retry, root.identity.storageId, root.modelLimits);
	const manifestPath = root.artefactPaths(protocol.binding.artefactId).manifest;
	const recordPath = root.operationPaths(owned.operation).record;
	const target =
		kind === "persistence"
			? root.operationPaths(owned.operation).lock
			: root.artefactPaths(protocol.binding.artefactId).lock;
	const primary = new Error("Original manifest attempt failed");
	const proof = new Error("Commit proof unavailable");
	const write = new Error("Terminal write failed");
	const cleanup = new Error("Independent descriptor close failed");
	const acquired: string[] = [];
	const closed: string[] = [];
	let armed = false;
	let failed = false;
	let closes = 0;
	let opensAtClose = 0;
	let writes = 0;
	let retained: unknown = undefined;
	let closedBeforeReport = false;
	const manifestOpens = () => vi.mocked(open).mock.calls.filter(([path]) => path === manifestPath).length;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const observed = armed;
			if (observed) {
				acquired.push(path);
			}
			const lock = await root.locks.acquire(path, options);
			let preclosed = false;
			return {
				...lock,
				run: async (use, signal) => {
					try {
						return await lock.run(use, signal);
					} catch (error) {
						if (path === target && failed) {
							retained = error;
						}
						throw error;
					} finally {
						if (mode === "sync" && path === target && failed && closes === 0) {
							await lock.close();
							preclosed = true;
							if (observed) {
								closed.push(path);
							}
						}
					}
				},
				close: () => {
					if (preclosed && closes === 0) {
						closes += 1;
						opensAtClose = manifestOpens();
						closedBeforeReport = preclosed;
						throw cleanup;
					}
					return Promise.try(async () => {
						await lock.close();
						if (observed && !preclosed) {
							closed.push(path);
						}
						if (path === target && failed && closes === 0) {
							closes += 1;
							opensAtClose = manifestOpens();
							closedBeforeReport = true;
							throw cleanup;
						}
					});
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const publisher = new Publications(admitted, protocol, {
		recordIo: {
			...nodeAtomicFileIo,
			rename: async (source, destination) => {
				writes += 1;
				if (kind === "persistence" && writes === 2) {
					failed = true;
					throw write;
				}
				await nodeAtomicFileIo.rename(source, destination);
			},
		},
		rename: (source, destination) => {
			nodeAtomicMetadataIo.rename(source, destination);
			failed = true;
			vi.mocked(open).mockRejectedValueOnce(proof);
			throw primary;
		},
	});
	const replay: { pending?: Promise<CommittedPublication> } = {};
	vi.mocked(open).mockClear();
	try {
		const { error: drained } = await rejected(
			admitted.run<CommittedPublication | void>((scope) => {
				armed = true;
				replay.pending = publisher.publish(retry, scope);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected publication admission");
		}
		const { error: failure } = await rejected(replay.pending);
		const outer: readonly unknown[] = failure instanceof AggregateError ? failure.errors : [];
		const first: unknown = outer[0];
		const attempt =
			kind === "persistence"
				? new PublicationConflictError("head")
				: new AtomicFileError("io", manifestPath, { cause: primary });
		const secondary = kind === "persistence" ? new AtomicFileError("io", recordPath, { cause: write }) : proof;
		return {
			actual: {
				sameDrained: drained === failure,
				outerCauseIsRetained: failure.cause === retained,
				outer: outer.map((member) => (member === retained ? "retained recovery" : member)),
				kind: first instanceof Error ? first.name : undefined,
				cause: first instanceof AggregateError ? first.cause : undefined,
				members: first instanceof AggregateError ? first.errors : [],
				closes,
				closedBeforeReport,
				laterOpens: manifestOpens() - opensAtClose,
				closed: closed.toSorted(),
			},
			expected: {
				sameDrained: true,
				outerCauseIsRetained: true,
				outer: ["retained recovery", cleanup],
				kind: kind === "persistence" ? "PublicationFailurePersistenceError" : "PublicationRecoveryError",
				cause: attempt,
				members: [attempt, secondary],
				closes: 1,
				closedBeforeReport: true,
				laterOpens: 0,
				closed: acquired.toSorted(),
			},
		};
	} finally {
		armed = false;
		vi.mocked(open).mockReset();
		await admitted.close();
	}
}

describe("publication failure context", () => {
	it.each(
		["native", "foreign", "poisoned", "older conflict", "unavailable older conflict"].flatMap((kind) => [
			{ kind, detached: false },
			{ kind, detached: true },
		]),
	)("preserves acquisition provenance for $kind conflict (detached: $detached)", async ({ kind, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await conflictEvidence(root, kind, detached);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(
		[
			"throwing prototype",
			"revoked prototype",
			"throwing aggregate cause",
			"throwing aggregate errors",
			"revoked aggregate errors",
			"throwing head kind",
			"throwing capture cause",
			"throwing capture kind",
			"throwing capture path",
			"throwing structural cause",
			"throwing storage cause",
		].flatMap((kind) => [
			{ kind, detached: false },
			{ kind, detached: true },
		]),
	)("retains opaque normal-attempt $kind (detached: $detached)", async ({ kind, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await opaqueSettlementEvidence(root, kind, detached);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each([
		{ kind: "recovery", detached: false, mode: "async" },
		{ kind: "recovery", detached: true, mode: "async" },
		{ kind: "persistence", detached: false, mode: "async" },
		{ kind: "persistence", detached: true, mode: "async" },
		{ kind: "recovery", detached: false, mode: "sync" },
		{ kind: "recovery", detached: true, mode: "sync" },
		{ kind: "persistence", detached: false, mode: "sync" },
		{ kind: "persistence", detached: true, mode: "sync" },
	])("retains $mode close causes after $kind failure (detached: $detached)", async ({ kind, detached, mode }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await cleanupFailureEvidence(root, kind, detached, mode);
			expect(actual).toStrictEqual(expected);
		});
	});
});
