import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { CaptureEvidenceError } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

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

function attemptCause(kind: string): Error {
	if (kind === "foreign") {
		const failure: unknown = runInNewContext('new Error("Foreign attempt failed")');
		if (!Error.isError(failure)) {
			throw new TypeError("Expected genuine foreign native error");
		}
		return failure;
	}
	if (kind === "poisoned") {
		return opaqueAttemptFailure("revoked prototype", "unused");
	}
	return kind === "older conflict" ? new PublicationConflictError("head") : new Error("Attempt failed");
}

async function recoveryEvidence(root: StoreRoot, kind: string, detached: boolean) {
	const input = publicationInput();
	const gate = new PublicationProtocol();
	const primary = attemptCause(kind);
	const proof = new PublicationConflictError("operation");
	const replay: { pending?: Promise<CommittedPublication> } = {};
	let attempted = false;
	observePublications(root, {
		beforeRead: () => {
			if (attempted) {
				throw proof;
			}
		},
		beforeCommit: () => {
			attempted = true;
			throw primary;
		},
	});
	const { error: drained } = await rejected(
		root.run<CommittedPublication | void>((scope) => {
			replay.pending = new Publications(root, gate).publish(input, scope);
			void Promise.allSettled([replay.pending]);
			return detached ? Promise.resolve() : replay.pending;
		}),
	);
	if (!replay.pending) {
		throw new Error("Expected publication admission");
	}
	const { error } = await rejected(replay.pending);
	const members: readonly unknown[] = error instanceof AggregateError ? error.errors : [];
	return {
		actual: {
			sameFailure: drained === error,
			kind: error.name,
			causeIsAttempt: error.cause === primary,
			members: members.map((item) => (item === primary ? "attempt" : item)),
			proofIdentity: members[1] === proof,
			consumed: gate.consumed,
		},
		expected: {
			sameFailure: true,
			kind: "PublicationRecoveryError",
			causeIsAttempt: true,
			members: ["attempt", proof],
			proofIdentity: true,
			consumed: [],
		},
	};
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
	const receipt = new CatalogueReceipt(root, owned.operation);
	let before = "";
	let faults = 0;
	const admitted = await StoreRoot.open(root.path);
	observePublications(admitted, {
		beforeCommit: () => {
			before = receipt.text();
			faults += 1;
			throw primary;
		},
	});
	const replay: { pending?: Promise<CommittedPublication> } = {};
	try {
		const { error: drained } = await rejected(
			admitted.run<CommittedPublication | void>((scope) => {
				replay.pending = new Publications(admitted, protocol).publish(input, scope);
				void Promise.allSettled([replay.pending]);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected publication admission");
		}
		const { error: publication } = await rejected(replay.pending);
		const head = await root.run((scope) => root.publications(scope).head(protocol.binding.artefactId));
		return {
			actual: {
				native: Error.isError(primary),
				publicationIsPrimary: publication === primary,
				drainedIsPrimary: drained === primary,
				faults,
				record: receipt.text(),
				consumed: protocol.consumed,
				head,
			},
			expected: {
				native: true,
				publicationIsPrimary: true,
				drainedIsPrimary: true,
				faults: 1,
				record: before,
				consumed: [],
				head: undefined,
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
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const paths = root.operationPaths(owned.operation);
	const target = paths.lock;
	const primary =
		kind === "persistence" ? new CaptureEvidenceError("mismatch", paths.capture) : new Error("Commit reply lost");
	const proof = new Error("Commit proof unavailable");
	const write = new Error("Terminal write failed");
	const cleanup = new Error("Independent descriptor close failed");
	const acquired: string[] = [];
	const closed: string[] = [];
	let armed = false;
	let failed = false;
	let closes = 0;
	let readsAtClose = 0;
	let reads = 0;
	let retained: unknown = undefined;
	let closedBeforeReport = false;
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
						readsAtClose = reads;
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
							readsAtClose = reads;
							closedBeforeReport = true;
							throw cleanup;
						}
					});
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const publisher = new Publications(admitted, protocol);
	observePublications(admitted, {
		beforeRead: () => {
			reads += 1;
			if (failed) {
				throw proof;
			}
		},
		afterCapture: () => {
			if (kind === "persistence") {
				throw primary;
			}
		},
		beforeFail: () => {
			failed = true;
			throw write;
		},
		afterCommit: () => {
			failed = true;
			throw primary;
		},
	});
	const replay: { pending?: Promise<CommittedPublication> } = {};

	try {
		const { error: drained } = await rejected(
			admitted.run<CommittedPublication | void>((scope) => {
				armed = true;
				replay.pending = publisher.publish(input, scope);
				void Promise.allSettled([replay.pending]);
				return detached ? Promise.resolve() : replay.pending;
			}),
		);
		if (!replay.pending) {
			throw new Error("Expected publication admission");
		}
		const { error: failure } = await rejected(replay.pending);
		const outer: readonly unknown[] = failure instanceof AggregateError ? failure.errors : [];
		const first: unknown = outer[0];
		const secondary = kind === "persistence" ? write : proof;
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
				laterReads: reads - readsAtClose,
				closed: closed.toSorted(),
			},
			expected: {
				sameDrained: true,
				outerCauseIsRetained: true,
				outer: ["retained recovery", cleanup],
				kind: kind === "persistence" ? "PublicationFailurePersistenceError" : "PublicationRecoveryError",
				cause: primary,
				members: [primary, secondary],
				closes: 1,
				closedBeforeReport: true,
				laterReads: 0,
				closed: acquired.toSorted(),
			},
		};
	} finally {
		armed = false;
		await admitted.close();
	}
}

describe("publication failure context", () => {
	it.each(
		["native", "foreign", "poisoned", "older conflict"].flatMap((kind) => [
			{ kind, detached: false },
			{ kind, detached: true },
		]),
	)("preserves the $kind attempt and the recovery conflict (detached: $detached)", async ({ kind, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await recoveryEvidence(root, kind, detached);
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
