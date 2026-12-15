import assert from "node:assert/strict";
import { join } from "node:path";

import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it } from "vitest";

import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import { AuthoringAdmissionError, AuthoringCallCancelledError } from "../../src/service/authoring-service.ts";
import { errorCause, LockCancelledError, StorageIoError } from "../../src/storage/errors.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";
import {
	namespaceAdmissionBarrier,
	namespaceFailureBarrier,
	publicationEvidenceCancellation,
	publishRecoveryEvidence,
} from "./authoring-runtime-recovery-cancellation-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
type Action = "bindings" | "operations";
type Cancellation = "caller" | "disposal" | "shutdown";
const fixtures: Fixture[] = [];
const releases: (() => void)[] = [];
const actions = ["bindings", "operations"] as const;
const cancellations = ["caller", "disposal", "shutdown"] as const;
const cases = actions.flatMap((action) =>
	cancellations.map((cancellation) => ({
		action,
		cancellation,
		leaseAfter: cancellation === "shutdown" ? "free" : "held",
	})),
);

async function fixture(options: Parameters<typeof authoringRuntimeFixture>[0]) {
	const host = await authoringRuntimeFixture(options);
	fixtures.push(host);
	host.runtime.session.sessionManager.appendCustomEntry("Recovery anchor", {});
	const client = host.active().connect("recovery");
	return { host, client };
}

function inspectPage(client: Readonly<AuthoringClient>, action: Action, signal: Readonly<AbortSignal>) {
	return action === "bindings" ? client.bindingsPage({}, { signal }) : client.operationsPage({}, { signal });
}

function cancel(
	host: ReadonlyDeep<Fixture>,
	client: Readonly<AuthoringClient>,
	caller: ReadonlyDeep<AbortController>,
	cancellation: Cancellation,
	reason: Readonly<Error>,
): Promise<void> {
	if (cancellation === "caller") {
		caller.abort(reason);
	} else if (cancellation === "disposal") {
		client.dispose();
	} else {
		return host.runtime.dispose();
	}
	return Promise.resolve();
}

async function verifyCancellation(
	pending: Promise<readonly PromiseSettledResult<unknown>[]>,
	cancellation: Cancellation,
	reason: Readonly<Error>,
) {
	const expected =
		cancellation === "caller" ? new AuthoringCallCancelledError(reason) : new AuthoringAdmissionError("stale_runtime");
	const outcomes = await pending;
	expect(outcomes).toStrictEqual([{ status: "rejected", reason: expected }]);
	const [outcome] = outcomes;
	assert.ok(outcome?.status === "rejected" && Error.isError(outcome.reason));
	expect(outcome.reason).toBeInstanceOf(expected.constructor);
	expect(outcome.reason.cause).toBe(expected.cause);
}

async function verifyUsability(
	host: ReadonlyDeep<Fixture>,
	client: Readonly<AuthoringClient>,
	cancellation: Cancellation,
) {
	if (cancellation === "shutdown") {
		return;
	}
	const active = cancellation === "caller" ? client : host.active().connect("recovery");
	expect({ revoked: active.signal.aborted, page: await active.operationsPage() }).toStrictEqual({
		revoked: false,
		page: { items: await active.operations() },
	});
	if (cancellation === "disposal") {
		await verifyDisposed(client);
	}
}

async function verifyDisposed(client: Readonly<AuthoringClient>) {
	await expect(Promise.try(() => client.operationsPage())).rejects.toStrictEqual(
		new AuthoringAdmissionError("stale_runtime"),
	);
}

function independentFailure(failure: "io" | "wrapped" | "aggregate" | "release" | "lock" | "cause") {
	const cancellation = new LockCancelledError("publication evidence");
	const independent = new StorageIoError("unrelated I/O", new Error("Native read failed"));
	const primaryFailures = {
		io: independent,
		cause: errorCause("cancel"),
		lock: new LockCancelledError("Other operation", AbortSignal.abort("cancel")),
		wrapped: new StorageIoError("wrapped", cancellation),
		aggregate: new AggregateError([cancellation, independent], "Independent failures", { cause: cancellation }),
		release: cancellation,
	};
	const primary = primaryFailures[failure];
	const cleanup = failure === "release" ? new Error("Namespace release failed") : undefined;
	const expected = cleanup
		? new AggregateError([primary, cleanup], "Authoring read and release failed", { cause: primary })
		: primary;
	return {
		primary,
		cleanup,
		expected,
		reason: failure === "cause" || failure === "lock" ? "cancel" : new Error("Concurrent caller abort"),
	};
}

function failureMembers(error: unknown): readonly unknown[] {
	return error instanceof AggregateError ? error.errors : [error];
}

describe("released Pi recovery page cancellation provenance", () => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it.each(cases)(
		"classifies $cancellation after pending native $action namespace admission drains",
		async ({ action, cancellation, leaseAfter }) => {
			const barrier = namespaceAdmissionBarrier();
			releases.push(() => {
				barrier.release.resolve();
			});
			const { host, client } = await fixture({ store: { locks: barrier.locks }, composition: barrier.composition });
			const [root] = host.roots;
			assert.ok(root !== undefined);
			const caller = new AbortController();
			let settled = false;
			const observe = async () => {
				const result = await Promise.allSettled([inspectPage(client, action, caller.signal)]);
				settled = true;
				return result;
			};
			const pending = observe();
			await barrier.entered.promise;
			const reason = new Error("Cancel this admitted page");
			const closing = cancel(host, client, caller, cancellation, reason);
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
			expect(settled).toBe(false);
			barrier.release.resolve();
			await verifyCancellation(pending, cancellation, reason);
			await closing;
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe(leaseAfter);
			await verifyUsability(host, client, cancellation);
		},
	);

	it.each(cases)(
		"classifies $cancellation during the $action page query without releasing the lease early",
		async ({ action, cancellation, leaseAfter }) => {
			const barrier = publicationEvidenceCancellation();
			releases.push(() => {
				barrier.release.resolve();
			});
			const { host, client } = await fixture({ composition: barrier.composition });
			const [root] = host.roots;
			assert.ok(root !== undefined);
			const manager = host.runtime.session.sessionManager;
			const anchor = manager.getLeafId();
			assert.ok(anchor !== null);
			const published = await publishRecoveryEvidence(root, manager.getSessionId(), anchor);
			const caller = new AbortController();
			const reason = new Error("Cancel publication evidence inspection");
			barrier.arm(root);
			const pending = Promise.allSettled([inspectPage(client, action, caller.signal)]);
			await expect(Promise.race([barrier.entered.promise.then(() => "entered"), pending])).resolves.toBe("entered");
			const closing = cancel(host, client, caller, cancellation, reason);
			expect({
				evidence: barrier.inspected,
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
				fence: await root.locks.probe(join(root.paths.locks, "operations.lock")),
			}).toStrictEqual({
				evidence: [{ bindings: published.successorBinding, operations: published }[action]],
				lease: "held",
				fence: "held",
			});
			barrier.release.resolve();
			await verifyCancellation(pending, cancellation, reason);
			await closing;
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe(leaseAfter);
			await verifyUsability(host, client, cancellation);
		},
	);

	it.each(
		actions.flatMap((action) =>
			(["io", "wrapped", "aggregate", "release", "lock", "cause"] as const).map((failure) => ({ action, failure })),
		),
	)("does not relabel $failure failures in $action when the caller also aborts", async ({ action, failure }) => {
		const { primary, cleanup, expected, reason } = independentFailure(failure);
		const barrier = namespaceFailureBarrier(primary, cleanup);
		releases.push(() => {
			barrier.release.resolve();
		});
		const { host, client } = await fixture({ store: { locks: barrier.locks }, composition: barrier.composition });
		const caller = new AbortController();
		barrier.arm();
		const pending = Promise.allSettled([inspectPage(client, action, caller.signal)]);
		await barrier.entered.promise;
		caller.abort(reason);
		barrier.release.resolve();
		const [outcome] = await pending;
		assert.ok(outcome?.status === "rejected");
		expect(outcome.reason).toStrictEqual(expected);
		const expectedMembers = failureMembers(expected);
		failureMembers(outcome.reason).forEach((member, index) => {
			expect(member).toBe(expectedMembers[index]);
		});
		await verifyUsability(host, client, "caller");
	});

	it.each(actions)("preserves storage cancellation without an aborted %s admission", async (action) => {
		const primary = new LockCancelledError("Other cancellation");
		const barrier = namespaceFailureBarrier(primary);
		releases.push(() => {
			barrier.release.resolve();
		});
		const { client } = await fixture({ store: { locks: barrier.locks }, composition: barrier.composition });
		barrier.arm();
		const pending = Promise.allSettled([inspectPage(client, action, new AbortController().signal)]);
		await barrier.entered.promise;
		barrier.release.resolve();
		await expect(pending).resolves.toStrictEqual([{ status: "rejected", reason: primary }]);
	});
});
