import assert from "node:assert/strict";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { recordedCreateRebuildFixture } from "./binding-operation-read-rebuild-fixture.ts";
import type { ReaderFault } from "./binding-operation-read-rebuild-fixture.ts";

const cases = [
	{
		mode: "run",
		identities: [true],
		events: [
			"run-threw",
			"native-close-entered",
			"shutdown-entered",
			"native-closed",
			"rebuild-settled",
			"lease-closed",
		],
	},
	{
		mode: "close",
		identities: [true, true, true],
		events: [
			"run-entered",
			"read-failed",
			"native-close-entered",
			"shutdown-entered",
			"native-closed",
			"close-threw",
			"rebuild-settled",
			"lease-closed",
		],
	},
] as const;

function expectedFailure(mode: ReaderFault, primary: Readonly<Error>, cleanup: Readonly<Error>): Readonly<Error> {
	return mode === "run"
		? primary
		: new AggregateError([primary, cleanup], "Binding operation read and lock release failed", { cause: primary });
}

function errorIdentities(failure: unknown, primary: Readonly<Error>, cleanup: Readonly<Error>): readonly boolean[] {
	if (!(failure instanceof AggregateError)) {
		return [failure === primary];
	}
	const errors: readonly unknown[] = failure.errors;
	return [failure.cause === primary, ...errors.map((error, index) => error === (index === 0 ? primary : cleanup))];
}

const fixtures: Awaited<ReturnType<typeof recordedCreateRebuildFixture>>[] = [];

describe("recorded CREATE reader reconstruction drainage", () => {
	afterEach(async () => {
		for (const fixture of fixtures) {
			fixture.fault.release.resolve();
		}
		await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
		vi.restoreAllMocks();
	});

	it.each(cases)("drains native reconstruction after a synchronous $mode failure", async (fault) => {
		const primary = new Error("Primary recorded CREATE read failure");
		const cleanup = new Error("Synchronous reader close failure");
		const fixture = await recordedCreateRebuildFixture(fault.mode, primary, cleanup);
		fixtures.push(fixture);
		await expect(fixture.rebuild()).resolves.toStrictEqual({ status: "fulfilled", value: fixture.expected });
		fixture.fault.arm();
		const rebuilding = fixture.rebuild();
		const phase = await Promise.race([
			(async () => {
				await fixture.fault.entered.promise;
				return "native-close";
			})(),
			(async () => {
				await rebuilding;
				return "rebuild-settled";
			})(),
		]);
		expect(phase).toBe("native-close");
		const closing = fixture.sdk.runtime.dispose();
		await fixture.shutdownEntered.promise;
		expect({
			namespace: await fixture.root.locks.probe(join(fixture.root.paths.locks, "operations.lock")),
			lease: await probeRuntimeLease(fixture.root.paths.leases, fixture.root.leaseId),
		}).toStrictEqual({ namespace: "held", lease: "held" });
		fixture.fault.release.resolve();
		const outcome = await rebuilding;
		assert.ok(outcome.status === "rejected");
		const failure: unknown = outcome.reason;
		await closing;
		expect({
			failure,
			identities: errorIdentities(failure, primary, cleanup),
			events: fixture.fault.events,
			namespace: await fixture.root.locks.probe(join(fixture.root.paths.locks, "operations.lock")),
			lease: await probeRuntimeLease(fixture.root.paths.leases, fixture.root.leaseId),
		}).toStrictEqual({
			failure: expectedFailure(fault.mode, primary, cleanup),
			identities: fault.identities,
			events: fault.events,
			namespace: "free",
			lease: "free",
		});
	});
});
