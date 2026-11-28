import { InputValidationError } from "../domain/input-errors.ts";

export const reviewFormPath = "/review";
export const reviewPairingCodeLength = 8;
const maxPendingTabs = 8;
const maxOffers = 65_535;

export interface ReviewPairingOffer {
	readonly code: string;
	readonly ticket: string;
}

export type ConfirmReviewPairing = (code: string) => boolean;

type PairingStatus =
	| { readonly status: "paired" | "unknown" }
	| { readonly status: "pending"; readonly offer: ReviewPairingOffer };

export class PrivateReviewPairing {
	readonly #capability: () => string;
	readonly #pending = new Map<string, string>();
	readonly decision: string;
	#paired: string | undefined;
	#offers = 0;

	constructor(capability: () => string) {
		this.#capability = capability;
		this.decision = this.#newToken();
	}

	issue(): ReviewPairingOffer | undefined {
		if (this.#paired !== undefined || this.#offers === maxOffers) {
			return undefined;
		}
		const ticket = this.#newToken();
		if (ticket === this.decision || this.#pending.values().some((pending) => pending === ticket)) {
			return undefined;
		}
		this.#offers++;
		// Do not reuse codes from tabs whose offers have been evicted.
		const code = `${this.#newToken().slice(0, 4)}${this.#offers.toString(16).padStart(4, "0")}`;
		const oldest = this.#pending.keys().next();
		if (this.#pending.size === maxPendingTabs && oldest.done !== true) {
			this.#pending.delete(oldest.value);
		}
		this.#pending.set(code, ticket);
		return { code, ticket };
	}

	confirm(code: string): boolean {
		const match = this.#pending.get(code);
		if (match === undefined || this.#paired !== undefined) {
			return false;
		}
		this.#paired = match;
		this.#pending.clear();
		return true;
	}

	check(ticket: string): PairingStatus {
		if (this.#paired === ticket) {
			return { status: "paired" };
		}
		const match = this.#pending.entries().find(([, value]) => value === ticket);
		if (match !== undefined) {
			const [code] = match;
			return { status: "pending", offer: { code, ticket } };
		}
		return { status: "unknown" };
	}

	#newToken(): string {
		const token = this.#capability();
		if (!/^[a-f0-9]{64}$/u.test(token)) {
			throw new InputValidationError("Could not establish a private review token");
		}
		return token;
	}
}
