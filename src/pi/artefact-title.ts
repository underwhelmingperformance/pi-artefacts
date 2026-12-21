export function terminalTitle(title: string): string {
	return title.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim() || "Untitled artefact";
}

export function previewTitle(title: string): string {
	const text = terminalTitle(title);
	let preview = "";
	for (const { segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
		if (preview.length + segment.length > 35) {
			return `${preview}…`;
		}
		preview += segment;
	}
	return preview;
}
