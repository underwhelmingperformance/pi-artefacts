import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { ReadSnapshot } from "../../src/api/types.ts";
import {
	CatalogueHeadText,
	extractCatalogueHeadText,
	HeadTextEvidenceError,
	HeadTextLimitError,
} from "../../src/storage/catalogue-head-text.ts";
import { publishedManifest } from "../domain/storage-model-fixtures.ts";

function snapshot(text: string): ReadSnapshot {
	const [version] = publishedManifest().versions;
	const data = new TextEncoder().encode(text);
	const sha256 = createHash("sha256").update(data).digest("hex");
	const info = { path: "index.html", bytes: data.byteLength, sha256, mediaType: "text/html" };
	return { version: { ...version, sha256, files: [info] }, files: [{ info, data }], truncated: false };
}

describe("catalogue head text derived cache", () => {
	it("keys parsing by checked identity and storage, not ref or live catalogue metadata", () => {
		const extract = vi.fn<typeof extractCatalogueHeadText>(extractCatalogueHeadText);
		const cache = new CatalogueHeadText(64, 2_097_152, extract);
		const first = snapshot("<p>First</p>");
		const second = snapshot("<p>Second</p>");
		expect([
			cache.text("store", first),
			cache.text("store", first),
			cache.text("store", second),
			cache.text("other", first),
		]).toStrictEqual(["first", "first", "second", "first"]);
		expect(extract.mock.calls.map(([data]) => new TextDecoder().decode(data))).toStrictEqual([
			"<p>First</p>",
			"<p>Second</p>",
			"<p>First</p>",
		]);
	});

	it.each([
		{ entries: 1, bytes: 1000 },
		{ entries: 10, bytes: 130 },
	])("evicts derived text by entry and byte budgets without changing returned text %#", ({ entries, bytes }) => {
		const extract = vi.fn<typeof extractCatalogueHeadText>(extractCatalogueHeadText);
		const cache = new CatalogueHeadText(entries, bytes, extract);
		const first = snapshot("First");
		const second = snapshot("Second");
		expect([cache.text("store", first), cache.text("store", second), cache.text("store", first)]).toStrictEqual([
			"first",
			"second",
			"first",
		]);
		expect(extract).toHaveBeenCalledTimes(3);
	});

	it("does not poison later builds after extraction failure or hide truncated checked results", () => {
		const extract = vi.fn<typeof extractCatalogueHeadText>(extractCatalogueHeadText);
		const cache = new CatalogueHeadText(1, 1000, extract);
		const invalid = snapshot("Valid");
		const [file] = invalid.files;
		assert.ok(file);
		expect(() => cache.text("store", { ...invalid, files: [{ ...file, data: new Uint8Array([0xff]) }] })).toThrow(
			HeadTextEvidenceError,
		);
		expect(cache.text("store", invalid)).toBe("valid");
		expect(() => cache.text("store", { ...invalid, truncated: true })).toThrow(HeadTextLimitError);
		expect(extract).toHaveBeenCalledTimes(2);
	});
});

describe("catalogue static head body text", () => {
	it("decodes entities and separates text nodes, excluding non-body and explicitly hidden text", () => {
		const source = `<title>privatehead</title><body><h1>Fish &amp; CHIPS</h1><p>two\n words</p>
		<script>privatescript</script><style>privatestyle</style><template>privatetemplate</template>
		<noscript>privatenoscript</noscript><div hidden="until-found">privatehidden</div>
		<!-- privatecomment --><img alt="privateattribute"><svg><text>Visible SVG</text><script>privatesvg</script></svg>
		<div aria-hidden="true">aria text</div><span style="display:none">css text</span><input value="privatevalue">`;
		expect(extractCatalogueHeadText(new TextEncoder().encode(source))).toBe(
			"fish & chips two words visible svg aria text css text",
		);
	});

	it.each(["hidden", 'hidden="until-found"'])("excludes body text under an HTML root with %s", (attribute) => {
		const source = `<html ${attribute}><body>private body<p>private descendant</p></body></html>`;
		expect(extractCatalogueHeadText(new TextEncoder().encode(source))).toBe("");
	});

	it("excludes HTML textarea values while retaining the surrounding authored text", () => {
		const source = '<label for="notes">Notes</label><textarea id="notes">Private &amp; value</textarea><p>Help</p>';
		expect(extractCatalogueHeadText(new TextEncoder().encode(source))).toBe("notes help");
	});

	it("handles malformed HTML using the HTML parser", () => {
		expect(extractCatalogueHeadText(new TextEncoder().encode("<p>A&nbsp;<b>B<p>C &lt; D"))).toBe("a b c < d");
	});

	it("rejects invalid UTF-8 rather than searching replacement text", () => {
		expect(() => extractCatalogueHeadText(new Uint8Array([0xff]))).toThrow(HeadTextEvidenceError);
	});

	it.each([
		{ source: `<!--${"x".repeat(262_137)}-->`, expected: "" },
		{ source: "X".repeat(262_144), expected: "x".repeat(262_144) },
		{ source: "<i></i>".repeat(9996), expected: "" },
		{ source: "<div>".repeat(126), expected: "" },
	])("accepts the exact source, node and depth boundaries %#", ({ source, expected }) => {
		expect(extractCatalogueHeadText(new TextEncoder().encode(source))).toBe(expected);
	});

	it.each([
		{ source: "x".repeat(262_145) },
		{ source: "<i></i>".repeat(9997) },
		{ source: "<div>".repeat(127) },
		{ source: "İ".repeat(100_000) },
		{ source: "<i></i>".repeat(10_001) },
		{ source: "<div>".repeat(130) },
		{ source: `<html hidden><body>${"<i></i>".repeat(9997)}` },
		{ source: `<html hidden><body>${"<div>".repeat(127)}` },
	])("rejects oversized source or parsed trees %#", ({ source }) => {
		expect(() => extractCatalogueHeadText(new TextEncoder().encode(source))).toThrow(HeadTextLimitError);
	});
});
