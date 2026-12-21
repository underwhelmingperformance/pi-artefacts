import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { BindingSnapshot } from "../api/types.ts";
import { fixedDataFields } from "../domain/input-errors.ts";

type Status = {
	readonly version: 1;
	readonly source: "artefacts";
	readonly sessionId: string;
} & ({ readonly active: false; readonly text?: never } | { readonly active: true; readonly text: string });

function tryStatusEvent<Result>(action: () => Result): Result | undefined {
	try {
		return action();
	} catch {
		// Pi can invalidate the event bus before session_shutdown runs.
		return undefined;
	}
}

function requested(value: unknown, sessionId: string): boolean {
	try {
		const fields = fixedDataFields(value, [["version", "sessionId"]]);
		return fields.get("version") === 1 && fields.get("sessionId") === sessionId;
	} catch {
		return false;
	}
}

export function publishedSelections(bindings: readonly BindingSnapshot[]) {
	return bindings.flatMap((binding) =>
		binding.selectedVersion === undefined ? [] : [{ binding, ref: binding.selectedVersion }],
	);
}

function statusText(bindings: readonly BindingSnapshot[]): string | undefined {
	const published = publishedSelections(bindings);
	const [first] = published;
	if (first === undefined) {
		return undefined;
	}
	return published.length === 1 ? `1 artefact · v${first.ref.version}` : `${published.length} artefacts`;
}

export class PiSessionStatus {
	readonly #events: ExtensionAPI["events"];
	#stop: (() => void) | undefined;
	readonly #hidden: Status;
	#latest: Status | undefined;

	constructor(events: ExtensionAPI["events"], currentSessionId: () => string, changing: () => boolean) {
		const sessionId = currentSessionId();
		this.#events = events;
		this.#hidden = Object.freeze({ version: 1, source: "artefacts", sessionId, active: false });
		const replay = (value: unknown): void => {
			if (requested(value, sessionId) && this.#latest !== undefined && currentSessionId() === sessionId) {
				this.#emit(changing() ? this.#hidden : this.#latest);
			}
		};
		this.#stop = tryStatusEvent(() => events.on("dotfiles:status:request:v1", replay));
	}

	#emit(status: Status): void {
		tryStatusEvent(() => {
			this.#events.emit("dotfiles:status:v1", status);
		});
	}

	update(bindings: readonly BindingSnapshot[]): void {
		if (this.#stop === undefined) {
			return;
		}
		const text = statusText(bindings);
		if (this.#latest !== undefined && this.#latest.text === text) {
			return;
		}
		this.#latest = text === undefined ? this.#hidden : Object.freeze({ ...this.#hidden, active: true, text });
		this.#emit(this.#latest);
	}

	dispose(): void {
		if (this.#stop === undefined) {
			return;
		}
		const stop = this.#stop;
		this.#stop = undefined;
		this.#latest = undefined;
		tryStatusEvent(stop);
		this.#emit(this.#hidden);
	}
}
