import type { VersionRef } from "../api/types.ts";

export class StaticHtmlError extends Error {
	readonly code: "snapshot" | "asset" | "limit" | "invalid-input";
	constructor(code: StaticHtmlError["code"], message: string, options?: Readonly<ErrorOptions>) {
		super(message, options);
		this.code = code;
		this.name = "StaticHtmlError";
	}
}

export interface StaticHtmlLimits {
	readonly sourceBytes: number;
	readonly snapshotBytes: number;
	readonly files: number;
	readonly assetBytes: number;
	readonly imagePixels: number;
	readonly astNodes: number;
	readonly astDepth: number;
	readonly outputBytes: number;
}

export const STATIC_HTML_LIMITS: StaticHtmlLimits = Object.freeze({
	sourceBytes: 262_144,
	snapshotBytes: 16_777_216,
	files: 1024,
	assetBytes: 2_097_152,
	imagePixels: 4_194_304,
	astNodes: 10_000,
	astDepth: 64,
	outputBytes: 8_388_608,
});

export interface StaticHtmlDocument {
	readonly format: "html";
	readonly mode: "static";
	readonly capture: "source-derived";
	readonly sectionCount: number;
	readonly html: string;
	readonly bytes: number;
	readonly source: {
		readonly ref: VersionRef;
		readonly sha256: string;
		readonly libraryBundleId: string;
	};
	readonly warnings: readonly string[];
}
