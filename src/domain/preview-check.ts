import pMap from "p-map";

import type { CheckReport, Diagnostic, Scheme, VersionRef, Viewport } from "../api/types.ts";
import { RENDER_LIMITS } from "../render/bounds.ts";
import { CHECK_VIEWPORTS } from "./check-viewports.ts";

export interface PreviewView {
	readonly viewport: Viewport;
	readonly scheme: Scheme;
	readonly add: (kind: Diagnostic["kind"], message: string) => void;
}

export interface PreviewEvidence {
	readonly measurement?: Viewport;
	readonly png?: Uint8Array;
}

type Report = Exclude<CheckReport, { readonly status: "unavailable" }>;

const views = CHECK_VIEWPORTS.flatMap((viewport) =>
	(["light", "dark"] as const).map((scheme) => ({ viewport, scheme })),
);

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

function boundedMessage(message: string): string {
	const limit = RENDER_LIMITS.diagnosticBytes;
	const prefix = message.slice(0, limit + 1).toWellFormed();
	if (Buffer.byteLength(prefix) <= limit) {
		return prefix;
	}
	let bytes = Buffer.byteLength("…");
	for (const { index, segment } of graphemes.segment(prefix)) {
		bytes += Buffer.byteLength(segment);
		if (bytes > limit) {
			return `${prefix.slice(0, index)}…`;
		}
	}
	return prefix;
}

function validSize(value: number): boolean {
	return Number.isSafeInteger(value) && value > 0;
}

export function interruptsPreviewCheck(kind: Diagnostic["kind"]): boolean {
	return kind === "load-timeout" || kind === "bridge-missing" || kind === "measurement-failed";
}

export async function checkPreview(
	ref: VersionRef,
	capture: (view: PreviewView) => Promise<PreviewEvidence>,
): Promise<Report> {
	const diagnostics: Diagnostic[] = [];
	const shots: Report["shots"][number][] = [];
	const heights = new Map<number, number>();
	let omittedDiagnostics = 0;
	let incomplete = false;

	await pMap(
		views,
		async ({ viewport, scheme }) => {
			let failed = false;
			function add(kind: Diagnostic["kind"], message: string): void {
				const interrupted = interruptsPreviewCheck(kind);
				const firstFailure = interrupted && !incomplete;
				if (interrupted) {
					failed = true;
					incomplete = true;
				}
				if (diagnostics.length >= RENDER_LIMITS.diagnostics) {
					omittedDiagnostics += 1;
					if (!firstFailure) {
						return;
					}
					diagnostics.pop();
				}
				diagnostics.push({ viewport, scheme, kind, message: boundedMessage(message) });
			}

			const { measurement, png } = await capture({ viewport, scheme, add });
			const { width } = viewport;
			if (measurement !== undefined && validSize(measurement.width) && validSize(measurement.height)) {
				heights.set(width, Math.max(heights.get(width) ?? 0, measurement.height));
				if (measurement.width > width) {
					add("overflow", `The document is ${measurement.width - width} px wider than the viewport.`);
				}
			} else if (!failed) {
				add("measurement-failed", "Could not measure the document.");
			}
			if (png !== undefined && png.byteLength > 0) {
				shots.push({ viewport, scheme, png });
			} else if (!failed) {
				add("measurement-failed", "Could not capture the screenshot.");
			}
		},
		{ concurrency: 1 },
	);

	return {
		status: incomplete ? "incomplete" : "complete",
		ref,
		shots,
		heights: Array.from(heights, ([width, height]) => ({ width, height })),
		diagnostics,
		omittedDiagnostics,
	};
}
