import type { SpotlightCommand } from "./rendition-messages.ts";
import { intersect, visiblePoint } from "./review-pin-geometry.ts";
import type { Clip, Rectangle } from "./review-pin-geometry.ts";

export class Spotlight {
	readonly view: SpotlightCommand;
	readonly #layer = document.createElement("div");
	readonly #shade = document.createElement("canvas");
	readonly #targets = new Map<HTMLElement | SVGElement, string>();

	constructor(view: SpotlightCommand, targets: ReadonlyMap<string, HTMLElement | SVGElement>) {
		this.view = view;
		this.#layer.dataset["reviewSpotlight"] = "";
		this.#layer.setAttribute("aria-hidden", "true");
		this.#layer.append(this.#shade);
		for (const key of view.keys) {
			const node = targets.get(key);
			if (node) {
				this.#targets.set(node, key);
				node.dataset["reviewOption"] = "";
			}
		}
		document.body.append(this.#layer);
	}

	remove() {
		this.#layer.remove();
		for (const node of this.#targets.keys()) {
			delete node.dataset["reviewOption"];
		}
	}

	candidate(path: readonly EventTarget[]): string | undefined {
		for (const node of path) {
			if (!(node instanceof HTMLElement || node instanceof SVGElement)) {
				continue;
			}
			const key = this.#targets.get(node);
			if (key !== undefined) {
				return key;
			}
			if (node.parentElement === this.#layer) {
				return this.view.keys[Number(node.dataset["reviewCandidate"]) - 1];
			}
		}
		return undefined;
	}

	render(measure: (key: string) => Rectangle | undefined, viewport: Clip): readonly [number, number] | "outside" {
		const canvas = this.#shade;
		const { clientWidth, clientHeight } = document.documentElement;
		if (canvas.width !== clientWidth || canvas.height !== clientHeight) {
			canvas.width = clientWidth;
			canvas.height = clientHeight;
		}
		const context = canvas.getContext("2d");
		if (context) {
			context.fillStyle = getComputedStyle(canvas).color;
			context.fillRect(0, 0, canvas.width, canvas.height);
		}

		let current: readonly [number, number] | "outside" = "outside";
		const outlines = document.createDocumentFragment();
		const offsets = new Map<string, number>();
		for (const [index, key] of this.view.keys.entries()) {
			const target = measure(key);
			const box = target && intersect(target.box, target.clip);
			if (!target || !box) {
				continue;
			}
			const point = key === this.view.current ? visiblePoint(target, viewport, this.view) : undefined;
			if (point) {
				const marker = document.createElement("div");
				marker.dataset["reviewPoint"] = "";
				marker.style.left = `${point.x}px`;
				marker.style.top = `${point.y}px`;
				outlines.append(marker);
				current = [point.x, point.y];
			}
			const { left, top, right, bottom } = box;
			context?.clearRect(left, top, right - left, bottom - top);
			const outline = document.createElement("div");
			outline.dataset["reviewCandidate"] = String(index + 1);
			outline.toggleAttribute("data-current", key === this.view.current);
			outline.style.left = `${left}px`;
			outline.style.top = `${top}px`;
			outline.style.width = `${right - left}px`;
			outline.style.height = `${bottom - top}px`;
			const corner = `${Math.round(left)}:${Math.round(top)}`;
			const slot = offsets.get(corner) ?? 0;
			offsets.set(corner, slot + 1);
			const badge = document.createElement("span");
			badge.textContent = String(index + 1);
			outline.append(badge);
			outline.style.setProperty("--badge-left", `calc(${Math.max(-left, -18)}px + ${slot * 2.5}rem)`);
			outline.style.setProperty("--badge-top", `${Math.max(-top, -20)}px`);
			outlines.append(outline);
		}
		this.#layer.replaceChildren(canvas, outlines);
		return current;
	}
}
