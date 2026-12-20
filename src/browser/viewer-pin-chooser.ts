import type { ElementPinPoint, NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import type { PinChoice } from "../domain/pin-placement.ts";
import { adjacentCandidate } from "./rendition-messages.ts";
import { decodePlacementResult } from "./viewer-earlier-pins-input.ts";
import type { EarlierCapability, EarlierPin, PlacementResult } from "./viewer-earlier-pins-input.ts";
import type { ElementPicker } from "./viewer-element-picker.ts";

interface Session {
	readonly pin: EarlierPin;
	readonly placement: string;
	readonly capability: EarlierCapability;
	readonly origin: Readonly<Pick<HTMLButtonElement, "focus">>;
	readonly view: number;
}

type Selection =
	| {
			readonly kind: "suggested";
			readonly keys: readonly string[];
			readonly current: string;
			readonly position: NormalisedElementPosition;
	  }
	| { readonly kind: "manual"; readonly point: ElementPinPoint };

type Phase =
	| { readonly kind: "choosing"; readonly selection: Selection }
	| { readonly kind: "picking" }
	| { readonly kind: "saving"; readonly controller: AbortController };

type State = { readonly kind: "idle" } | { readonly kind: "active"; readonly session: Session; readonly phase: Phase };

export interface PlacementControls {
	readonly picker: Omit<ElementPicker, "button">;
	readonly save: (
		fields: { readonly capability: string; readonly placement: string; readonly choice: string },
		signal: Readonly<AbortSignal>,
	) => Promise<unknown>;
}

function button(label: string, activate: () => void) {
	const control = document.createElement("button");
	control.type = "button";
	control.textContent = label;
	control.addEventListener("click", (event) => {
		if (event.isTrusted) {
			activate();
		}
	});
	return control;
}

export class ViewerPinChooser {
	readonly #controls: PlacementControls;
	readonly #finish: (pin: EarlierPin, result: PlacementResult) => void;
	readonly #panel = document.createElement("section");
	readonly #comment = document.createElement("p");
	readonly #status = document.createElement("strong");
	readonly #previous = button("Previous match", () => {
		this.#step(-1);
	});
	readonly #next = button("Next match", () => {
		this.#step(1);
	});
	readonly #manual = button("Pick another element", () => {
		this.#pick();
	});
	readonly #confirm = button("Confirm placement", () => {
		this.#controls.picker.confirmSpotlight(() => {
			void this.#save();
		});
	});
	readonly #cancel = button("Cancel", () => {
		this.#dismiss();
	});
	#state: State = { kind: "idle" };

	constructor(controls: PlacementControls, finish: (pin: EarlierPin, result: PlacementResult) => void) {
		this.#controls = controls;
		this.#finish = finish;
		this.#panel.id = "pin-choice";
		this.#panel.hidden = true;
		this.#panel.setAttribute("aria-label", "Place earlier pin");
		this.#comment.dir = "auto";
		this.#status.setAttribute("role", "status");
		this.#confirm.className = "confirm-pin";
		this.#panel.append(
			this.#comment,
			this.#status,
			this.#previous,
			this.#next,
			this.#manual,
			this.#confirm,
			this.#cancel,
		);
		document.querySelector("#rendition-panel")?.before(this.#panel);
		this.#panel.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && event.repeat) {
				event.preventDefault();
				return;
			}
			if (!event.isTrusted || event.altKey || event.metaKey || event.ctrlKey) {
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				this.#dismiss();
			}
			if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
				event.preventDefault();
				this.#step(event.key === "ArrowRight" ? 1 : -1);
			}
		});
	}

	get active(): boolean {
		return this.#state.kind === "active";
	}

	control(pin: EarlierPin, capability: () => EarlierCapability | undefined): HTMLButtonElement | undefined {
		const { placement, candidates } = pin;
		if (placement === undefined) {
			return undefined;
		}
		const label = pin.point ? "Move pin" : "Place pin";
		const origin = button(candidates ? "Review matches" : label, () => {
			const current = capability();
			const { picker } = this.#controls;
			if (this.active || !current || !picker.canSubmit() || !picker.visible()) {
				return;
			}
			const session = { pin, placement, capability: current, origin, view: picker.viewEpoch() };
			this.#comment.textContent = pin.comment;
			this.#panel.hidden = false;
			const [first] = candidates ?? [];
			if (candidates && first !== undefined) {
				this.#show(session, { kind: "suggested", keys: candidates, current: first, position: pin.position });
				this.#confirm.focus();
				return;
			}
			this.#beginPick(session);
		});
		origin.dataset["placePin"] = "";
		return origin;
	}

	sync(capability: EarlierCapability | undefined): void {
		const { picker } = this.#controls;
		const state = this.#state;
		if (state.kind === "idle") {
			return;
		}
		if (
			state.session.capability === capability &&
			state.phase.kind === "saving" &&
			picker.viewEpoch() !== state.session.view
		) {
			this.#dismiss();
			return;
		}
		if (state.session.capability !== capability || picker.viewEpoch() !== state.session.view || !picker.visible()) {
			this.#close();
			return;
		}
		if (state.phase.kind === "picking" && !picker.picking()) {
			this.#dismiss();
		}
	}

	picked(point: ElementPinPoint): boolean {
		const state = this.#state;
		if (state.kind === "idle") {
			return false;
		}
		if (state.phase.kind === "picking") {
			this.#show(state.session, { kind: "manual", point });
			this.#confirm.focus();
		}
		return true;
	}

	#show(session: Session, phase: Selection) {
		this.#state = { kind: "active", session, phase: { kind: "choosing", selection: phase } };
		this.#confirm.setAttribute("aria-disabled", "true");
		const { picker } = this.#controls;
		const keys = phase.kind === "suggested" ? phase.keys : [phase.point.nodeId];
		const point = phase.kind === "suggested" ? { nodeId: phase.current, position: phase.position } : phase.point;
		const label = `Target ${picker.ordinal(point)} · ${picker.label(point)}`;
		const index = keys.indexOf(point.nodeId) + 1;
		const description = phase.kind === "manual" ? label : `${index} of ${keys.length} · ${label}`;
		const hint = document.createElement("span");
		hint.textContent = " · Match out of view. Scroll to the match or pick another element.";
		hint.setAttribute("aria-hidden", "true");
		this.#status.replaceChildren(description, hint);
		this.#previous.hidden = keys.length < 2;
		this.#next.hidden = keys.length < 2;
		this.#manual.hidden = false;
		this.#confirm.hidden = false;
		picker.spotlight(
			keys,
			point,
			(nodeId) => {
				if (phase.kind === "suggested") {
					this.#show(session, { ...phase, current: nodeId });
				}
				this.#confirm.focus();
			},
			() => {
				this.#dismiss();
			},
			(visible) => {
				const state = this.#state;
				if (state.kind !== "active" || state.phase.kind !== "choosing" || state.phase.selection !== phase) {
					return;
				}
				this.#confirm.setAttribute("aria-disabled", String(!visible));
				hint.setAttribute("aria-hidden", String(visible));
			},
		);
	}

	#step(direction: number) {
		const state = this.#state;
		if (state.kind === "idle" || state.phase.kind !== "choosing" || state.phase.selection.kind !== "suggested") {
			return;
		}
		const next = adjacentCandidate(state.phase.selection, direction);
		if (next !== undefined) {
			this.#show(state.session, { ...state.phase.selection, current: next });
		}
	}

	#pick() {
		if (this.#state.kind === "active" && this.#state.phase.kind === "choosing") {
			this.#beginPick(this.#state.session);
		}
	}

	#beginPick(session: Session) {
		this.#state = { kind: "active", session, phase: { kind: "picking" } };
		this.#status.textContent = "Choose an element in the preview.";
		this.#hideChoices();
		const { picker } = this.#controls;
		picker.clearSpotlight();
		picker.start();
		if (!picker.picking()) {
			this.#dismiss();
		}
	}

	#hideChoices() {
		this.#previous.hidden = true;
		this.#next.hidden = true;
		this.#manual.hidden = true;
		this.#confirm.hidden = true;
	}

	async #save() {
		const state = this.#state;
		if (state.kind === "idle" || state.phase.kind !== "choosing") {
			return;
		}
		const {
			session,
			phase: { selection: phase },
		} = state;
		const choice: PinChoice = phase.kind === "manual" ? phase : { kind: "candidate", nodeId: phase.current };
		const controller = new AbortController();
		this.#state = { kind: "active", session, phase: { kind: "saving", controller } };
		this.#controls.picker.clearSpotlight();
		this.#status.textContent = "Saving pin…";
		this.#hideChoices();
		this.#cancel.textContent = "Dismiss";
		this.#cancel.focus();
		const raw = await this.#controls.save(
			{
				capability: session.capability,
				placement: session.placement,
				choice: JSON.stringify(choice),
			},
			controller.signal,
		);
		if (controller.signal.aborted) {
			return;
		}
		const result = decodePlacementResult(raw, this.#controls.picker.validPoint);
		this.#complete(session, result);
	}

	#complete(session: Session, result: PlacementResult) {
		const restore = document.hasFocus() && this.#panel.contains(document.activeElement);
		this.#close();
		this.#finish(session.pin, result);
		if (restore) {
			const locate = document.querySelector<HTMLButtonElement>(`#pin-${session.pin.annotationId} [data-locate]`);
			const fallback = document.querySelector<HTMLElement>("#earlier-pins-pager");
			(locate ?? fallback)?.focus();
		}
	}

	#dismiss() {
		const state = this.#state;
		if (state.kind === "idle") {
			return;
		}
		if (state.phase.kind === "saving") {
			this.#complete(state.session, { kind: "unverified" });
			return;
		}
		this.#close();
		state.session.origin.focus();
	}

	#close() {
		if (this.#state.kind === "active" && this.#state.phase.kind === "saving") {
			this.#state.phase.controller.abort();
		}
		this.#state = { kind: "idle" };
		this.#controls.picker.stop();
		this.#controls.picker.clearSpotlight();
		this.#panel.hidden = true;
		this.#comment.textContent = "";
		this.#status.textContent = "";
		this.#cancel.textContent = "Cancel";
	}
}
