export interface RendererResourceUrls {
	readonly mermaid: string;
	readonly chartjs: string;
	readonly d3: string;
	readonly highlight: string;
	readonly highlightLightCss: string;
	readonly highlightDarkCss: string;
	readonly katex: string;
	readonly katexCss: string;
}

export type RendererResourceName = keyof RendererResourceUrls;

export interface RequiredResource {
	readonly name: RendererResourceName;
	readonly url: string;
	readonly kind: "script" | "stylesheet";
}

export interface RenderDiagnostic {
	readonly code: "html-parse";
	readonly message: string;
	readonly line?: number;
	readonly column?: number;
}

export interface RenderResult {
	readonly html: string;
	readonly requiredResources: readonly RequiredResource[];
	readonly diagnostics: readonly RenderDiagnostic[];
	readonly omittedDiagnostics: number;
}

export interface RenderLimits {
	readonly sourceBytes: number;
	readonly titleBytes: number;
	readonly astNodes: number;
	readonly astDepth: number;
	readonly outputBytes: number;
	readonly diagnostics: number;
	readonly diagnosticBytes: number;
}

export interface RenderInput {
	readonly format: "html";
	readonly source: string | Readonly<Uint8Array>;
	readonly title: string;
	readonly resources: Readonly<Partial<RendererResourceUrls>>;
	readonly limits?: Partial<RenderLimits>;
}

export class RenderError extends Error {
	readonly reason:
		| "invalid-input"
		| "invalid-utf8"
		| "limit"
		| "unknown-resource"
		| "missing-resource"
		| "resource-placement"
		| "transform";

	constructor(reason: RenderError["reason"], message: string, options?: Readonly<ErrorOptions>) {
		super(message, options);
		this.name = "RenderError";
		this.reason = reason;
	}
}
