import { describe, expect, it } from "vitest";

import { decodePublicationRecord, ownPublication } from "../../src/domain/publication.ts";
import type { PublicationRecord } from "../../src/domain/publication.ts";
import { Publications } from "../../src/storage/publications.ts";
import { storedRecord } from "../service/binding-operation-read-fixtures.ts";
import { observePublications } from "./publication-evidence.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function reportCommit(mode: string): void {
	if (mode === "reported-failure") {
		throw new Error("Commit acknowledgement failed");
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
				observePublications(root, {
					afterCommit: () => {
						reportCommit(mode);
					},
				});
				const publisher = new Publications(root, {
					eligible: (candidate) => protocol.eligible(candidate),
					validate: (origin) => protocol.validate(origin),
					consume: (origin, result) => {
						protocol.consume(origin, result);
					},
					committed: (record) => {
						observed.push(record);
					},
				});
				const result = await root.run((scope) => publisher.publish(input, scope));
				const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
				const raw = await storedRecord(root, owned.operation);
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
