import type { ArtefactId, Scope, VersionsInput } from "../api/types.ts";
import type { CatalogueMatch, CatalogueResults } from "../storage/artefact-catalogue.ts";
import type { VersionHistory } from "../storage/version-pages.ts";

export const GALLERY_PAGE_LIMIT = 20;
export const GALLERY_HISTORY_LIMIT = 10;

export type GalleryEntry = CatalogueMatch;

export interface GalleryQuery {
	readonly scope: Scope;
	readonly query: string;
	readonly search?: "metadata";
	readonly cursor?: string;
	readonly artefactId?: ArtefactId;
	readonly versionCursor?: string;
}

export function firstGalleryPage({ scope, query, search }: GalleryQuery): GalleryQuery {
	return { scope, query, ...(search === undefined ? {} : { search }) };
}

export type GalleryPage =
	| { readonly kind: "listing"; readonly catalogue: CatalogueResults }
	| { readonly kind: "detail"; readonly artefact: GalleryEntry; readonly versions: VersionHistory }
	| { readonly kind: "missing" };

export async function readGalleryPage(
	input: VersionsInput | undefined,
	catalogue: CatalogueResults,
	readVersions: (input: VersionsInput) => Promise<VersionHistory>,
): Promise<GalleryPage> {
	if (input === undefined) {
		return { kind: "listing", catalogue };
	}
	// A detail link is a selection from the checked catalogue page, not an independent lookup by ID.
	const artefact = catalogue.items.find(({ id }) => id === input.artefactId);
	if (artefact === undefined) {
		return { kind: "missing" };
	}
	const versions = await readVersions(input);
	return { kind: "detail", artefact, versions };
}
