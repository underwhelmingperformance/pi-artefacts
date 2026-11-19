import assert from "node:assert/strict";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { VersionRef } from "../../src/api/types.ts";
import { decodeAllocationClaim, decodeArtefactManifest } from "../../src/domain/storage-model.ts";
import type { AuthoringClient } from "../../src/pi/authoring-runtime.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";

export const absentReadTargets = [
	"absent-artefact",
	"unpublished-artefact",
	"unpublished-version",
	"absent-version",
] as const;
export const invalidReadEvidence = ["lost-manifest", "inconsistent-metadata", "corrupt-metadata"] as const;

type ReadFailureState =
	| (typeof absentReadTargets)[number]
	| (typeof invalidReadEvidence)[number]
	| "missing-envelope"
	| "missing-claim"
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
		case "unpublished-artefact":
		case "unpublished-version": {
			const created = await client.create(
				{ format: "html", title: "Unpublished", description: "", feedback: "pi" },
				{ operationId: newOperationId() },
			);
			ref.artefactId = created.binding.artefactId;
			if (state === "unpublished-version") {
				const evidence = await readFile(root.allocationPath(published), "utf8");
				const claim = decodeAllocationClaim(JSON.parse(evidence), root.identity.storageId, published);
				const allocated = await root.run((scope) =>
					new VersionAllocations(root).allocate(
						ref.artefactId,
						{ ...claim.operation, operationId: newOperationId() },
						scope,
					),
				);
				ref.version = allocated.ref.version;
			}
			break;
		}
		case "absent-version": {
			ref.version = 99;
			break;
		}
		case "lost-manifest": {
			await rm(join(artefact, "manifest.json"));
			break;
		}
		case "inconsistent-metadata":
		case "corrupt-metadata": {
			const path = join(artefact, "manifest.json");
			const manifest = decodeArtefactManifest(
				JSON.parse(await readFile(path, "utf8")),
				root.identity.storageId,
				ref.artefactId,
			);
			await writeFile(path, state === "corrupt-metadata" ? "{" : JSON.stringify({ ...manifest, publications: [] }));
			break;
		}
		case "missing-envelope": {
			await rm(root.versionPath(ref), { recursive: true });
			break;
		}
		case "missing-claim": {
			await rm(root.allocationPath(ref));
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
