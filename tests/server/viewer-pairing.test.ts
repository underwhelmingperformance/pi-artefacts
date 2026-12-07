import { describe, expect, it } from "vitest";

import { createViewerPairing } from "../../src/browser/viewer-pairing.ts";

const prepared = { kind: "prepared", ticket: "prepared-ticket" } as const;
const offer = { kind: "pair", ticket: prepared.ticket, code: "123456" } as const;

function preparedTicket() {
	const pairing = createViewerPairing();
	pairing.prepare(prepared);
	return pairing;
}

function showingOffer() {
	const pairing = preparedTicket();
	pairing.receiveStart(offer);
	return pairing;
}

function continuingOffer() {
	const pairing = showingOffer();
	pairing.beginContinue();
	return pairing;
}

describe("viewer pairing", () => {
	it("prepares, presents and admits one offer without retaining the admitted page", () => {
		const pairing = createViewerPairing();
		const initial = pairing.state;
		const accepted = pairing.prepare(prepared);
		const beforeOffer = pairing.state;
		const started = pairing.receiveStart(offer);
		const beforeContinue = pairing.state;
		const fields = pairing.beginContinue();
		const duringContinue = pairing.state;
		const admitted = pairing.admit();
		expect({
			initial,
			accepted,
			beforeOffer,
			started,
			beforeContinue,
			fields,
			duringContinue,
			admitted,
			final: pairing.state,
		}).toStrictEqual({
			initial: { kind: "inactive" },
			accepted: true,
			beforeOffer: prepared,
			started: "offered",
			beforeContinue: { kind: "offered", ticket: offer.ticket, code: offer.code },
			fields: { ticket: offer.ticket },
			duringContinue: { kind: "offer-hidden", ticket: offer.ticket },
			admitted: true,
			final: { kind: "inactive" },
		});
	});

	it.each([undefined, { kind: "prepared", ticket: "" }, { kind: "prepared", ticket: 4 }])(
		"does not prepare a ticket from %s",
		(reply) => {
			const pairing = createViewerPairing();
			expect({ accepted: pairing.prepare(reply), state: pairing.state }).toStrictEqual({
				accepted: false,
				state: { kind: "inactive" },
			});
		},
	);

	it.each([undefined, { ...offer, ticket: "another-ticket" }, { ...offer, code: "" }])(
		"keeps the prepared ticket when Start receives %s",
		(reply) => {
			const pairing = createViewerPairing();
			pairing.prepare(prepared);
			expect({ result: pairing.receiveStart(reply), state: pairing.state }).toStrictEqual({
				result: "retry",
				state: prepared,
			});
		},
	);

	it("retries Continue without showing the old code and presents a renewed offer with its ticket", () => {
		const pairing = continuingOffer();
		const retry = pairing.receiveContinue();
		const hidden = pairing.state;
		const fields = pairing.beginContinue();
		const renewed = pairing.receiveContinue({ kind: "pair", ticket: "renewed-ticket", code: "654321" });
		expect({ retry, hidden, fields, renewed, final: pairing.state }).toStrictEqual({
			retry: "retry",
			hidden: { kind: "offer-hidden", ticket: offer.ticket },
			fields: { ticket: offer.ticket },
			renewed: "offered",
			final: { kind: "offered", ticket: "renewed-ticket", code: "654321" },
		});
	});

	it("discards an invalid offer", () => {
		const pairing = continuingOffer();
		expect({
			result: pairing.receiveContinue({ kind: "error", reason: "invalid" }),
			state: pairing.state,
		}).toStrictEqual({
			result: "invalid",
			state: { kind: "inactive" },
		});
	});

	it.each([
		["prepared", preparedTicket],
		["offered", showingOffer],
		["continuing", continuingOffer],
	] as const)("clears a %s ticket on cancellation", (_phase, create) => {
		const pairing = create();
		pairing.clear();
		expect({ state: pairing.state, ticket: pairing.ticket, admitted: pairing.admit() }).toStrictEqual({
			state: { kind: "inactive" },
			ticket: undefined,
			admitted: false,
		});
	});
});
