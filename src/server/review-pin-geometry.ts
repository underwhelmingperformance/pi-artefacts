// Share the frame-local wire geometry and clipping rules across the opaque bridge and the shell.
export const reviewPinGeometry = String.raw`
	const bounded = (n) => Number.isFinite(n) && Math.abs(n) <= 10_000_000;
	function checkedClip(value) {
		if (!Array.isArray(value) || value.length !== 4) return;
		const [left, top, right, bottom] = value;
		if ([left, top, right, bottom].every(bounded) && left >= 0 && top >= 0 && left < right && top < bottom) {
			return { left, top, right, bottom };
		}
	}
	function checkedRectangle(value) {
		if (!Array.isArray(value) || value.length !== 8) return;
		const [left, top, width, height, ...bounds] = value;
		const clip = checkedClip(bounds);
		if (!clip || ![left, top, width, height].every(bounded) || width <= 0 || height <= 0) return;
		const right = left + width;
		const bottom = top + height;
		if (bounded(right) && bounded(bottom)) {
			return { box: { left, top, width, height, right, bottom }, clip };
		}
	}
	function intersect(a, b) {
		if (!a || !b) return;
		const left = Math.max(a.left, b.left), top = Math.max(a.top, b.top);
		const right = Math.min(a.right, b.right), bottom = Math.min(a.bottom, b.bottom);
		if (left < right && top < bottom) return { left, top, right, bottom };
	}
	const contains = (clip, x, y) => !!clip && x >= clip.left && x < clip.right && y >= clip.top && y < clip.bottom;
	function visiblePoint(rectangle, outerClip, position) {
		const { box, clip } = rectangle;
		const x = box.left + box.width * position.x;
		const y = box.top + box.height * position.y;
		if (contains(intersect(clip, outerClip), x, y)) return { x, y };
	}
`;
