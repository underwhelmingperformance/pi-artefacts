import { InputValidationError } from "../domain/input-errors.ts";

export const reviewFormPath = "/review";
export const reviewPairingCodeLength = 8;
export const maxPendingReviewTabs = 8;
const maxPairingTickets = 65_535;

export interface ReviewPairingOffer {
	readonly code: string;
	readonly ticket: string;
}

export type ConfirmReviewPairing = (code: string) => boolean;

/** A successful result must still own its tab when Pi presents it. */
export type ViewerReviewPairingResult = { readonly isCurrent: () => boolean } | false | undefined;
export type ConfirmViewerReviewPairing = (code: string) => Promise<ViewerReviewPairingResult>;

type PairingStatus =
	| { readonly status: "paired" | "prepared" | "unknown" }
	| { readonly status: "pending"; readonly offer: ReviewPairingOffer };

interface PendingPairing {
	serial?: number;
	code?: string;
	delivered?: true;
}

export class PrivateReviewPairing {
	readonly #capability: () => string;
	readonly #pending = new Map<string, PendingPairing>();
	readonly #mode: "once" | "renewable";
	#decision: string;
	#decisionUsed = false;
	#paired: string | undefined;
	#serial = 0;

	constructor(capability: () => string, mode: "once" | "renewable" = "once") {
		this.#capability = capability;
		this.#mode = mode;
		this.#decision = this.#newToken();
	}

	get decision(): string {
		return this.#decision;
	}

	get hasPendingTickets(): boolean {
		return this.#pending.size > 0;
	}

	get hasDeliveredOffer(): boolean {
		return this.#pending.values().some(({ delivered }) => delivered === true);
	}

	get shortcutCode(): string | undefined {
		// A second ticket must never inherit the shortcut, even after the first tab closes.
		const first = this.#pending.values().next().value;
		return this.#serial === 1 && first?.delivered === true ? first.code : undefined;
	}

	recordDelivery(ticket: string): void {
		const pending = this.#pending.get(ticket);
		if (pending?.code !== undefined) {
			pending.delivered = true;
		}
	}

	clearUndeliveredOffers(): void {
		for (const pending of this.#pending.values()) {
			if (pending.code !== undefined && pending.delivered !== true) {
				delete pending.code;
				delete pending.serial;
			}
		}
	}

	issue(): ReviewPairingOffer | undefined {
		const ticket = this.prepare();
		return ticket === undefined ? undefined : this.offer(ticket);
	}

	prepare(canEvict: (ticket: string) => boolean = () => true): string | undefined {
		if ((this.#decisionUsed && this.#mode === "once") || this.#serial === maxPairingTickets) {
			return undefined;
		}
		const ticket = this.#newToken();
		if (ticket === this.#decision || ticket === this.#paired || this.#pending.has(ticket)) {
			return undefined;
		}
		if (this.#pending.size === maxPendingReviewTabs) {
			const oldest = this.#pending.keys().find((pending) => canEvict(pending));
			if (oldest === undefined) {
				return undefined;
			}
			this.#pending.delete(oldest);
		}
		this.#pending.set(ticket, { serial: ++this.#serial });
		return ticket;
	}

	offer(ticket: string): ReviewPairingOffer | undefined {
		const pending = this.#pending.get(ticket);
		if (pending === undefined) {
			return undefined;
		}
		if (pending.serial === undefined) {
			if (this.#serial === maxPairingTickets) {
				return undefined;
			}
			pending.serial = ++this.#serial;
		}
		// Do not reuse codes from evicted tabs or cancelled admissions.
		pending.code ??= `${this.#newToken().slice(0, 4)}${pending.serial.toString(16).padStart(4, "0")}`;
		return { code: pending.code, ticket };
	}

	ticketForCode(code: string): string | undefined {
		return this.#pending.entries().find(([, pending]) => pending.code === code)?.[0];
	}

	confirm(code: string, ticket = this.ticketForCode(code)): boolean {
		if (ticket === undefined || this.#pending.get(ticket)?.code !== code) {
			return false;
		}
		if (this.#decisionUsed) {
			if (this.#mode === "once") {
				return false;
			}
			const decision = this.#newToken();
			if (decision === this.#decision || decision === this.#paired || this.#pending.has(decision)) {
				return false;
			}
			this.#decision = decision;
		}
		this.#decisionUsed = true;
		this.#paired = ticket;
		this.#pending.clear();
		return true;
	}

	check(ticket: string): PairingStatus {
		if (this.#paired === ticket) {
			return { status: "paired" };
		}
		const pending = this.#pending.get(ticket);
		if (pending === undefined) {
			return { status: "unknown" };
		}
		const { code } = pending;
		return code === undefined ? { status: "prepared" } : { status: "pending", offer: { code, ticket } };
	}

	withdraw(ticket: string): boolean {
		return this.#pending.delete(ticket);
	}

	revokePaired(): string | undefined {
		const ticket = this.#paired;
		this.#paired = undefined;
		return ticket;
	}

	#newToken(): string {
		const token = this.#capability();
		if (!/^[a-f0-9]{64}$/u.test(token)) {
			throw new InputValidationError("Could not establish a private review token");
		}
		return token;
	}
}
