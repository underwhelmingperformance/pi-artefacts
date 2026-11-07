import { once } from "node:events";
import { join } from "node:path";

import { ActiveUses } from "../../src/storage/active-uses.ts";
import { replaceAtomicText } from "../../src/storage/atomic-file.ts";
import { ReferenceLimitError, ReferenceProtectionError } from "../../src/storage/retained-references.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

const [path, encoded, action] = process.argv.slice(2);
if (path === undefined || encoded === undefined || !process.send) {
	throw new Error("Expected store, ref, action and IPC");
}
const send = process.send.bind(process);
const ref: unknown = JSON.parse(encoded);
const root = await StoreRoot.open(path);
const uses = new ActiveUses(root);

function waitForFinish(): Promise<void> {
	const done = Promise.withResolvers<void>();
	const receive = (message: unknown): void => {
		if (message === "ping") {
			send({ status: "pong" });
		}
		if (message === "finish") {
			process.off("message", receive);
			done.resolve();
		}
	};
	process.on("message", receive);
	return done.promise;
}

try {
	send({ status: "ready", nonce: root.leaseId });
	await once(process, "message");
	send({ status: "attempting" });
	try {
		await root.run(async (scope) => {
			if (action === "use") {
				await uses.use(scope, ref, async (record) => {
					const finish = waitForFinish();
					send({ status: "acquired", record });
					await finish;
				});
				return;
			}
			if (action === "pin") {
				const pin = uses.prepare(ref);
				const receipt = await uses.fenced(scope, (fence) => fence.acquire(pin));
				const finish = waitForFinish();
				send({ status: "acquired", record: receipt.record });
				await finish;
				await uses.fenced(scope, (fence) => fence.release(pin));
				return;
			}
			if (action === "controlled-tombstone") {
				// CONTROLLED protocol fixture: referenced cleanup is not implemented.
				await uses.fenced(scope, async (fence) => {
					await fence.assertUnpinned(ref);
					await replaceAtomicText(
						root.paths.tombstones,
						"ledger.json",
						JSON.stringify({ schemaVersion: 1, storageId: root.identity.storageId, revision: 1, refs: [ref] }),
					);
				});
				send({ status: "tombstoned" });
				return;
			}
			throw new Error("Unknown active-use process action");
		});
	} catch (error) {
		if (error instanceof ReferenceProtectionError) {
			send({ status: "protected", kind: error.kind, ref: error.ref });
		} else if (error instanceof ReferenceLimitError) {
			send({ status: "limit", limit: error.limit, maximum: error.maximum });
		} else {
			throw error;
		}
	}
} finally {
	await root.close();
	send({ status: "closed", fence: join(root.paths.locks, "references.lock") });
	process.disconnect();
}
