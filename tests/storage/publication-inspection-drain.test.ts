import { describe, expect, it } from "vitest";

import { ownPublication } from "../../src/domain/publication.ts";
import type { PublicationOperation } from "../../src/domain/publication.ts";
import { Publications } from "../../src/storage/publications.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { nextPublication, publicationInput, RecordingPublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

const originScope = { sessionId: "session", consumerId: "consumer" };

async function interruptedReservation(
	root: StoreRoot,
	publisher: Publications,
	input: ReturnType<typeof publicationInput>,
) {
	const previous = await root.run((scope) => publisher.publish(input, scope));
	const next = nextPublication(input, previous);
	const failure = new Error("Reservation persisted before interruption");
	const restore = observePublications(root, {
		afterReserve: () => {
			restore();
			throw failure;
		},
	});
	await expect(root.run((scope) => publisher.publish(next, scope))).rejects.toBe(failure);

	return next;
}

async function inspectionDrain(root: StoreRoot, mode: string, detached: boolean) {
	let input = publicationInput();
	const gate = new RecordingPublicationProtocol();
	gate.transition = false;
	const publisher = new Publications(root, gate);
	if (mode === "pending") {
		input = await interruptedReservation(root, publisher, input);
	} else {
		await root.run((scope) => publisher.publish(input, scope));
		await root.run((scope) => publisher.reconcile(originScope, input.operationId, scope));
	}
	const expected = await root.run((scope) => publisher.operation(originScope, input.operationId, scope));
	const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
	const receipt = new CatalogueReceipt(root, owned.operation);
	const recordBefore = receipt.text();
	const childFailure = new Error("Owned inspection child failed after the query");
	const proofFailure = new Error("Inspection failed before confirming the receipt");
	const independent = new Error("Unrelated parent or sibling failure");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const events: string[] = [];
	const admitted = await StoreRoot.open(root.path);
	const controller = new AbortController();
	const cancellation = new Error("Inspection lost authority");

	observePublications(admitted, {
		afterRead: (scope) => {
			void scope.track(async () => {
				entered.resolve();
				await release.promise;
				events.push("child-drained");
				throw childFailure;
			});
			events.push("query-returned");
			if (mode === "initial-unavailable") {
				throw proofFailure;
			}
		},
	});
	const reader = new Publications(admitted, gate);
	const replay: { pending?: Promise<PublicationOperation> } = {};
	const drained = admitted.run<PublicationOperation | void>((scope) => {
		replay.pending = Promise.try(async () => {
			const value = await reader.operation(originScope, input.operationId, scope, controller);
			events.push("receipt");
			return value;
		});
		void Promise.allSettled([replay.pending]);
		if (mode === "sibling") {
			void scope.track(() => Promise.reject(independent));
		}
		if (mode === "parent") {
			return Promise.try(async () => {
				await replay.pending;
				throw independent;
			});
		}
		return detached ? Promise.resolve() : replay.pending;
	});
	const observed = Promise.allSettled([drained]);
	try {
		await expect(Promise.race([entered.promise.then(() => "entered"), observed])).resolves.toBe("entered");
		if (mode === "cancelled") {
			controller.abort(cancellation);
		}
		const closing = admitted.close();
		const before = await probeRuntimeLease(admitted.paths.leases, admitted.leaseId);
		release.resolve();
		const [outcome] = await observed;
		if (!replay.pending) {
			throw new Error("Expected native inspection admission");
		}
		const [result] = await Promise.allSettled([replay.pending]);
		await closing;
		const successful = !["pending", "initial-unavailable", "cancelled"].includes(mode);
		const unrelated = mode === "parent" || mode === "sibling";
		const failure: unknown = result.status === "rejected" ? result.reason : undefined;
		return {
			actual: {
				before,
				after: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
				result: successful ? result : result.status,
				drained: successful && !unrelated ? outcome : outcome.status,
				independentRetained: outcome.status === "rejected" && outcome.reason === independent,
				pendingIdentity: failure === childFailure,
				cancelled: failure === cancellation,
				initialUnavailable:
					failure instanceof AggregateError ? { cause: failure.cause, errors: failure.errors } : undefined,
				events,
				record: receipt.text(),
			},
			expected: {
				before: "held",
				after: "free",
				result: successful ? { status: "fulfilled", value: expected } : "rejected",
				drained:
					successful && !unrelated ? { status: "fulfilled", value: detached ? undefined : expected } : "rejected",
				independentRetained: unrelated,
				pendingIdentity: mode === "pending",
				cancelled: mode === "cancelled",
				initialUnavailable:
					mode === "initial-unavailable" ? { cause: proofFailure, errors: [proofFailure, childFailure] } : undefined,
				events: ["query-returned", "child-drained", ...(successful ? ["receipt"] : [])],
				record: recordBefore,
			},
		};
	} finally {
		release.resolve();
		await observed;
		await admitted.close();
	}
}

describe("publication inspection native drainage", () => {
	it.each(
		["committed", "initial-unavailable", "pending", "cancelled", "parent", "sibling"].flatMap((mode) => [
			{ mode, detached: false },
			{ mode, detached: true },
		]),
	)("settles $mode inspection after owned drainage (detached: $detached)", async ({ mode, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await inspectionDrain(root, mode, detached);
			expect(actual).toStrictEqual(expected);
		});
	});
});
