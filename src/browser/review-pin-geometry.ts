import type { NormalisedElementPosition } from "../domain/annotation-resolution.ts";

export interface Clip {
	readonly left: number;
	readonly right: number;
	readonly top: number;
	readonly bottom: number;
}

export interface Rectangle {
	readonly clip: Clip;
	readonly box: Clip & { readonly width: number; readonly height: number };
}

export function bounded(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 10_000_000;
}

function array(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}
export function checkedClip(value: unknown): Clip | undefined {
	if (!array(value) || value.length !== 4) {
		return undefined;
	}
	const [left, top, right, bottom]: readonly unknown[] = value;
	if (
		!bounded(left) ||
		!bounded(top) ||
		!bounded(right) ||
		!bounded(bottom) ||
		left < 0 ||
		top < 0 ||
		left >= right ||
		top >= bottom
	) {
		return undefined;
	}
	return { left, top, right, bottom };
}

export function checkedRectangle(value: unknown): Rectangle | undefined {
	if (!array(value) || value.length !== 8) {
		return undefined;
	}
	const [left, top, width, height, ...bounds]: readonly unknown[] = value;
	const clip = checkedClip(bounds);
	if (!clip || !bounded(left) || !bounded(top) || !bounded(width) || !bounded(height) || width <= 0 || height <= 0) {
		return undefined;
	}
	const right = left + width;
	const bottom = top + height;
	return bounded(right) && bounded(bottom) ? { box: { left, top, width, height, right, bottom }, clip } : undefined;
}

export function intersect(first: Clip | undefined, second: Clip | undefined): Clip | undefined {
	if (!first || !second) {
		return undefined;
	}
	const left = Math.max(first.left, second.left);
	const right = Math.min(first.right, second.right);
	const top = Math.max(first.top, second.top);
	const bottom = Math.min(first.bottom, second.bottom);
	return left < right && top < bottom ? { left, right, top, bottom } : undefined;
}

export function contains(clip: Clip | undefined, horizontal: number, vertical: number): boolean {
	return (
		clip !== undefined &&
		horizontal >= clip.left &&
		horizontal < clip.right &&
		vertical >= clip.top &&
		vertical < clip.bottom
	);
}

export function visiblePoint(
	rectangle: Rectangle,
	outerClip: Clip | undefined,
	position: NormalisedElementPosition,
): NormalisedElementPosition | undefined {
	const { box, clip } = rectangle;
	const xPosition = box.left + box.width * position.x;
	const yPosition = box.top + box.height * position.y;
	return contains(intersect(clip, outerClip), xPosition, yPosition) ? { x: xPosition, y: yPosition } : undefined;
}
