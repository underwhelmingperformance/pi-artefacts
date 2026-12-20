import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { OFFLINE_LIBRARY_ENTRYPOINTS } from "../../src/offline-libraries/assets.ts";
import type { OfflineLibraryCatalogue } from "../../src/offline-libraries/catalogue.ts";

export function loadFixtureLibraries(): Promise<OfflineLibraryCatalogue> {
	return Promise.resolve({
		entrypoints: OFFLINE_LIBRARY_ENTRYPOINTS,
		files: new OwnedFiles(
			Object.values(OFFLINE_LIBRARY_ENTRYPOINTS).map((path) => ({
				path,
				content: { kind: "utf8", text: "/* test */" },
			})),
		),
	});
}
