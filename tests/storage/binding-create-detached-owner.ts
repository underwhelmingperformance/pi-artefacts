import assert from "node:assert/strict";
import { join } from "node:path";

import type { CommittedBinding } from "../../src/domain/binding-create.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [path, json, mode] = process.argv.slice(2);
if (path === undefined || json === undefined || (mode !== "detached" && mode !== "awaited")) {
	throw new Error("Missing binding create failure owner arguments");
}
const input: unknown = JSON.parse(json);
const native = new KernelLocks();
const namespace = join(path, "locks", "operations.lock");
const failure = new Error("Binding CREATE validation failed before commitment");
const entered = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const events: string[] = [];
const acquired: string[] = [];
const closed: string[] = [];
let armed = false;
let injected = false;
let consumed = 0;
let lease = "";
const locks: KernelLockProvider = {
	probe: (file) => native.probe(file),
	acquire: async (file, options) => {
		const observed = armed;
		const lock = await native.acquire(file, options);
		if (observed) {
			acquired.push(file);
		}
		return {
			...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
			run: (use, signal) =>
				lock.run(async (scope) => {
					const [outcome] = await Promise.allSettled([Promise.try(() => use(scope))]);
					if (observed && file === namespace && !injected && outcome.status === "rejected") {
						injected = true;
						void scope.track(async () => {
							events.push("child-entered");
							entered.resolve();
							await release.promise;
							events.push("child-drained");
						});
					}
					if (outcome.status === "rejected") {
						throw errorCause(outcome.reason);
					}
					return outcome.value;
				}, signal),
			close: async () => {
				await lock.close();
				if (observed) {
					closed.push(file);
					events.push("namespace-closed");
				}
				if (file === lease) {
					events.push("lease-closed");
				}
			},
		};
	},
};
const root = await StoreRoot.open(path, { locks });
await root.run((scope) => root.publications(scope).receipts(1));
lease = join(root.paths.leases, `runtime-${root.leaseId}.lock`);
const creates = new BindingCreates(root, {
	validate: () => {
		throw failure;
	},
	consume: () => {
		consumed += 1;
	},
});
try {
	assert.equal(process.listenerCount("unhandledRejection"), 0);
	const settled = Promise.allSettled([
		root.run<CommittedBinding | string>(async (scope) => {
			armed = true;
			if (mode === "awaited") {
				const result = await creates.create(input, scope);
				return result;
			}
			void creates.create(input, scope);
			return "callback returned";
		}),
	]);
	await entered.promise;
	const closing = Promise.allSettled([root.close()]);
	assert.deepEqual(
		{
			events,
			consumed,
			closed,
			namespace: await native.probe(namespace),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		},
		{ events: ["child-entered"], consumed: 0, closed: [], namespace: "held", lease: "held" },
	);
	release.resolve();
	const [outcome] = await settled;
	assert.equal(outcome.status, "rejected");
	if (outcome.status !== "rejected") {
		throw new Error("Expected the enclosing root to reject");
	}
	assert.equal(outcome.reason, failure);
	assert.deepEqual(await closing, [{ status: "fulfilled", value: undefined }]);
	assert.deepEqual(
		{
			events,
			consumed,
			acquired,
			closed,
			namespace: await native.probe(namespace),
			lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
		},
		{
			events: ["child-entered", "child-drained", "namespace-closed", "lease-closed"],
			consumed: 0,
			acquired: [namespace],
			closed: [namespace],
			namespace: "free",
			lease: "free",
		},
	);
	process.stdout.write("Original CREATE failure retained; native child drained; fences and lease free.\n");
} finally {
	release.resolve();
	await root.close();
	process.disconnect();
}
