declare const checkedCapability: unique symbol;
export type EarlierCapability = string & { readonly [checkedCapability]: true };

export interface EarlierPin {
	readonly annotationId: string;
	readonly version: number;
	readonly comment: string;
}

export type EarlierAuthorityLoss = "binding-changed" | "unavailable";
export type EarlierResult =
	| { readonly kind: "page"; readonly pins: readonly EarlierPin[]; readonly cursor?: string }
	| { readonly kind: EarlierAuthorityLoss | "conflict" | "restart" };

function isToken(value: unknown): value is string {
	return typeof value === "string" && value.length === 64 && /^[a-f0-9]{64}$/u.test(value);
}

function isEarlierCapability(value: unknown): value is EarlierCapability {
	return isToken(value);
}

export function decodeEarlierCapability(value: unknown): EarlierCapability | undefined {
	return isEarlierCapability(value) ? value : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodePin(value: unknown, openingVersion: number): EarlierPin | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const { annotationId, version, comment } = value;
	if (
		typeof annotationId !== "string" ||
		annotationId.length !== 47 ||
		!/^annotation_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(annotationId) ||
		typeof version !== "number" ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		version >= openingVersion ||
		typeof comment !== "string" ||
		comment.length > 16_384
	) {
		return undefined;
	}
	return { annotationId, version, comment };
}

export function decodeEarlierResult(value: unknown, openingVersion: number): EarlierResult {
	if (!isRecord(value)) {
		return { kind: "restart" };
	}
	const { kind, reason, cursor } = value;
	const pins: unknown = value["pins"];
	if (kind === "error" && (reason === "binding-changed" || reason === "unavailable" || reason === "conflict")) {
		return { kind: reason };
	}
	if (kind !== "earlier" || !Array.isArray(pins) || pins.length > 10 || (cursor !== undefined && !isToken(cursor))) {
		return { kind: "restart" };
	}
	const checked: EarlierPin[] = [];
	const seen = new Set<string>();
	for (const valuePin of pins) {
		const pin = decodePin(valuePin, openingVersion);
		if (!pin || seen.has(pin.annotationId)) {
			return { kind: "restart" };
		}
		seen.add(pin.annotationId);
		checked.push(pin);
	}
	return { kind: "page", pins: checked, ...(cursor === undefined ? {} : { cursor }) };
}
