import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { decodePublicationRecord, ownPublication } from "../../src/domain/publication.ts";
import type { PublicationRecord } from "../../src/domain/publication.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { Publications } from "../../src/storage/publications.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function reportRename(mode: string): void {
	if (mode === "reported-failure") {
		throw new Error("Committed rename reported failure");
	}
}

describe("publication canonical commitment records", () => {
	it.each(["commit", "reported-failure"] as const)(
		"retains the proven canonical identity across %s and replay",
		async (mode) => {
			await withReferenceStore(async (root) => {
				const input = publicationInput();
				const protocol = new PublicationProtocol();
				const observed: PublicationRecord[] = [];
				const publisher = new Publications(
					root,
					{
						eligible: (candidate) => protocol.eligible(candidate),
						validate: (origin) => protocol.validate(origin),
						consume: (origin, result) => {
							protocol.consume(origin, result);
						},
						committed: (record) => {
							observed.push(record);
						},
					},
					{
						rename: (from, to) => {
							nodeAtomicMetadataIo.rename(from, to);
							reportRename(mode);
						},
					},
				);
				const result = await root.run((scope) => publisher.publish(input, scope));
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
				const canonical = decodePublicationRecord(raw, owned.operation, root.modelLimits);
				expect(observed.length).toBeGreaterThan(0);
				expect(observed).toStrictEqual(observed.map(() => canonical));
				observed.length = 0;
				protocol.anchor = "later-anchor";
				const replay = await root.run((scope) =>
					publisher.publish({ ...input, origin: { ...input.origin, anchorEntryId: "later-anchor" } }, scope),
				);
				expect({ replay, observed }).toStrictEqual({ replay: result, observed: [canonical] });
			});
		},
	);
});
