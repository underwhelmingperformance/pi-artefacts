import type { PickCommand } from "./rendition-messages.ts";

export interface PickViewport {
	readonly key: string;
	readonly viewport: string;
	readonly origin: PickCommand["origin"];
	readonly clip: Exclude<PickCommand["clip"], "outside"> | undefined;
}

interface Viewport {
	readonly key: string;
	readonly revision: number;
}

type ViewportState =
	| { readonly kind: "initial" }
	| { readonly kind: "awaiting"; readonly sent: Viewport; readonly previous: Viewport | undefined }
	| { readonly kind: "ready"; readonly current: Viewport };

export class PickSession {
	readonly pick: number;
	readonly #nextSerial: () => number;
	departedAt = 0;
	advisory = false;
	highlight: { readonly keyboard: string | undefined; readonly pointer: string | undefined } | undefined;
	#state: ViewportState = { kind: "initial" };

	constructor(nextSerial: () => number) {
		this.#nextSerial = nextSerial;
		this.pick = nextSerial();
	}

	get awaiting(): boolean {
		return this.#state.kind === "awaiting";
	}

	get acknowledged(): Viewport | undefined {
		if (this.#state.kind === "ready") {
			return this.#state.current;
		}
		return this.#state.kind === "awaiting" ? this.#state.previous : undefined;
	}

	send({ key, viewport, origin, clip }: PickViewport): PickCommand | undefined {
		if (this.awaiting || key === this.acknowledged?.key) {
			return undefined;
		}
		const previous = this.acknowledged;
		const revision = this.#nextSerial();
		this.#state = { kind: "awaiting", sent: { key, revision }, previous };
		return {
			kind: previous ? "pick-viewport" : "pick",
			pick: this.pick,
			revision,
			viewport,
			origin,
			clip: clip ?? "outside",
		};
	}

	acknowledge(pick: unknown, revision: unknown): boolean {
		if (pick !== this.pick || this.#state.kind !== "awaiting" || revision !== this.#state.sent.revision) {
			return false;
		}
		this.#state = { kind: "ready", current: this.#state.sent };
		return true;
	}

	matches(key: string, revision: number): boolean {
		const current = this.acknowledged;
		return current?.key === key && current.revision === revision;
	}
}
