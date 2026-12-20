import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { join } from "node:path";

import pMap from "p-map";
import type { ReadonlyDeep } from "type-fest";

import type { CheckReport, ImageMetadata, ToolCheckReport } from "../api/types.ts";
import type { RetainResource } from "../service/preview-checks.ts";
import { CheckResources } from "./check-preview.ts";

interface SavedCheckImages {
	readonly report: ToolCheckReport;
	readonly close: () => Promise<void>;
}

export async function saveCheckImages(
	report: ReadonlyDeep<CheckReport>,
	temporaryRoot: string,
	retain?: RetainResource,
): Promise<SavedCheckImages> {
	if (report.status === "unavailable") {
		return { report, close: () => Promise.resolve() };
	}
	if (report.shots.length === 0) {
		return { report: { ...report, shots: [] }, close: () => Promise.resolve() };
	}

	await using resources = new CheckResources(retain);
	const directory = await mkdtempDisposable(join(temporaryRoot, "pi-artefacts-check-"));
	resources.add({ close: () => directory.remove() });
	const shots = await pMap(
		report.shots,
		async ({ viewport, scheme, png }, index) => {
			const path = join(directory.path, `${index + 1}.png`);
			const data = Buffer.from(png);
			await writeFile(path, data, { flag: "wx", mode: 0o600 });
			const image: ImageMetadata & { readonly path: string } = {
				path,
				mediaType: "image/png",
				bytes: data.byteLength,
				sha256: createHash("sha256").update(data).digest("hex"),
			};
			return { viewport, scheme, image };
		},
		{ concurrency: 1 },
	);
	return { report: { ...report, shots }, close: resources.transfer() };
}
