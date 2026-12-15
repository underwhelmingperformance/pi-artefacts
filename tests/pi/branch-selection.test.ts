import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { PiBranchSelection } from "../../src/pi/branch-selection.ts";
import type { PiRegistryBranch } from "../../src/pi/registry-append.ts";
import { PUBLICATION_REFERENCE_TYPE } from "../../src/pi/registry-reference.ts";
import { captureBranch } from "./active-branch-binding-projection-fixture.ts";

const root = captureBranch(SessionManager.inMemory("/workspace"));
const empty = { sessionId: root.sessionId, leafId: root.leafId, bindings: [], inheritedSources: [] };

function child(id: string, customType = "unrelated"): PiRegistryBranch {
	return { ...root, leafId: id, entries: [{ id, parentId: root.leafId, type: "custom", customType }] };
}

describe("branch selection", () => {
	it("allows a failed descendant lookup to retry without admitting clients or accepting its ancestor", () => {
		const selection = new PiBranchSelection();
		const first = selection.begin(false, root);
		selection.install(first, root, root, empty);
		const next = child("next");
		const revision = selection.begin(true, next);
		expect(selection.isCompatible(next)).toBe(true);
		expect(selection.admit(next)).toBeUndefined();
		expect(selection.install(revision, root, root, empty)).toBe("stale");
		const projection = { ...empty, leafId: next.leafId };
		expect(selection.install(revision, next, next, projection)).toBe("ready");
		expect(selection.admit(next)).toStrictEqual({ branch: next, projection });
	});

	it("keeps an earlier lookup from replacing a newly selected branch", () => {
		const selection = new PiBranchSelection();
		const old = selection.begin(false, root);
		const next = child("next");
		const revision = selection.begin(true, next);
		const projection = { ...empty, leafId: next.leafId };
		expect(selection.install(revision, next, next, projection)).toBe("ready");
		expect(selection.install(old, root, next, empty)).toBe("stale");
		expect(selection.admit(next)).toStrictEqual({ branch: next, projection });
	});

	it("waits for new registry entries but accepts ordinary conversation progress", () => {
		const selection = new PiBranchSelection();
		const revision = selection.begin(false, root);
		const published = child("published", PUBLICATION_REFERENCE_TYPE);
		expect(selection.install(revision, root, published, empty)).toBe("retry");
		expect(selection.admit(published)).toBeUndefined();
		const message = child("message");
		expect(selection.install(revision, root, message, empty)).toBe("ready");
		expect(selection.admit(message)).toStrictEqual({ branch: message, projection: empty });
	});

	it("requires a replacement to move away from an admitted descendant", () => {
		const selection = new PiBranchSelection();
		const revision = selection.begin(false, root);
		selection.install(revision, root, root, empty);
		expect(selection.admit(child("later"))).toStrictEqual({ branch: root, projection: empty });
		const sibling = child("sibling");
		const refresh = selection.begin(false, sibling);
		expect(selection.admit(root)).toBeUndefined();
		const projection = { ...empty, leafId: sibling.leafId };
		expect(selection.install(refresh, sibling, sibling, projection)).toBe("stale");
		const replacement = selection.begin(true, sibling);
		expect(selection.install(replacement, sibling, sibling, projection)).toBe("ready");
		expect(selection.admit(sibling)).toStrictEqual({ branch: sibling, projection });
	});
});
