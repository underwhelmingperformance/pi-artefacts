import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId } from "../../src/api/identifiers.ts";
import { PublicationConflictError } from "../../src/domain/publication.ts";
import { ActiveUses } from "../../src/storage/active-uses.ts";
import { Publications } from "../../src/storage/publications.ts";
import { RetainedReferences } from "../../src/storage/retained-references.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { packedPublication } from "./publication-fixture.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined) {
	throw new Error("Expected a temporary storage directory");
}
const { initial, input } = packedPublication("offline");
const root = await StoreRoot.open(join(directory, "references"));
try {
	let current = initial;
	const publisher = new Publications(root, {
		eligible: () => true,
		validate: () => current,
		consume: (_origin, result) => {
			current = result.successorBinding;
		},
	});
	const ledger = new RetainedReferences(root);
	await root.run(async (admission) => {
		const { version } = await publisher.publish(input, admission);
		const { ref } = version;
		const database = root.publications(admission);
		assert.deepStrictEqual(await database.head(initial.artefactId), version);
		await ledger.run(admission, async (fence) => {
			const {
				records: [pending],
			} = await fence.inspect();
			assert.ok(pending);
			const receipt = await fence.retainPublished({
				id: "history",
				owner: {
					kind: "history",
					sessionId: "packed",
					bindingId: initial.id,
					generation: initial.generation,
					recordId: "packed-record",
				},
				ref,
			});
			assert.equal(receipt.record.target.libraryBundleId, pending.target.libraryBundleId);
			assert.equal(receipt.record.target.libraryBundleId, input.bundle.digest);
		});
	});
	const stale = {
		...input,
		operationId: newOperationId(),
		origin: { ...input.origin, bindingGeneration: current.generation },
		request: { ...input.request, expectedBindingGeneration: current.generation },
	};
	await assert.rejects(
		root.run((scope) => publisher.publish(stale, scope)),
		new PublicationConflictError("head"),
	);
	await root.run(async (admission) => {
		const database = root.publications(admission);
		const unused = { artefactId: initial.artefactId, version: 2 };
		const claim = await database.claim(unused);
		assert.deepStrictEqual(claim, {
			schemaVersion: 1,
			ref: unused,
			operation: {
				storageId: root.identity.storageId,
				sessionId: stale.origin.sessionId,
				consumerId: stale.origin.consumerId,
				operationId: stale.operationId,
			},
		});
		assert.equal(await database.publishedReference(unused), undefined);
		await ledger.run(admission, (fence) => fence.tombstoneUnretained(unused));
	});
} finally {
	await root.close();
}
const restarted = await StoreRoot.open(root.path);
try {
	const snapshot = await restarted.run((scope) =>
		new RetainedReferences(restarted).run(scope, (fence) => fence.inspect()),
	);
	assert.equal(snapshot.revision, 2);
	assert.deepStrictEqual(snapshot.tombstones, { revision: 1, refs: [{ artefactId: initial.artefactId, version: 2 }] });
	const [reference] = snapshot.records;
	if (!reference) {
		throw new Error("Expected smoke publication reference");
	}
	const active = new ActiveUses(restarted);
	const used = await restarted.run((admission) =>
		active.use(admission, reference.target.ref, (record, scope) =>
			scope.track(() => readFile(join(restarted.versionPath(record.ref), "files", "index.html"), "utf8")),
		),
	);
	assert.equal(used, "offline");
	assert.deepStrictEqual(await restarted.run((scope) => active.fenced(scope, (fence) => fence.inspect())), {
		schemaVersion: 1,
		storageId: restarted.identity.storageId,
		revision: 2,
		records: [],
	});
	const pin = active.prepare(reference.target.ref);
	const receipt = await restarted.run((scope) => active.fenced(scope, (fence) => fence.acquire(pin)));
	await restarted.close();
	const reaper = await StoreRoot.open(root.path);
	try {
		const reaped = await reaper.run((scope) => new ActiveUses(reaper).fenced(scope, (fence) => fence.reap()));
		assert.deepStrictEqual(reaped, { revision: 4, removed: [receipt.record] });
		assert.deepStrictEqual(
			await reaper.run((scope) => new ActiveUses(reaper).fenced(scope, (fence) => fence.inspect())),
			{
				schemaVersion: 1,
				storageId: reaper.identity.storageId,
				revision: 4,
				records: [],
			},
		);
		console.log(
			JSON.stringify({
				kinds: snapshot.records.map((record) => record.owner.kind),
				historyCoverage: snapshot.historyCoverage,
				tombstones: snapshot.tombstones.refs.length,
				activeUses: { used, reaped: reaped.removed.length },
			}),
		);
	} finally {
		await reaper.close();
	}
} finally {
	await restarted.close();
}
