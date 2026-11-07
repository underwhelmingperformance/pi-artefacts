import { Buffer } from "node:buffer";

import { InputValidationError } from "../src/domain/input-errors.ts";

/** Preserve the shipped TrueType copyright, licence and reserved-name records verbatim. */
export function trueTypeNotices(bytes: Readonly<Uint8Array>): readonly string[] {
	const data = Buffer.from(bytes);
	const records = new Set<string>();
	const names = new Set<number>();
	for (let index = 0; index < data.readUInt16BE(4); index += 1) {
		const table = 12 + index * 16;
		if (data.toString("ascii", table, table + 4) !== "name") {
			continue;
		}
		const start = data.readUInt32BE(table + 8);
		const strings = start + data.readUInt16BE(start + 4);
		for (let record = 0; record < data.readUInt16BE(start + 2); record += 1) {
			const entry = start + 6 + record * 12;
			const platform = data.readUInt16BE(entry);
			const name = data.readUInt16BE(entry + 6);
			if (![0, 13, 14].includes(name) || platform !== 3) {
				continue;
			}
			const offset = strings + data.readUInt16BE(entry + 10);
			const length = data.readUInt16BE(entry + 8);
			if (offset + length > data.byteLength || length % 2 !== 0) {
				throw new InputValidationError("Invalid TrueType name record.");
			}
			names.add(name);
			records.add(
				Buffer.from(data.subarray(offset, offset + length))
					.swap16()
					.toString("utf16le"),
			);
		}
	}
	if (
		![0, 13, 14].every((name) => names.has(name)) ||
		![...records].some(
			(record) => record.includes("SIL Open Font License, Version 1.1") && record.includes("Reserved Font Name"),
		)
	) {
		throw new InputValidationError("Shipped KaTeX font is missing its OFL licence record.");
	}
	return [...records].toSorted();
}
