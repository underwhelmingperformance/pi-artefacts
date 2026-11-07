import { RenderError } from "./types.ts";
import type { RendererResourceName, RendererResourceUrls, RequiredResource } from "./types.ts";

const resourceKinds = {
	mermaid: "script",
	chartjs: "script",
	d3: "script",
	highlight: "script",
	highlightLightCss: "stylesheet",
	highlightDarkCss: "stylesheet",
	katex: "script",
	katexCss: "stylesheet",
} as const satisfies Record<RendererResourceName, RequiredResource["kind"]>;

export function isResourceName(value: string): value is RendererResourceName {
	return Object.hasOwn(resourceKinds, value);
}

export class RenderResources {
	readonly #urls: Readonly<Partial<RendererResourceUrls>>;
	readonly #required = new Map<RendererResourceName, RequiredResource>();

	constructor(urls: Readonly<Partial<RendererResourceUrls>>) {
		this.#urls = urls;
	}

	require(name: string): RequiredResource {
		if (!isResourceName(name)) {
			throw new RenderError("unknown-resource", `Unknown renderer resource: ${name.slice(0, 128)}`);
		}
		const url = this.#urls[name];
		if (typeof url !== "string" || url.length === 0) {
			throw new RenderError("missing-resource", `Renderer resource is unavailable: ${name}`);
		}
		// The serving layer owns locality and network policy; executable URL schemes are never resource locations.
		if (url.length > 4096) {
			throw new RenderError("invalid-input", `Invalid renderer resource URL: ${name}`);
		}
		const parsed = URL.parse(url, "https://renderer.invalid/");
		if (parsed === null || !["http:", "https:"].includes(parsed.protocol)) {
			throw new RenderError("invalid-input", `Invalid renderer resource URL: ${name}`);
		}
		const resource: RequiredResource = { name, url, kind: resourceKinds[name] };
		this.#required.set(name, resource);
		return resource;
	}

	get required(): readonly RequiredResource[] {
		return [...this.#required.values()];
	}
}
