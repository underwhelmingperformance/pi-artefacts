import assert from "node:assert/strict";
import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { onTestFinished, vi } from "vitest";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { VersionRef } from "../../src/api/types.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { replaceOperation, storedRecord } from "../service/binding-operation-read-fixtures.ts";
import { corruptCreateRecord } from "../storage/binding-create-fixtures.ts";
import { allocateReference, referenceOperation, removePublication } from "../storage/retained-reference-fixtures.ts";

export const absentReadTargets = [
	"absent-artefact",
	"unpublished-artefact",
	"unpublished-version",
	"absent-version",
] as const;
export const invalidReadEvidence = ["lost-reservation", "inconsistent-metadata", "corrupt-metadata"] as const;

type ReadFailureState =
	| (typeof absentReadTargets)[number]
	| (typeof invalidReadEvidence)[number]
	| "missing-envelope"
	| "missing-envelope-intent"
	| "unsafe-artefact"
	| "missing-parent";

export async function prepareReadFailure(
	client: Readonly<AuthoringClient>,
	root: StoreRoot,
	published: Readonly<VersionRef>,
	state: ReadFailureState,
): Promise<VersionRef> {
	const ref = { ...published };
	const artefact = join(root.paths.artefacts, ref.artefactId);
	switch (state) {
		case "absent-artefact": {
			const id = parseIdentifier("artefact", "artefact_11800000-0000-8000-8000-000000000001");
			assert.ok(id.ok);
			ref.artefactId = id.value;
			break;
		}
		case "unpublished-artefact": {
			const created = await client.create(
				{ format: "html", title: "Unpublished", description: "", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			ref.artefactId = created.binding.artefactId;
			break;
		}
		case "unpublished-version": {
			const allocated = await root.run((scope) => allocateReference(root, referenceOperation(root), scope));
			return allocated.ref;
		}
		case "absent-version": {
			ref.version = 99;
			break;
		}
		case "lost-reservation": {
			removePublication(root, ref);
			break;
		}
		case "inconsistent-metadata":
		case "corrupt-metadata": {
			const evidence = await root.run((scope) => root.publications(scope).publishedReference(ref));
			assert.ok(evidence);
			const { operation } = evidence.publication;
			if (state === "corrupt-metadata") {
				corruptCreateRecord(root, operation);
				break;
			}
			const record = await storedRecord(root, operation);
			assert.ok(record.kind === "publish" && record.state === "committed");
			const { result } = record;
			replaceOperation(root, operation, {
				...record,
				result: { ...result, version: { ...result.version, sha256: "0".repeat(64) } },
			});
			break;
		}
		case "missing-envelope": {
			await rm(root.versionPath(ref), { recursive: true });
			break;
		}
		case "missing-envelope-intent": {
			await rm(join(root.versionPath(ref), "intent.json"));
			break;
		}
		case "unsafe-artefact": {
			await rm(artefact, { recursive: true });
			await symlink(root.paths.libraries, artefact);
			break;
		}
		case "missing-parent": {
			await rm(root.paths.artefacts, { recursive: true });
			break;
		}
	}
	return ref;
}

export function pauseVersionPage(root: StoreRoot) {
	const entered = Promise.withResolvers<Readonly<AbortSignal> | undefined>();
	const release = Promise.withResolvers<void>();
	const publications = root.publications.bind(root);
	const spy = vi.spyOn(root, "publications").mockImplementation((scope) => {
		const database = publications(scope);
		const versions = database.versions.bind(database);
		database.versions = async (...args) => {
			const page = await versions(...args);
			entered.resolve(scope.signal);
			await release.promise;
			return page;
		};
		return database;
	});
	const resume = () => {
		spy.mockRestore();
		release.resolve();
	};
	onTestFinished(resume);
	return { entered: entered.promise, resume };
}
