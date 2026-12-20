export function previewTitle(title: string): string {
	const text = title.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
	let preview = "";
	for (const { segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
		if (preview.length + segment.length > 35) {
			return `${preview}…`;
		}
		preview += segment;
	}
	return preview || "Untitled artefact";
}
