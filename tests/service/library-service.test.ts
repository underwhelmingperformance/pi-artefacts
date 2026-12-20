import { describe, expect, it } from "vitest";

import { AuthoringService } from "../../src/service/authoring-service.ts";
import { publicationInput } from "../storage/publication-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "../storage/retained-reference-fixtures.ts";

describe("library service", () => {
	it("shows version history only when the selected artefact matches the gallery search", async () => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root, "<p>Needle</p>");
			const { initialArtefact } = publicationInput();
			const { artefactId } = version.ref;
			const service = new AuthoringService(root);
			const context = {
				sessionId: initialArtefact.sessionId,
				workspaceId: initialArtefact.workspaceId,
				signal: new AbortController().signal,
			};
			const detail = (query: string) => service.readGallery(context, { scope: "session", artefactId, query });
			expect([await detail("needle"), await detail("missing")]).toStrictEqual([
				{
					kind: "detail",
					artefact: { ...initialArtefact, id: artefactId, head: version.ref, versionCount: 1 },
					versions: { items: [version] },
				},
				{ kind: "missing" },
			]);
		});
	});
});
