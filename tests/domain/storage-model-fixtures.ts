import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { FileInfo, VersionInfo } from "../../src/api/types.ts";
import type { PublicationEvidence } from "../../src/domain/storage-model.ts";

function identifier<Kind extends "artefact" | "binding" | "generation" | "operation">(kind: Kind) {
	const result = parseIdentifier(kind, `${kind}_11111111-1111-4111-8111-111111111111`);
	if (!result.ok) {
		throw new Error("Invalid fixture identifier");
	}
	return result.value;
}

export const identity = { schemaVersion: 1, storageId: "11111111-1111-4111-8111-111111111111" };
export const operation = {
	storageId: identity.storageId,
	sessionId: "session",
	consumerId: "consumer",
	operationId: identifier("operation"),
};
export const allocation = {
	schemaVersion: 1,
	ref: { artefactId: identifier("artefact"), version: 1 },
	operation,
};
export const emptyManifest = {
	schemaVersion: 1,
	storageId: identity.storageId,
	id: identifier("artefact"),
	revision: 0,
	format: "html",
	title: "Title",
	description: "Description",
	workspaceId: "workspace",
	sessionId: "session",
	versions: [],
	publications: [],
};

export function publishedManifest() {
	return {
		...emptyManifest,
		revision: 1,
		head: { ...allocation.ref },
		versions: [
			{
				ref: { ...allocation.ref },
				title: "Title",
				versionDescription: "First publication",
				createdAt: "2026-07-01T00:00:00.000Z",
				sha256: "a".repeat(64),
				files: [{ path: "index.html", mediaType: "text/html", bytes: 10, sha256: "b".repeat(64) }] satisfies [FileInfo],
				libraryBundleId: "c".repeat(64),
			},
		] satisfies [VersionInfo],
		publications: [
			{
				operation: { ...operation },
				requestDigest: "d".repeat(64),
				ref: { ...allocation.ref },
				binding: {
					id: identifier("binding"),
					artefactId: allocation.ref.artefactId,
					generation: identifier("generation"),
					selectedVersion: { ...allocation.ref },
					feedback: { kind: "pi", sessionId: "session", bindingId: identifier("binding") },
				},
				registry: { status: "pending", recordId: "registry-record", reason: "transition" },
			},
		] satisfies [PublicationEvidence],
	};
}
