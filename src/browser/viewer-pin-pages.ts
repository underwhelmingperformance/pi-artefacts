import type { ElementPinPoint } from "../domain/annotation-resolution.ts";
import type { ElementPicker, Placement, RestoreFocus } from "./viewer-element-picker.ts";

type Page = "selected" | "earlier";

export class ViewerPinPages {
	readonly #picker: Pick<ElementPicker, "label" | "setPins" | "validPoint">;
	readonly #sync: (locate: Readonly<Pick<HTMLButtonElement, "toggleAttribute">>) => void;
	readonly #reveal: () => HTMLElement;
	#highlighted: ReadonlyMap<string, ElementPinPoint> = new Map();
	readonly #pages: Record<Page, readonly Placement[]> = { selected: [], earlier: [] };

	constructor(
		picker: Pick<ElementPicker, "label" | "setPins" | "validPoint">,
		sync: (locate: Readonly<Pick<HTMLButtonElement, "toggleAttribute">>) => void,
		reveal: () => HTMLElement,
	) {
		this.#picker = picker;
		this.#sync = sync;
		this.#reveal = reveal;
	}

	accepts(point: ElementPinPoint): boolean {
		return this.#picker.validPoint(point);
	}

	control(
		item: Readonly<Pick<HTMLLIElement, "append" | "setAttribute">>,
		annotationId: string,
		point: ElementPinPoint,
	): Placement {
		const itemId = `pin-${annotationId}`;
		item.setAttribute("id", itemId);
		const locate = document.createElement("button");
		locate.type = "button";
		locate.dataset["locate"] = "";
		this.#sync(locate);
		locate.textContent = `Locate ${this.#picker.label(point)}`;
		item.append(locate);
		return { annotationId, point, locate, itemId };
	}

	replace(page: Page, pins: readonly Placement[], render: () => void): void {
		if (page === "earlier" && pins.length === 0 && this.#pages.earlier.length === 0) {
			render();
			return;
		}
		this.#pages[page] = pins;
		const placements = [...this.#pages.selected, ...this.#pages.earlier];
		const showRows = () => {
			render();
			this.#highlight(
				placements,
				placements.filter(({ itemId, point }) => {
					const previous = this.#highlighted.get(itemId);
					return (
						previous?.nodeId === point.nodeId &&
						previous.position.x === point.position.x &&
						previous.position.y === point.position.y
					);
				}),
			);
		};
		this.#picker.setPins(placements, showRows, (locates) => {
			this.#highlight(
				placements,
				placements.filter(({ locate }) => locates.includes(locate)),
			);
			const summary = this.#reveal();
			const [locate] = locates;
			(locate && !locate.disabled && locate.hidden === false ? locate : summary).focus();
		});
	}

	#highlight(placements: readonly Placement[], group: readonly Placement[]): void {
		this.#highlighted = new Map(group.length > 1 ? group.map(({ itemId, point }) => [itemId, point]) : []);
		for (const { itemId } of placements) {
			document.querySelector(`#${itemId}`)?.toggleAttribute("data-marker-group", this.#highlighted.has(itemId));
		}
	}

	clear(render: () => void, restoreFocus: RestoreFocus): void {
		this.#highlighted = new Map();
		this.#pages.selected = [];
		this.#pages.earlier = [];
		this.#picker.setPins([], render, undefined, restoreFocus);
	}
}
