interface PairingTicket {
	readonly ticket: string;
}

interface PairingOffer extends PairingTicket {
	readonly code: string;
}

type PairingState =
	| { readonly kind: "inactive" }
	| ({ readonly kind: "prepared" } & PairingTicket)
	| ({ readonly kind: "offered" } & PairingOffer)
	| ({ readonly kind: "offer-hidden" } & PairingTicket);

type StartOutcome = "offered" | "expired" | "retry";
type ContinueOutcome = StartOutcome | "invalid";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function readOffer(reply: unknown): PairingOffer | undefined {
	if (!isRecord(reply)) {
		return undefined;
	}

	const { kind, ticket, code } = reply;
	return kind === "pair" && isNonEmptyString(ticket) && isNonEmptyString(code) ? { ticket, code } : undefined;
}

function readRefusal(reply: unknown): "unavailable" | "invalid" | undefined {
	if (!isRecord(reply) || reply["kind"] !== "error") {
		return undefined;
	}

	const { reason } = reply;
	return reason === "unavailable" || reason === "invalid" ? reason : undefined;
}

class ViewerPairing {
	#state: PairingState = { kind: "inactive" };

	get state(): PairingState {
		return this.#state;
	}

	get ticket(): string | undefined {
		return "ticket" in this.#state ? this.#state.ticket : undefined;
	}

	prepare(reply?: unknown): boolean {
		if (this.#state.kind !== "inactive" || !isRecord(reply)) {
			return false;
		}

		const { kind, ticket } = reply;
		if (kind !== "prepared" || !isNonEmptyString(ticket)) {
			return false;
		}

		this.#state = { kind: "prepared", ticket };
		return true;
	}

	receiveStart(reply?: unknown): StartOutcome {
		if (this.#state.kind !== "prepared") {
			return "retry";
		}
		if (readRefusal(reply) === "unavailable") {
			this.clear();
			return "expired";
		}

		const offer = readOffer(reply);
		if (offer === undefined || offer.ticket !== this.#state.ticket) {
			return "retry";
		}

		this.#state = { kind: "offered", ...offer };
		return "offered";
	}

	beginContinue(): PairingTicket | undefined {
		if (this.#state.kind !== "offered" && this.#state.kind !== "offer-hidden") {
			return undefined;
		}

		const { ticket } = this.#state;
		this.#state = { kind: "offer-hidden", ticket };
		return { ticket };
	}

	receiveContinue(reply?: unknown): ContinueOutcome {
		if (this.#state.kind !== "offer-hidden") {
			return "retry";
		}

		const offer = readOffer(reply);
		if (offer !== undefined) {
			this.#state = { kind: "offered", ...offer };
			return "offered";
		}

		const reason = readRefusal(reply);
		if (reason !== undefined) {
			this.clear();
			return reason === "unavailable" ? "expired" : "invalid";
		}

		return "retry";
	}

	admit(): boolean {
		if (this.#state.kind !== "offer-hidden") {
			return false;
		}

		this.clear();
		return true;
	}

	clear(): void {
		this.#state = { kind: "inactive" };
	}
}

export function createViewerPairing(): ViewerPairing {
	return new ViewerPairing();
}
