export interface RenderExport {
	(format: "png" | "pdf", html: string, signal: Readonly<AbortSignal>): Promise<Uint8Array>;
	readonly close?: () => Promise<void>;
}

export class ExportRenderError extends Error {
	override readonly name: string = "ExportRenderError";
}

export class ExportSizeError extends ExportRenderError {
	override readonly name = "ExportSizeError";
}
