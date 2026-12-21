import { describe, expect, it, vi } from "vitest";

import { checkPreview } from "../../src/domain/preview-check.ts";
import { allocation } from "./storage-model-fixtures.ts";

const { ref } = allocation;
const desktop = { width: 1280, height: 800 };
const phone = { width: 390, height: 844 };
const png = Uint8Array.of(1);
const shots = [
	{ viewport: desktop, scheme: "light", png },
	{ viewport: desktop, scheme: "dark", png },
	{ viewport: phone, scheme: "light", png },
	{ viewport: phone, scheme: "dark", png },
];

type Capture = Parameters<typeof checkPreview>[1];

const timeout: Capture = ({ add }) => {
	add("load-timeout", "Load timed out");
	return Promise.resolve({});
};

describe(checkPreview, () => {
	it("checks each view in turn and reports the taller document at each width", async () => {
		const capture = vi
			.fn<Capture>()
			.mockResolvedValueOnce({ png, measurement: { width: 1280, height: 900 } })
			.mockResolvedValueOnce({ png, measurement: { width: 1280, height: 1200 } })
			.mockImplementationOnce(({ add }) => {
				add("console-warning", "Missing label");
				return Promise.resolve({ png, measurement: { width: 410, height: 1600 } });
			})
			.mockImplementationOnce(({ add }) => {
				add("blocked-load", "Font blocked");
				return Promise.resolve({ png, measurement: phone });
			});
		const visits: string[] = [];
		const report = await checkPreview(ref, async (view) => {
			visits.push(`${view.viewport.width} ${view.scheme}`);
			const evidence = await capture(view);
			visits.push("captured");
			return evidence;
		});
		expect(visits).toStrictEqual([
			"1280 light",
			"captured",
			"1280 dark",
			"captured",
			"390 light",
			"captured",
			"390 dark",
			"captured",
		]);
		expect(report).toStrictEqual({
			status: "complete",
			ref,
			shots,
			heights: [
				{ width: 1280, height: 1200 },
				{ width: 390, height: 1600 },
			],
			diagnostics: [
				{ viewport: phone, scheme: "light", kind: "console-warning", message: "Missing label" },
				{
					viewport: phone,
					scheme: "light",
					kind: "overflow",
					message: "The document is 20 px wider than the viewport.",
				},
				{ viewport: phone, scheme: "dark", kind: "blocked-load", message: "Font blocked" },
			],
			omittedDiagnostics: 0,
		});
	});

	it.each([
		{
			failure: "an invalid measurement",
			evidence: { measurement: { width: 1280, height: Number.NaN }, png },
			kept: shots,
			message: "Could not measure the document.",
		},
		{
			failure: "a missing screenshot",
			evidence: { measurement: desktop },
			kept: shots.slice(1),
			message: "Could not capture the screenshot.",
		},
	])("keeps the remaining evidence after $failure", async ({ evidence, kept, message }) => {
		const capture = vi
			.fn<Capture>(({ viewport }) => Promise.resolve({ measurement: viewport, png }))
			.mockResolvedValueOnce(evidence);
		await expect(checkPreview(ref, capture)).resolves.toStrictEqual({
			status: "incomplete",
			ref,
			shots: kept,
			heights: [desktop, phone],
			diagnostics: [{ viewport: desktop, scheme: "light", kind: "measurement-failed", message }],
			omittedDiagnostics: 0,
		});
	});

	it("reports load timeouts once per view and omits heights for an unmeasured width", async () => {
		const capture = vi
			.fn<Capture>(() => Promise.resolve({ measurement: phone, png }))
			.mockImplementationOnce(timeout)
			.mockImplementationOnce(timeout);
		await expect(checkPreview(ref, capture)).resolves.toStrictEqual({
			status: "incomplete",
			ref,
			shots: shots.slice(2),
			heights: [phone],
			diagnostics: [
				{ viewport: desktop, scheme: "light", kind: "load-timeout", message: "Load timed out" },
				{ viewport: desktop, scheme: "dark", kind: "load-timeout", message: "Load timed out" },
			],
			omittedDiagnostics: 0,
		});
	});

	it("propagates cancellation before starting the next view", async () => {
		const cancelled = new Error("Cancelled");
		const attempts: string[] = [];
		const report = checkPreview(ref, ({ viewport, scheme }) => {
			attempts.push(`${viewport.width} ${scheme}`);
			return Promise.reject(cancelled);
		});
		await expect(report).rejects.toBe(cancelled);
		expect(attempts).toStrictEqual(["1280 light"]);
	});

	it.each([
		{ kind: "console-warning", count: 50, omittedDiagnostics: 1 },
		{ kind: "console-error", count: 51, omittedDiagnostics: 2 },
	] as const)("retains the failing view after $count $kind messages", async ({ kind, count, omittedDiagnostics }) => {
		const repeated = "é".repeat(510);
		const capture = vi
			.fn<Capture>()
			.mockImplementationOnce(({ add }) => {
				for (let index = 0; index < count; index += 1) {
					add(kind, `${repeated}a\u0301xyz`);
				}
				return Promise.resolve({ png, measurement: desktop });
			})
			.mockResolvedValueOnce({ png, measurement: desktop })
			.mockResolvedValueOnce({ png, measurement: phone })
			.mockImplementationOnce(({ add }) => {
				add("bridge-missing", "Bridge unavailable");
				return Promise.resolve({ png, measurement: phone });
			});
		const report = await checkPreview(ref, capture);
		expect(report).toStrictEqual({
			status: "incomplete",
			ref,
			shots,
			heights: [desktop, phone],
			diagnostics: [
				...Array.from({ length: 49 }, () => ({
					viewport: desktop,
					scheme: "light",
					kind,
					message: `${repeated}…`,
				})),
				{ viewport: phone, scheme: "dark", kind: "bridge-missing", message: "Bridge unavailable" },
			],
			omittedDiagnostics,
		});
	});
});
