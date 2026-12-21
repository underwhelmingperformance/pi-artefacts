import { promisify } from "node:util";
import { crc32, inflate } from "node:zlib";

import { StaticHtmlError } from "./static-html-types.ts";

const inflatePng = promisify(inflate);
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function decodePng(compressed: Readonly<Uint8Array>, maximum: number): Promise<Buffer> {
	try {
		return await inflatePng(compressed, { maxOutputLength: maximum });
	} catch (error) {
		throw new StaticHtmlError("asset", "Invalid local PNG compressed image", { cause: error });
	}
}

/**
 * Decode non-interlaced 8-bit RGB/RGBA PNGs without ancillary chunks.
 * Each image consumes its pixel budget when inflation starts, even if a scanline is invalid.
 */
export function createPngDecoder(limit: number) {
	let remaining = limit;
	return (data: Readonly<Uint8Array>) =>
		staticPng(data, remaining, (pixels) => {
			remaining -= pixels;
		});
}

async function staticPng(
	data: Readonly<Uint8Array>,
	pixels: number,
	charge: (pixels: number) => void,
): Promise<{ readonly data: Uint8Array; readonly metadataOmitted: boolean } | undefined> {
	const bytes = Buffer.from(data);
	if (!bytes.subarray(0, 8).equals(SIGNATURE)) {
		throw new StaticHtmlError("asset", "Invalid local PNG signature");
	}
	const retained: Buffer[] = [SIGNATURE];
	const compressed: Buffer[] = [];
	let offset = 8;
	let width = 0;
	let height = 0;
	let channels = 0;
	let ended = false;
	let dataEnded = false;
	let supported = true;
	let metadataOmitted = false;
	while (offset < bytes.length) {
		if (bytes.length - offset < 12) {
			throw new StaticHtmlError("asset", "Incomplete local PNG chunk");
		}
		const length = bytes.readUInt32BE(offset);
		const end = offset + length + 12;
		if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) {
			throw new StaticHtmlError("asset", "Invalid local PNG chunk evidence");
		}
		const kind = bytes.toString("latin1", offset + 4, offset + 8);
		if (!/^[A-Za-z]{4}$/u.test(kind)) {
			throw new StaticHtmlError("asset", "Invalid local PNG chunk type");
		}
		const payload = bytes.subarray(offset + 8, end - 4);
		if (offset === 8 && kind !== "IHDR") {
			throw new StaticHtmlError("asset", "Local PNG has no initial header");
		}
		switch (kind) {
			case "IHDR": {
				if (offset !== 8 || length !== 13) {
					throw new StaticHtmlError("asset", "Invalid local PNG header");
				}
				width = payload.readUInt32BE(0);
				height = payload.readUInt32BE(4);
				if (width === 0 || height === 0 || width > 2_147_483_647 || height > 2_147_483_647) {
					throw new StaticHtmlError("asset", "Invalid local PNG dimensions");
				}
				if (width * height > pixels) {
					throw new StaticHtmlError("limit", "Local PNG exceeds the decoded pixel limit");
				}
				const depths = new Map<number, readonly number[]>([
					[0, [1, 2, 4, 8, 16]],
					[2, [8, 16]],
					[3, [1, 2, 4, 8]],
					[4, [8, 16]],
					[6, [8, 16]],
				]);
				if (depths.get(payload[9]!)?.includes(payload[8]!) !== true || payload[12]! > 1) {
					throw new StaticHtmlError("asset", "Invalid local PNG colour or interlace format");
				}
				supported = payload[8] === 8 && (payload[9] === 2 || payload[9] === 6) && payload[12] === 0;
				if (payload[10] !== 0 || payload[11] !== 0) {
					throw new StaticHtmlError("asset", "Invalid local PNG compression or filter method");
				}
				channels = payload[9] === 2 ? 3 : 4;
				retained.push(bytes.subarray(offset, end));
				break;
			}
			case "IDAT": {
				if (dataEnded) {
					throw new StaticHtmlError("asset", "Non-contiguous local PNG image data");
				}
				compressed.push(payload);
				retained.push(bytes.subarray(offset, end));
				break;
			}
			case "IEND": {
				if (length !== 0 || compressed.length === 0 || end !== bytes.length) {
					throw new StaticHtmlError("asset", "Invalid local PNG ending");
				}
				ended = true;
				retained.push(bytes.subarray(offset, end));
				break;
			}
			default: {
				metadataOmitted = true;
				// Unknown critical chunks and transparency/animation need a different representation.
				if ((bytes[offset + 4]! & 32) === 0 || ["tRNS", "acTL"].includes(kind)) {
					supported = false;
				}
				if (compressed.length > 0) {
					dataEnded = true;
				}
			}
		}
		offset = end;
	}
	if (!ended) {
		throw new StaticHtmlError("asset", "Incomplete local PNG");
	}
	if (!supported) {
		return undefined;
	}
	const rowBytes = width * channels + 1;
	charge(width * height);
	const decoded = await decodePng(Buffer.concat(compressed), rowBytes * height);
	if (decoded.length !== rowBytes * height) {
		throw new StaticHtmlError("asset", "Invalid local PNG scanline length");
	}
	for (let row = 0; row < height; row += 1) {
		if (decoded[row * rowBytes]! > 4) {
			throw new StaticHtmlError("asset", "Invalid local PNG scanline filter");
		}
	}
	return { data: Buffer.concat(retained), metadataOmitted };
}
