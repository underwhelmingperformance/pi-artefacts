import { truncateToWidth } from "@earendil-works/pi-tui";

import { previewTitle } from "./artefact-title.ts";

export function terminalDetail(text: string) {
	return text.replaceAll(/(?!\p{Join_Control})[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
		const hex = (character.codePointAt(0) ?? 0).toString(16);
		return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
	});
}

export function hidePrivateLinks(text: string) {
	return text.replaceAll(
		/http:\/\/127\.0\.0\.1:\d+\/(?:p|review|decision)\/[a-f0-9]{64}[^\s<>"']*/giu,
		"[private link]",
	);
}

export function comment(text: string, expanded: boolean) {
	const safe = hidePrivateLinks(text);
	if (expanded) {
		return terminalDetail(safe);
	}
	return truncateToWidth(terminalDetail(safe.replaceAll(/\s+/gu, " ").trim()), 48, "…");
}

export function label(value: unknown, expanded: boolean) {
	if (typeof value !== "string") {
		return "Untitled artefact";
	}
	const safe = hidePrivateLinks(value);
	return expanded ? terminalDetail(safe.replaceAll(/\s+/gu, " ").trim()) : previewTitle(safe);
}
