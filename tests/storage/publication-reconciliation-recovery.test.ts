import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import type { PublishInput } from "../../src/api/types.ts";
import { decodePublicationRecord, ownPublication, publicationRecordId } from "../../src/domain/publication.ts";
import type { PublicationOperation, PublicationRecord } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { PiPublicationRegistryAppend, PUBLICATION_REFERENCE_TYPE } from "../../src/pi/publication-registry.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { PublicationGate } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { registryFixture } from "../pi/publication-registry-fixture.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { nextPublication, publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

async function rejected(pending: Promise<unknown>): Promise<Error> {
	const [outcome] = await Promise.allSettled([pending]);
	if (outcome.status !== "rejected" || !Error.isError(outcome.reason)) {
		throw new Error("Expected a native reconciliation failure");
	}
	return outcome.reason;
}

async function stage(
	root: StoreRoot,
	gate: PublicationGate,
	input: unknown = publicationInput(),
): Promise<PublicationRecord> {
	const stopped = new Error("Interrupted before publication");
	const restore = observePublications(root, {
		beforeCommit: () => {
			throw stopped;
		},
	});
	try {
		await expect(root.run((scope) => new Publications(root, gate).publish(input, scope))).rejects.toBe(stopped);
	} finally {
		restore();
	}
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const raw = new CatalogueReceipt(root, owned.operation).read();
	return decodePublicationRecord(raw, owned.operation, root.modelLimits);
}
function inspection(
	record: PublicationRecord,
	registry = record.registry,
): Extract<PublicationOperation, { readonly status: "committed" }> {
	return {
		kind: "publish",
		operationId: record.operation.operationId,
		origin: record.origin,
		requestDigest: record.requestDigest,
		recordId: publicationRecordId(record.operation),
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
	};
}

async function pendingAppDataInput(
	root: StoreRoot,
	publisher: Publications,
	predecessor: boolean | undefined,
	setting: Pick<PublishInput, "appData" | "title">,
) {
	const initial = publicationInput();
	if (predecessor === undefined) {
		return { ...initial, request: { ...initial.request, ...setting } };
	}
	const first = await root.run((scope) =>
		publisher.publish({ ...initial, request: { ...initial.request, appData: predecessor } }, scope),
	);
	const next = nextPublication(initial, first);
	return { ...next, request: { ...next.request, ...setting } };
}

describe("publication application data", () => {
	it.each([
		{ scenario: "first omission", predecessor: undefined, request: {}, inconsistent: true },
		{ scenario: "explicit false", predecessor: true, request: { appData: false }, inconsistent: true },
		{ scenario: "inheritance from an enabled predecessor", predecessor: true, request: {}, inconsistent: false },
		{
			scenario: "first omission with a matching stored request",
			predecessor: undefined,
			request: {},
			inconsistent: true,
			storedRequest: { requestedAppData: true },
		},
		{
			scenario: "explicit false and a custom title with a matching stored request",
			predecessor: true,
			request: { appData: false, title: "Explicit title" },
			inconsistent: true,
			storedRequest: { requestedAppData: true },
		},
		{
			scenario: "explicit true with a matching stored request",
			predecessor: true,
			request: { appData: true, title: "Title" },
			inconsistent: false,
			storedRequest: { requestedAppData: false },
		},
	])("rejects inconsistent $scenario evidence on retry and reconciliation", async (testCase) => {
		await withReferenceStore(async (root) => {
			const gate = new PublicationProtocol();
			const publisher = new Publications(root, gate);
			const input = await pendingAppDataInput(root, publisher, testCase.predecessor, testCase.request);
			const record = await stage(root, gate, input);
			const receipt = new CatalogueReceipt(root, record.operation);
			const inconsistent = {
				...record,
				...testCase.storedRequest,
				result: { ...record.result, version: { ...record.result.version, appData: testCase.inconsistent } },
			};
			const head = () => root.run((scope) => root.publications(scope).head(record.binding.artefactId));
			const before = await head();
			receipt.replace(inconsistent);
			const reconcile = () => root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
			await expect(reconcile()).rejects.toBeInstanceOf(StorageRecordError);
			await expect(root.run((scope) => publisher.publish(input, scope))).rejects.toBeInstanceOf(StorageRecordError);
			expect({ record: receipt.read(), head: await head() }).toStrictEqual({ record: inconsistent, head: before });
			receipt.replace(record);
			await expect(reconcile()).resolves.toStrictEqual(inspection(record));
			await expect(root.run((scope) => publisher.publish(input, scope))).resolves.toStrictEqual(record.result);
		});
	});

	it("rejects a contradictory stored request on checked replay and reconciliation", async () => {
		await withReferenceStore(async (root) => {
			const publisher = new Publications(root, new PublicationProtocol());
			const initial = publicationInput();
			const input = { ...initial, request: { ...initial.request, appData: true } };
			const publish = () => root.run((scope) => publisher.publish(input, scope));
			const reconcile = () => root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
			const committed = await publish();
			const { operation } = ownPublication(input, root.identity.storageId, root.modelLimits);
			const receipt = new CatalogueReceipt(root, operation);
			const record = decodePublicationRecord(receipt.read(), operation, root.modelLimits);
			const inconsistent = { ...record, requestedAppData: false };
			receipt.replace(inconsistent);
			await expect(publish()).rejects.toBeInstanceOf(StorageRecordError);
			await expect(reconcile()).rejects.toBeInstanceOf(StorageRecordError);
			expect(receipt.read()).toStrictEqual(inconsistent);
			receipt.replace(record);
			await expect(publish()).resolves.toStrictEqual(committed);
			await expect(reconcile()).resolves.toStrictEqual(inspection(record));
		});
	});
});
function hostileFailure(kind: string): Error {
	if (kind === "foreign") {
		const failure: unknown = runInNewContext('new Error("Foreign capture failure")');
		if (!Error.isError(failure)) {
			throw new TypeError("Expected foreign native error");
		}
		return failure;
	}
	const failure = new Error("Native capture failure");
	if (kind === "proxy") {
		return new Proxy(failure, {});
	}
	if (kind === "revoked proxy") {
		const { proxy, revoke } = Proxy.revocable(failure, {});
		revoke();
		return proxy;
	}
	if (kind === "native") {
		return failure;
	}
	const { proxy, revoke } = Proxy.revocable(Error.prototype, {
		getPrototypeOf: () => {
			throw new Error("Prototype inspection replaced the original");
		},
	});
	Object.setPrototypeOf(failure, proxy);
	if (kind === "revoked") {
		revoke();
	}
	return failure;
}

async function hostileEvidence(root: StoreRoot, kind: string, available: boolean) {
	const gate = new PublicationProtocol();
	const record = await stage(root, gate);
	const original = hostileFailure(kind);
	if (available) {
		const publisher = new Publications(root, gate, { captureReadIo: { openRead: () => Promise.reject(original) } });
		const result = await root.run((scope) => publisher.reconcile(originScope, record.operation.operationId, scope));
		const pending = {
			kind: "publish",
			operationId: record.operation.operationId,
			origin: record.origin,
			requestDigest: record.requestDigest,
			recordId: publicationRecordId(record.operation),
			status: "pending",
			phase: "capturing",
		};
		return { actual: result, expected: pending };
	}
	const proof = new Error("Commit proof unavailable after capture failure");
	const failure = await rejected(
		root.run((scope) =>
			new Publications(root, gate, {
				captureReadIo: {
					openRead: () => {
						observePublications(root, {
							beforeRead: () => {
								throw proof;
							},
						});
						return Promise.reject(original);
					},
				},
			}).reconcile(originScope, record.operation.operationId, scope),
		),
	);

	const primary: unknown = failure.cause;
	const retained = primary === original || (Error.isError(primary) && primary.cause === original);
	return {
		actual: {
			name: failure.name,
			originalCause: retained,
			members:
				failure instanceof AggregateError
					? failure.errors.map((member: unknown) => (member === primary ? "original" : member))
					: [],
		},
		expected: {
			name: "PublicationRecoveryError",
			originalCause: true,
			members: ["original", proof],
		},
	};
}

async function realRegistryDrainEvidence(root: StoreRoot, detached: boolean, recordWrite?: string) {
	const fixture = await registryFixture();
	const gate = new PublicationProtocol();
	gate.anchor = fixture.anchor;
	gate.binding = { ...gate.binding, feedback: { ...gate.binding.feedback, sessionId: fixture.key.sessionId } };
	const original = publicationInput();
	const input = {
		...original,
		initialArtefact: { ...original.initialArtefact, sessionId: fixture.key.sessionId },
		origin: { ...original.origin, sessionId: fixture.key.sessionId, anchorEntryId: fixture.anchor },
	};
	const record = await stage(root, gate, input);
	const append = new PiPublicationRegistryAppend(
		fixture.original.pi,
		fixture.original.ctx,
		fixture.original.lifetime.signal,
		(origin, result, branch) =>
			origin.anchorEntryId === fixture.anchor &&
			branch.entries.some((entry) => entry.id === fixture.anchor) &&
			isDeepStrictEqual(gate.binding, result.successorBinding),
	);
	const childFailure = new Error("Real registry reconciliation native child failed");
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			return {
				...lock,
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (path === root.operationPaths(record.operation).lock) {
							void scope.track(() => Promise.reject(childFailure));
						}
						return result;
					}, signal),
				close: () => lock.close(),
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	const replay: { pending?: Promise<PublicationOperation> } = {};
	try {
		let unreadable = false;
		const loseReply = () => {
			unreadable = true;
			throw new Error("Registry update interrupted");
		};
		if (recordWrite !== undefined) {
			observePublications(admitted, {
				[recordWrite]: loseReply,
				beforeRead: () => {
					if (unreadable) {
						throw new Error("Registry receipt unavailable");
					}
				},
			});
		}
		const publisher = new Publications(admitted, {
			eligible: (candidate) => gate.eligible(candidate),
			validate: (origin) => gate.validate(origin),
			consume: (origin, result) => {
				gate.consume(origin, result);
			},
			record: (origin, id, result) => append.record(record.operation, origin, id, result).registry,
		});
		const drained = await admitted.run<PublicationOperation | void>((scope) => {
			replay.pending = publisher.reconcile(
				{ sessionId: fixture.key.sessionId, consumerId: record.operation.consumerId },
				record.operation.operationId,
				scope,
			);
			return detached ? Promise.resolve() : replay.pending;
		});
		if (!replay.pending) {
			throw new Error("Expected real registry reconciliation");
		}
		const operation = await replay.pending;
		const expected = inspection(record, {
			status: "recorded",
			recordId: publicationRecordId(record.operation),
			persistence: "session-managed",
		});
		return {
			actual: {
				drained,
				operation,
				references: fixture.manager
					.getBranch()
					.flatMap((entry) =>
						entry.type === "custom" && entry.customType === PUBLICATION_REFERENCE_TYPE ? [entry.data] : [],
					),
				errors: fixture.errors,
			},
			expected: {
				drained: detached ? undefined : expected,
				operation: expected,
				references: [
					{
						schemaVersion: 1,
						kind: "publish",
						operation: record.operation,
						recordId: publicationRecordId(record.operation),
					},
				],
				errors: [],
			},
		};
	} finally {
		await admitted.close();
		await fixture.close();
	}
}

describe("publication reconciliation", () => {
	it.each(
		["native", "foreign", "throwing", "revoked", "proxy", "revoked proxy"].flatMap((kind) => [
			{ kind, available: false },
			{ kind, available: true },
		]),
	)("preserves the $kind capture failure with proof available: $available", async ({ kind, available }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await hostileEvidence(root, kind, available);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each(["beforeRegistry", "afterRegistry"])(
		"retains the observed registry receipt when %s fails and cannot be reread",
		async (recordWrite) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await realRegistryDrainEvidence(root, false, recordWrite);
				expect(actual).toStrictEqual(expected);
			});
		},
	);

	it.each([false, true])(
		"retains an actually observed Pi 1.10 registry receipt after native drainage (detached: %s)",
		async (detached) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await realRegistryDrainEvidence(root, detached);
				expect(actual).toStrictEqual(expected);
			});
		},
	);
});
