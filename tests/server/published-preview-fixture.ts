import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { parseVersionRef } from "../../src/api/identifiers.ts";
import type { ReadSnapshot } from "../../src/api/types.ts";

export function sourceFragmentUrl(viewerUrl: string): string {
	return viewerUrl.replace("/viewer", "/source");
}

export function publishedPreviewFixture(
	source: string | Readonly<Uint8Array>,
	assets: readonly {
		readonly path: string;
		readonly mediaType: string;
		readonly data: string | Readonly<Uint8Array>;
	}[] = [],
): ReadSnapshot {
	const ref = parseVersionRef({ artefactId: "artefact_00000000-0000-4000-8000-000000000001", version: 1 });
	if (!ref.ok) {
		throw new Error("Invalid fixture identity");
	}
	const data = new Uint8Array(typeof source === "string" ? Buffer.from(source) : source);
	const sha256 = createHash("sha256").update(data).digest("hex");
	const info = { path: "index.html", mediaType: "text/html", bytes: data.byteLength, sha256 };
	const files = [
		{ info: { ...info }, data },
		...assets.map((asset) => {
			const bytes = new Uint8Array(typeof asset.data === "string" ? Buffer.from(asset.data) : asset.data);
			return {
				info: {
					path: asset.path,
					mediaType: asset.mediaType,
					bytes: bytes.byteLength,
					sha256: createHash("sha256").update(bytes).digest("hex"),
				},
				data: bytes,
			};
		}),
	];
	return {
		version: {
			ref: ref.value,
			title: "Published source",
			versionDescription: "Exact immutable version",
			createdAt: "2026-01-01T00:00:00.000Z",
			sha256,
			files: files.map((file) => ({ ...file.info })),
			libraryBundleId: "a".repeat(64),
		},
		files,
		truncated: false,
	};
}
