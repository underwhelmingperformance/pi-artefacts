import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

import type { VersionInfo } from "../api/types.ts";

export function displayTitle(title: string): string {
	return title.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim() || "Untitled artefact";
}

export interface PublicationDisplay {
	readonly title: string;
	readonly publishedAt: string;
}

export function publicationDisplay({ title, createdAt }: Pick<VersionInfo, "title" | "createdAt">): PublicationDisplay {
	return { title: displayTitle(title), publishedAt: `${createdAt.slice(0, -1).replace("T", " ")} UTC` };
}

export function publicationLabel({ title, publishedAt }: PublicationDisplay, version: number): string {
	return `${title} · v${version} · ${publishedAt}`;
}

export function boundedTitle(title: string, cells: number): string {
	if (cells <= 0) {
		return "";
	}
	const width = visibleWidth(title);
	if (width <= cells) {
		return title;
	}
	const left = Math.floor((cells - 1) / 2);
	const right = cells - left - 1;
	return `${sliceByColumn(title, 0, left, true)}…${sliceByColumn(title, width - right, right, true)}`;
}

const accessKeys = {
	"Can comment": "C",
	"Read-only": "R",
	"Multiple entries": "M",
	"Access unknown": "?",
};

export function labelChoices(
	access: readonly (keyof typeof accessKeys | undefined)[],
	format: (access: readonly (string | undefined)[], compact: boolean) => string[],
) {
	const labels = format(access, false);
	const published = labels.filter((_label, index) => access[index] !== undefined);
	const choices = new Set(published.map((label) => label.replace(/^\d+\. /u, "")));
	if (choices.size === published.length) {
		return { labels };
	}
	const states = new Set(access.filter((value) => value !== undefined));
	const [shared] = states;
	if (states.size === 1) {
		return { labels: format([], false), shared };
	}
	const keys = access.map((value) => (value === undefined ? undefined : accessKeys[value]));
	const legend = [...states].map((value) => `${accessKeys[value]} ${value}`).join(" · ");
	return { labels: format(keys, true), legend };
}

export function confirmationLabel(
	publication: PublicationDisplay,
	version: number,
	ui: Readonly<Pick<ExtensionUIContext, "notify">>,
	columns: number,
): string {
	const full = publicationLabel(publication, version);
	const cells = columns - 4;
	if (visibleWidth(publication.title) <= 2 * cells) {
		return full;
	}
	ui.notify(full, "info");
	return publicationLabel({ ...publication, title: boundedTitle(publication.title, cells) }, version);
}

export function previewTitle(title: string): string {
	const text = displayTitle(title);
	let preview = "";
	for (const { segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
		if (preview.length + segment.length > 35) {
			return `${preview}…`;
		}
		preview += segment;
	}
	return preview;
}
