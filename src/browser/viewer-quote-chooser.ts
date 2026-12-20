import type { ViewerCommentInput } from "../protocol/viewer-comments.ts";
import { placementButton } from "./viewer-dom.ts";
import { decodeQuoteMatch, decodeQuotePlacement } from "./viewer-earlier-pins-input.ts";
import type { EarlierCapability, EarlierQuote, QuotePlacementResult } from "./viewer-earlier-pins-input.ts";
import type { ElementPicker } from "./viewer-element-picker.ts";
import type { SelectedText } from "./viewer-quote.ts";

type Save = Extract<ViewerCommentInput, { readonly action: "place-quote" }>;
export type QuoteRequest =
	| Extract<ViewerCommentInput, { readonly action: "quote-match" }>
	| (Omit<Save, "range" | "digest"> & { readonly range: SelectedText });

export interface QuoteControls {
	readonly picker: Pick<
		ElementPicker,
		"canSubmit" | "viewEpoch" | "revealQuote" | "compareQuote" | "selectQuote" | "confirmQuote" | "clearQuote"
	>;
	readonly quote: (fields: QuoteRequest, signal: Readonly<AbortSignal>) => Promise<unknown>;
}

interface Session {
	readonly quote: EarlierQuote;
	readonly placement: string;
	readonly capability: EarlierCapability;
	readonly origin: Readonly<Pick<HTMLButtonElement, "focus" | "isConnected">>;
	readonly view: number;
}

type Choice =
	| { readonly source: "candidate"; readonly index: number; readonly range: SelectedText }
	| { readonly source: "manual"; readonly range: SelectedText };

type Phase =
	| { readonly kind: "loading"; readonly index: number; readonly controller: Pick<AbortController, "abort"> }
	| { readonly kind: "match-unavailable"; readonly index: number }
	| { readonly kind: "selecting" }
	| { readonly kind: "previewing" | "ready"; readonly choice: Choice }
	| { readonly kind: "saving"; readonly controller: Pick<AbortController, "abort"> };

type State = { readonly kind: "idle" } | { readonly kind: "active"; readonly session: Session; readonly phase: Phase };

export class ViewerQuoteChooser {
	readonly #controls: QuoteControls;
	readonly #finish: (quote: EarlierQuote, result: QuotePlacementResult) => void;
	readonly #panel = document.createElement("section");
	readonly #comment = document.createElement("p");
	readonly #passage = document.createElement("blockquote");
	readonly #status = document.createElement("strong");
	readonly #previous = placementButton("Previous match", () => {
		this.#step(-1);
	});
	readonly #next = placementButton("Next match", () => {
		this.#step(1);
	});
	readonly #manual = placementButton("Choose passage", () => {
		if (this.#state.kind === "active" && this.#state.phase.kind !== "saving") {
			this.#select(this.#state.session);
		}
	});
	readonly #confirm = placementButton("Confirm placement", () => {
		if (this.#state.kind === "active" && this.#state.phase.kind === "ready") {
			this.#controls.picker.confirmQuote(() => {
				void this.#save();
			});
		}
	});
	readonly #cancel = placementButton("Cancel", () => {
		this.#dismiss();
	});
	#state: State = { kind: "idle" };

	constructor(controls: QuoteControls, finish: (quote: EarlierQuote, result: QuotePlacementResult) => void) {
		this.#controls = controls;
		this.#finish = finish;
		this.#panel.id = "quote-choice";
		this.#panel.hidden = true;
		this.#panel.setAttribute("aria-label", "Place earlier quote");
		this.#comment.dir = "auto";
		this.#passage.dir = "auto";
		this.#status.setAttribute("role", "status");
		this.#confirm.className = "confirm-pin";
		this.#panel.append(
			this.#comment,
			this.#passage,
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
			if (event.key === "Escape" || event.key === "ArrowLeft" || event.key === "ArrowRight") {
				event.preventDefault();
				this.#key(event.key);
			}
		});
	}

	readonly #key = (key: "Escape" | "ArrowLeft" | "ArrowRight") => {
		if (key === "Escape") {
			this.#dismiss();
			return;
		}
		this.#step(key === "ArrowRight" ? 1 : -1);
	};

	control(quote: EarlierQuote, admitted: () => EarlierCapability | undefined): HTMLButtonElement | undefined {
		const { placement, match } = quote;
		if (placement === undefined) {
			return undefined;
		}
		const label = match.kind === "ambiguous" ? "Review matches" : "Choose passage";
		const origin = placementButton(label, () => {
			const capability = admitted();
			const { picker } = this.#controls;
			if (this.#state.kind !== "idle" || !capability || !picker.canSubmit() || !origin.isConnected) {
				return;
			}
			const session = { quote, placement, capability, origin, view: picker.viewEpoch() };
			this.#comment.textContent = quote.comment;
			this.#panel.hidden = false;
			if (match.kind === "ambiguous") {
				void this.#load(session, 0);
				this.#confirm.focus();
				return;
			}
			this.#select(session);
		});
		origin.dataset["placeQuote"] = "";
		return origin;
	}

	sync(capability: EarlierCapability | undefined): void {
		if (this.#state.kind === "idle") {
			return;
		}
		const { session, phase } = this.#state;
		if (session.capability !== capability || !session.origin.isConnected) {
			this.#close();
			return;
		}
		const { picker } = this.#controls;
		if (picker.viewEpoch() === session.view && picker.canSubmit()) {
			return;
		}
		if (phase.kind === "saving") {
			this.#dismiss();
			return;
		}
		this.#close();
	}

	#step(direction: 1 | -1) {
		const state = this.#state;
		if (state.kind === "idle") {
			return;
		}
		const { phase, session } = state;
		if (session.quote.match.kind !== "ambiguous") {
			return;
		}
		const { count } = session.quote.match;
		const current = "choice" in phase ? phase.choice : phase;
		if (!("index" in current)) {
			return;
		}
		const index = (current.index + direction + count) % count;
		if (phase.kind === "loading") {
			this.#state = { ...state, phase: { ...phase, index } };
			return;
		}
		void this.#load(session, index);
	}

	#present(session: Session, phase: Phase, status: string) {
		this.#abort();
		this.#state = { kind: "active", session, phase };
		const choice = "choice" in phase ? phase.choice : undefined;
		const matches = "index" in phase || choice?.source === "candidate";
		this.#previous.hidden = !matches;
		this.#next.hidden = !matches;
		this.#manual.hidden = phase.kind === "selecting" || phase.kind === "saving";
		this.#confirm.hidden = this.#manual.hidden;
		this.#confirm.setAttribute("aria-disabled", "true");
		this.#cancel.textContent = phase.kind === "saving" ? "Dismiss" : "Cancel";
		this.#status.textContent = status;
		this.#passage.textContent = choice?.range.exact ?? session.quote.exact;
	}

	async #load(session: Session, index: number) {
		const controller = new AbortController();
		this.#present(session, { kind: "loading", index, controller }, "Reading match…");
		this.#controls.picker.compareQuote(this.#key);
		const { capability, placement } = session;
		const raw = await this.#controls.quote({ action: "quote-match", capability, placement, index }, controller.signal);
		const current = this.#state;
		if (current.kind !== "active" || current.phase.kind !== "loading" || current.phase.controller !== controller) {
			return;
		}
		const result = decodeQuoteMatch(raw, index, session.quote.exact);
		if (result.kind === "unverified") {
			this.#present(
				session,
				{ kind: "match-unavailable", index },
				"Could not load this match. Try another match or choose a passage.",
			);
			return;
		}
		if (result.kind !== "quote-match") {
			this.#complete(session, result);
			return;
		}
		if (current.phase.index !== index) {
			void this.#load(session, current.phase.index);
			return;
		}
		this.#preview(session, { source: "candidate", index, range: result.range });
	}

	#select(session: Session) {
		this.#present(session, { kind: "selecting" }, "Select text in the preview, then choose Use selection.");
		this.#controls.picker.selectQuote({
			key: this.#key,
			select: (range) => {
				this.#preview(session, { source: "manual", range });
				this.#confirm.focus();
			},
		});
		this.#cancel.focus();
	}

	#preview(session: Session, choice: Choice) {
		const { match } = session.quote;
		const label =
			choice.source === "candidate" && match.kind === "ambiguous"
				? `${choice.index + 1} of ${match.count}`
				: "Selected text";
		this.#present(session, { kind: "previewing", choice }, "Highlighting passage…");
		this.#controls.picker.revealQuote(choice.range, {
			key: this.#key,
			shown: (visible) => {
				if (!visible) {
					this.#state = { kind: "active", session, phase: { kind: "previewing", choice } };
					this.#confirm.setAttribute("aria-disabled", "true");
					this.#status.textContent = `${label} · Bring the passage into view or choose another passage.`;
					return;
				}
				this.#state = { kind: "active", session, phase: { kind: "ready", choice } };
				this.#status.textContent = label;
				this.#confirm.setAttribute("aria-disabled", "false");
			},
		});
	}

	async #save() {
		const state = this.#state;
		if (state.kind !== "active" || state.phase.kind !== "ready" || !this.#controls.picker.canSubmit()) {
			return;
		}
		const {
			session,
			phase: {
				choice: { source, range },
			},
		} = state;
		const { capability, placement } = session;
		const controller = new AbortController();
		this.#present(session, { kind: "saving", controller }, "Saving placement…");
		this.#controls.picker.clearQuote();
		this.#cancel.focus();
		const raw = await this.#controls.quote(
			{ action: "place-quote", capability, placement, source, range },
			controller.signal,
		);
		if (!controller.signal.aborted) {
			this.#complete(session, decodeQuotePlacement(raw, range));
		}
	}

	#complete(session: Session, result: QuotePlacementResult) {
		const restore = document.hasFocus() && this.#panel.contains(document.activeElement);
		this.#close();
		this.#finish(session.quote, result);
		if (restore) {
			const locate = document.querySelector<HTMLButtonElement>(
				`#quote-${session.quote.annotationId} [data-locate-quote]`,
			);
			(locate ?? document.querySelector<HTMLElement>("#earlier-pins-pager"))?.focus();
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

	#abort() {
		if (this.#state.kind === "active" && "controller" in this.#state.phase) {
			this.#state.phase.controller.abort();
		}
	}

	#close() {
		this.#abort();
		this.#state = { kind: "idle" };
		this.#controls.picker.clearQuote();
		this.#panel.hidden = true;
		this.#comment.textContent = "";
		this.#passage.textContent = "";
		this.#status.textContent = "";
	}
}
