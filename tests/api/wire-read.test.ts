import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { parseVersionRef } from "../../src/api/identifiers.ts";
import type { FileInfo, ReadSnapshot, WireFileInput, WireReadSnapshot } from "../../src/api/types.ts";
import { decodeWireFiles } from "../../src/api/wire-files.ts";
import { encodeWireReadSnapshot } from "../../src/api/wire-read.ts";
import { parseCaptureInventory } from "../../src/domain/capture-inventory.ts";

function readSnapshot(data: Readonly<Uint8Array>): ReadSnapshot {
	const ref = parseVersionRef({ artefactId: "artefact_8a752bc2-d945-4d23-a098-d4f000793cde", version: 1 });
	if (!ref.ok) {
		throw new Error("Invalid read fixture version reference");
	}
	const info: FileInfo = {
		path: "asset.bin",
		mediaType: "application/octet-stream",
		bytes: data.byteLength,
		sha256: createHash("sha256").update(data).digest("hex"),
	};
	return {
		version: {
			ref: ref.value,
			title: "Local report",
			versionDescription: "First publication",
			createdAt: "2026-01-01T00:00:00Z",
			sha256: parseCaptureInventory([{ path: info.path, bytes: info.bytes, sha256: info.sha256 }]).digest,
			files: [info],
			libraryBundleId: "a".repeat(64),
		},
		files: [{ info, data: new Uint8Array(data) }],
		truncated: false,
	};
}

function expectedWire(
	snapshot: Parameters<typeof encodeWireReadSnapshot>[0],
	content: WireFileInput["content"],
): WireReadSnapshot {
	return {
		version: structuredClone(snapshot.version),
		files: snapshot.files.map(({ info }) => ({ info: structuredClone(info), content })),
		truncated: snapshot.truncated,
	};
}

describe(encodeWireReadSnapshot, () => {
	it.each([
		{ bytes: [], content: { kind: "utf8", text: "" } },
		{ bytes: [104, 101, 108, 108, 111], content: { kind: "utf8", text: "hello" } },
		{ bytes: [97, 13, 10, 0], content: { kind: "utf8", text: "a\r\n\0" } },
		{ bytes: [239, 187, 191, 97], content: { kind: "utf8", text: "\uFEFFa" } },
		{ bytes: [240, 159, 154, 128], content: { kind: "utf8", text: "🚀" } },
		{ bytes: [255, 0, 10], content: { kind: "base64", data: "/wAK" } },
		{ bytes: [192, 175], content: { kind: "base64", data: "wK8=" } },
		{ bytes: [237, 160, 128], content: { kind: "base64", data: "7aCA" } },
		{ bytes: [226, 130], content: { kind: "base64", data: "4oI=" } },
	] as const)("encodes complete byte content without loss (%#)", ({ bytes, content }) => {
		const snapshot = readSnapshot(new Uint8Array(bytes));
		const encoded = encodeWireReadSnapshot(snapshot);
		expect(encoded).toStrictEqual(expectedWire(snapshot, content));
		const decoded = decodeWireFiles(
			encoded.files.map(({ info, content: encodedContent }) => ({
				path: info.path,
				content: encodedContent,
			})),
		);
		expect(decoded.readFiles()).toStrictEqual(
			snapshot.files.map(({ info, data }) => ({
				info: { path: info.path, bytes: info.bytes, sha256: info.sha256 },
				data,
			})),
		);
	});

	it("returns raw bytes as base64 when requested even for valid text", () => {
		const snapshot = readSnapshot(new TextEncoder().encode("hello"));
		expect(encodeWireReadSnapshot(snapshot, "base64")).toStrictEqual(
			expectedWire(snapshot, { kind: "base64", data: "aGVsbG8=" }),
		);
	});

	it("detaches transport metadata and content from the verified read", () => {
		const snapshot = readSnapshot(new TextEncoder().encode("hello"));
		const original = structuredClone(snapshot);
		const expected = expectedWire(snapshot, { kind: "utf8", text: "hello" });
		const encoded = encodeWireReadSnapshot(snapshot);
		expect(snapshot).toStrictEqual(original);
		Object.assign(snapshot.version, { title: "Changed source" });
		for (const { info, data } of snapshot.files) {
			Object.assign(info, { path: "changed.bin" });
			data.fill(0);
		}
		expect(encoded).toStrictEqual(expected);
		const changedSource = structuredClone(snapshot);
		Object.assign(encoded.version.ref, { version: 2 });
		for (const { info } of encoded.files) {
			Object.assign(info, { path: "changed-output.bin" });
		}
		expect(snapshot).toStrictEqual(changedSource);
	});

	it.each([false, true])("preserves explicit omitted content and truncated=%s", (truncated) => {
		const snapshot = { ...readSnapshot(new Uint8Array([255])), files: [], truncated };
		expect(encodeWireReadSnapshot(snapshot)).toStrictEqual({
			version: snapshot.version,
			files: [],
			truncated,
		});
	});
});
