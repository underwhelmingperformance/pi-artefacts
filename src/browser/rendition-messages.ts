import type { NormalisedElementPosition } from "../domain/annotation-resolution.ts";
import { commentPageSize } from "../protocol/viewer-comments.ts";
import { bounded, checkedClip } from "./review-pin-geometry.ts";
import type { SelectedText } from "./viewer-quote.ts";
import { selectedText } from "./viewer-quote.ts";

export interface FrameRoute {
	readonly navigation: string;
	readonly version: string;
}
interface Envelope extends FrameRoute {
	readonly channel: string;
}
export interface PickCommand {
	readonly kind: "pick" | "pick-viewport";
	readonly pick: number;
	readonly revision: number;
	readonly viewport: string;
	readonly clip: readonly [number, number, number, number] | "outside";
	readonly origin: readonly [number, number];
}
interface Confirmation {
	readonly pick: number;
	readonly interaction: number;
	readonly request: number;
}
export interface SpotlightCommand extends NormalisedElementPosition {
	readonly kind: "spotlight";
	readonly request: number;
	readonly keys: readonly string[];
	readonly current: string;
}
export function adjacentCandidate(
	{ keys, current }: Pick<SpotlightCommand, "keys" | "current">,
	direction: number,
): string | undefined {
	return keys[(keys.indexOf(current) + direction + keys.length) % keys.length];
}

export type FrameCommand =
	| { readonly kind: "connect" | "disconnect" | "stop" | "clear-spotlight" | "clear-quote" }
	| ({ readonly kind: "locate-quote" } & SelectedText)
	| ({ readonly kind: "preview-quote"; readonly request: number } & SelectedText)
	| { readonly kind: "select-quote" | "compare-quote"; readonly request: number }
	| SpotlightCommand
	| { readonly kind: "confirm-spotlight" | "confirm-quote"; readonly request: number; readonly confirmation: number }
	| PickCommand
	| ({ readonly kind: "confirm-focus" } & Confirmation)
	| { readonly kind: "watch"; readonly watch: number; readonly keys: readonly string[] }
	| {
			readonly kind: "locate";
			readonly watch: number;
			readonly nodeId: string;
			readonly x: number;
			readonly y: number;
	  };

export type FrameBox = readonly [string, number, number, number, number, number, number, number, number];
interface SpotlightMeasurement {
	readonly request: number;
	readonly viewport: string;
	readonly point: readonly [number, number] | "outside";
}

export type FrameEvent =
	| { readonly kind: "quote-preview"; readonly request: number; readonly shown: boolean }
	| {
			readonly kind: "confirm-quote-ack";
			readonly request: number;
			readonly confirmation: number;
			readonly shown: boolean;
	  }
	| { readonly kind: "quote-selection"; readonly request: number; readonly quote: SelectedText | undefined }
	| { readonly kind: "quote-key"; readonly request: number; readonly key: "Escape" | "ArrowRight" | "ArrowLeft" }
	| ({ readonly kind: "spotlight-visibility" } & SpotlightMeasurement)
	| ({ readonly kind: "confirm-spotlight-ack"; readonly confirmation: number } & SpotlightMeasurement)
	| { readonly kind: "candidate"; readonly request: number; readonly nodeId: string }
	| { readonly kind: "cancel-spotlight"; readonly request: number }
	| { readonly kind: "ready" | "departed" | "quote-unavailable" }
	| { readonly kind: "focus-lost"; readonly departedAt: number }
	| {
			readonly kind: "geometry";
			readonly watch: number;
			readonly viewport: string;
			readonly boxes: readonly FrameBox[];
	  }
	| ({ readonly kind: "confirm-focus-ack"; readonly owned: boolean } & Confirmation)
	| { readonly kind: "pick-viewport-ack"; readonly pick: number; readonly revision: number }
	| {
			readonly kind: "highlight";
			readonly pick: number;
			readonly keyboard: string | undefined;
			readonly pointer: string | undefined;
	  }
	| { readonly kind: "unavailable"; readonly pick: number; readonly reason: "collapsed" | "no-boxes" }
	| { readonly kind: "cancel"; readonly pick: number; readonly inputAt: number }
	| {
			readonly kind: "pick-geometry-unavailable";
			readonly pick: number;
			readonly inputAt: number;
			readonly nodeId: string;
			readonly revision: number;
	  }
	| {
			readonly kind: "select";
			readonly pick: number;
			readonly inputAt: number;
			readonly interaction: number;
			readonly nodeId: string;
			readonly revision: number;
			readonly x: number;
			readonly y: number;
	  };

function record(value: unknown): value is Readonly<Record<string, unknown>> {
	return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}
function serial(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function fraction(value: unknown): value is number {
	return typeof value === "number" && value >= 0 && value <= 1;
}

export function frameCommand(value: unknown, route: FrameRoute): (Envelope & FrameCommand) | undefined {
	if (!record(value)) {
		return undefined;
	}
	const {
		channel,
		navigation,
		version,
		kind,
		pick,
		interaction,
		request,
		watch,
		keys,
		nodeId,
		x: horizontal,
		y: vertical,
	} = value;
	if (
		navigation !== route.navigation ||
		version !== route.version ||
		typeof channel !== "string" ||
		!/^[a-f0-9]{64}$/u.test(channel)
	) {
		return undefined;
	}
	const envelope = { channel, navigation, version };
	switch (kind) {
		case "connect":
		case "disconnect":
		case "clear-quote":
		case "clear-spotlight":
		case "stop": {
			return { ...envelope, kind };
		}
		case "compare-quote":
		case "select-quote": {
			return serial(request) ? { ...envelope, kind, request } : undefined;
		}
		case "preview-quote": {
			return serial(request) && selectedText(value)
				? { ...envelope, kind, request, start: value.start, end: value.end, exact: value.exact }
				: undefined;
		}
		case "locate-quote": {
			return selectedText(value)
				? { ...envelope, kind, start: value.start, end: value.end, exact: value.exact }
				: undefined;
		}
		case "confirm-focus": {
			return serial(pick) && serial(interaction) && serial(request)
				? { ...envelope, kind, pick, interaction, request }
				: undefined;
		}
		case "confirm-quote":
		case "confirm-spotlight": {
			const { confirmation } = value;
			return serial(request) && serial(confirmation) && confirmation > request
				? { ...envelope, kind, request, confirmation }
				: undefined;
		}
		case "spotlight": {
			const { current } = value;
			if (
				!serial(request) ||
				typeof current !== "string" ||
				!Array.isArray(keys) ||
				!fraction(horizontal) ||
				!fraction(vertical)
			) {
				return undefined;
			}
			const checked = new Set<string>();
			for (const key of keys) {
				if (typeof key !== "string" || checked.has(key)) {
					return undefined;
				}
				checked.add(key);
			}
			return checked.has(current)
				? { ...envelope, kind, request, keys: [...checked], current, x: horizontal, y: vertical }
				: undefined;
		}
		case "watch": {
			// The current comments and the expanded earlier pins each display one page.
			if (!serial(watch) || !Array.isArray(keys) || keys.length > commentPageSize * 2) {
				return undefined;
			}
			const checked: string[] = [];
			for (const key of keys) {
				if (typeof key !== "string") {
					return undefined;
				}
				checked.push(key);
			}
			return { ...envelope, kind, watch, keys: checked };
		}
		case "locate": {
			return serial(watch) && typeof nodeId === "string" && fraction(horizontal) && fraction(vertical)
				? { ...envelope, kind, watch, nodeId, x: horizontal, y: vertical }
				: undefined;
		}
		case "pick":
		case "pick-viewport": {
			const { origin, clip, viewport, revision } = value;
			if (
				!serial(pick) ||
				!serial(revision) ||
				revision <= pick ||
				typeof viewport !== "string" ||
				!/^\d{1,8}:\d{1,8}$/u.test(viewport) ||
				!Array.isArray(origin) ||
				origin.length !== 2 ||
				!bounded(origin[0]) ||
				!bounded(origin[1])
			) {
				return undefined;
			}
			const bounds = checkedClip(clip);
			if (clip !== "outside" && !bounds) {
				return undefined;
			}
			return {
				...envelope,
				kind,
				pick,
				revision,
				viewport,
				origin: [origin[0], origin[1]],
				clip: bounds ? [bounds.left, bounds.top, bounds.right, bounds.bottom] : "outside",
			};
		}
		default: {
			return undefined;
		}
	}
}
