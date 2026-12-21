import { Buffer, isUtf8 } from "node:buffer";

import type { FileInfo, ReadSnapshot, WireFileInput, WireReadSnapshot } from "./types.ts";

type WireReadSource = Omit<ReadSnapshot, "files"> & {
	readonly files: readonly {
		readonly info: FileInfo;
		readonly data: Readonly<Uint8Array>;
	}[];
};

export function encodeWireReadSnapshot(
	snapshot: WireReadSource,
	encoding: "auto" | "base64" = "auto",
): WireReadSnapshot {
	return {
		version: structuredClone(snapshot.version),
		files: snapshot.files.map(({ info, data }) => {
			const bytes = Buffer.from(data);
			const content: WireFileInput["content"] =
				encoding === "auto" && isUtf8(bytes)
					? { kind: "utf8", text: bytes.toString("utf8") }
					: { kind: "base64", data: bytes.toString("base64") };
			return { info: structuredClone(info), content };
		}),
		truncated: snapshot.truncated,
	};
}
