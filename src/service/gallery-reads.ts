import type { ArtefactId, ArtefactSummary, Page, Scope, VersionInfo, VersionsInput } from "../api/types.ts";

export interface GalleryQuery {
	readonly scope: Scope;
	readonly query: string;
	readonly cursor?: string;
	readonly artefactId?: ArtefactId;
	readonly versionCursor?: string;
}

export type GalleryPage =
	| { readonly kind: "listing"; readonly catalogue: Page<ArtefactSummary> }
	| { readonly kind: "detail"; readonly artefact: ArtefactSummary; readonly versions: Page<VersionInfo> }
	| { readonly kind: "missing" };

export async function readGalleryPage(
	input: Pick<GalleryQuery, "artefactId" | "versionCursor">,
	catalogue: Page<ArtefactSummary>,
	readVersions: (input: VersionsInput) => Promise<Page<VersionInfo>>,
): Promise<GalleryPage> {
	const { artefactId, versionCursor } = input;
	if (artefactId === undefined) {
		return { kind: "listing", catalogue };
	}
	// A detail link is a selection from the checked catalogue page, not an independent lookup by ID.
	const artefact = catalogue.items.find(({ id }) => id === artefactId);
	if (artefact === undefined) {
		return { kind: "missing" };
	}
	const versions = await readVersions({
		artefactId,
		...(versionCursor === undefined ? {} : { cursor: versionCursor }),
		limit: 10,
	});
	return { kind: "detail", artefact, versions };
}
