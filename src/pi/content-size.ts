export function contentSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
	}
	let size = bytes;
	for (const unit of ["KiB", "MiB", "GiB", "TiB", "PiB"]) {
		size /= 1024;
		if (size < 1024) {
			return `${Number(size.toFixed(1))} ${unit}`;
		}
	}
	throw new RangeError("Artefact content size exceeds the reporting limit.");
}
