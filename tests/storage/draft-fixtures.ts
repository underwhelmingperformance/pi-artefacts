import type { DraftSnapshot } from "../../src/api/types.ts";
import { draftIdentifier } from "../../src/domain/draft.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { binding } from "../domain/storage-model-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

export const draftOwner = {
	artefactId: binding.artefactId,
	bindingId: binding.id,
	generation: binding.generation,
	sessionId: "session",
	workspaceId: "workspace",
};

export const draftId = draftIdentifier("draft", "draft_11111111-1111-4111-8111-111111111111");

export const draftAccess = { id: draftId, owner: draftOwner };

export function withDraft(use: (root: StoreRoot, draft: DraftSnapshot) => Promise<void>): Promise<void> {
	return withReferenceStore(async (root) => {
		const draft = await root.run((scope) => new Drafts(root).create({ ...draftAccess, format: "html" }, scope));
		await use(root, draft);
	});
}
