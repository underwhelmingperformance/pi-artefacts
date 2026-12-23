import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { defaultTreeAdapter as tree, parseFragment } from "parse5";
import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { ReadSnapshot } from "../../src/api/types.ts";
import { placePin } from "../../src/domain/pin-placement.ts";
import { reviewDigest } from "../../src/domain/review-journal.ts";
import { RenditionTargets } from "../../src/export/rendition-targets.ts";
import { transformReviewRendition } from "../../src/export/static-html.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

function fingerprint(text: string, unique = true, display = text) {
	return { digest: createHash("sha256").update(text).digest("hex"), unique, text: display };
}

async function placePinAt(source: ReadonlyDeep<ReadSnapshot>, revised: ReadonlyDeep<ReadSnapshot>, index = 0) {
	const { targets } = await transformReviewRendition(source);
	const entry = targets?.entries().drop(index).next().value;
	assert.ok(entry);
	const [nodeId, { label: _label, ...evidence }] = entry;
	const position = { x: 0.25, y: 0.75 };
	const anchor = { kind: "pin", nodeId, position, ...evidence } as const;
	const id = parseIdentifier("annotation", "annotation_11111111-1111-4111-8111-111111111111");
	assert.ok(id.ok);
	const annotation = {
		id: id.value,
		ref: source.version.ref,
		kind: "pin",
		userComment: "Check this",
		submittedFrom: "trusted-shell",
	} as const;
	const ref = { ...source.version.ref, version: 2 };
	const { targets: pinTargets } = await transformReviewRendition({
		...revised,
		version: { ...revised.version, ref },
	});
	assert.ok(pinTargets);
	return { placement: placePin(annotation, anchor, { ref, pinTargets }), ref, position, annotationId: id.value };
}

describe(transformReviewRendition, () => {
	it("offers a standalone drawing as one target and preserves its original pin", async () => {
		const input = publishedPreviewFixture('<svg role="img" aria-label="Sales"><rect width="80" height="100"/></svg>');
		const { targets } = await transformReviewRendition(input);
		assert.ok(targets);
		expect(Array.from(targets.values(), (target) => target.label)).toStrictEqual(["Sales"]);
		const id = targets.keys().next().value;
		assert.ok(id !== undefined);
		const { targets: original } = await transformReviewRendition(input, { originalPin: id });
		expect(original).toStrictEqual(targets);
	});

	it("projects the checked body across inline text, block boundaries and line breaks", async () => {
		const source = publishedPreviewFixture(
			"<title>Ignored</title><p>Pre ca<em>fe</em>́ 🌍</p><p>and<br>🧑‍🚀</p>" +
				"After<style>p{color:red}</style><script>ignored()</script><button>Click</button>End",
		);
		const { text } = await transformReviewRendition(source);
		expect(text).toBe("Pre café 🌍\nand\n🧑‍🚀\nAfter\nInteractive control omitted.\nEnd");
	});

	const structure: unknown = expect.stringMatching(/^[a-f0-9]{64}$/u);
	const scope: unknown = expect.stringMatching(/^[a-f0-9]{64}$/u);
	const data = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
		"base64",
	);
	const changedImage = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=",
		"base64",
	);
	const assets = [
		{ path: "pixel.png", mediaType: "image/png", data },
		{ path: "other.png", mediaType: "image/png", data: changedImage },
	];

	it("distinguishes an image from the block that contains it", async () => {
		const description = "The Moon covers part of the Sun, leaving a bright crescent.";
		const input = publishedPreviewFixture(`<div><img alt="${description}" src="pixel.png"></div>`, assets);
		const { targets } = await transformReviewRendition(input);
		assert.ok(targets);
		expect(Array.from(targets.values(), (target) => target.label)).toStrictEqual([
			description,
			`Image · ${description}`,
		]);
	});

	const images = [
		{ path: "other.png", bytes: data, status: "ambiguous" },
		{ path: "pixel.png", bytes: changedImage, status: "ambiguous" },
		{
			path: "pixel.png",
			bytes: Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAFXRFWHREZXNjcmlwdGlvbgBSZWQgcGl4ZWx9GYQ2AAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
				"base64",
			),
			status: "unique",
		},
	] as const;

	it.each(
		[
			{ tag: "img", html: '<img id="chart" src="pixel.png" alt="Chart">' },
			{ tag: "figure", html: '<figure>FY24<img src="pixel.png"></figure>' },
			{ tag: "figure", html: '<figure>FY24<span><img src="pixel.png" alt="Chart"></span></figure>' },
		].flatMap(({ tag, html }) => images.map(({ path, bytes, status }) => ({ tag, html, path, bytes, status }))),
	)("checks the path and rendered PNG for $html ($path, $status)", async ({ tag, html, path, bytes, status }) => {
		const original = publishedPreviewFixture(html, assets);
		const revised = publishedPreviewFixture(html.replace("pixel.png", path), [
			{ path, mediaType: "image/png", data: bytes },
		]);
		const { placement, ref, position, annotationId } = await placePinAt(original, revised);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, 3, tag]);
		const matches = {
			ambiguous: { kind: "ambiguous", candidates: [nodeId], position },
			unique: { kind: "unique", point: { nodeId, position } },
		};
		expect(placement).toStrictEqual({ annotationId, resolvedAgainst: ref, match: matches[status] });
	});

	it.each([
		{ html: '<h2><img src="pixel.png" alt="Logo"></h2><p>10</p>', index: 1, order: 5, tag: "p" },
		{
			html: '<table><tr id="april"><th><img src="pixel.png" alt="Logo"></th><td>10</td></tr></table>',
			index: 2,
			order: 8,
			tag: "td",
		},
		{ html: '<figure><img src="pixel.png" alt="Logo"><p>10</p></figure>', index: 1, order: 5, tag: "p" },
	])("checks the rendered image in the label or container for $html", async ({ html, index, order, tag }) => {
		const original = publishedPreviewFixture(html, assets);
		const revised = publishedPreviewFixture(html, [{ path: "pixel.png", mediaType: "image/png", data: changedImage }]);
		const { placement, ref, position, annotationId } = await placePinAt(original, revised, index);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, order, tag]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "ambiguous", candidates: [nodeId], position },
		});
	});

	it.each([
		{ tag: "article", index: 3 },
		{ tag: "aside", index: 3 },
		{ tag: "nav", index: 2 },
		{ tag: "section", index: 3 },
		{ tag: "blockquote", index: 3 },
		{ tag: "details", index: 2 },
		{ tag: "dialog", index: 2 },
		{ tag: "fieldset", index: 2 },
		{ tag: "figure", index: 3 },
	])("restores the enclosing heading after leaving $tag", async ({ tag, index }) => {
		const group = (label: string, value: number) => `<h2>${label}</h2><${tag}><h2>Notes</h2></${tag}><p>${value}</p>`;
		const original = publishedPreviewFixture(group("Revenue", 10) + group("Costs", 20));
		const revision = publishedPreviewFixture(group("Revenue", 20) + group("Costs", 10));
		const { placement, ref, position, annotationId } = await placePinAt(original, revision, index);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, 10, "p"]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "ambiguous", candidates: [nodeId], position },
		});
	});

	it.each([
		{ tag: "hgroup", index: 2 },
		{ tag: "header", index: 2 },
		{ tag: "div", index: 3 },
	])("uses the subtitle in <$tag> to distinguish repeated headings", async ({ tag, index }) => {
		const group = (country: string, value: number) =>
			`<${tag}><h2>Revenue</h2><p>${country}</p></${tag}><p>${value}</p>`;
		const original = publishedPreviewFixture(group("UK", 10) + group("US", 20));
		const revised = publishedPreviewFixture(group("UK", 20) + group("US", 10));
		const { placement, ref, position, annotationId } = await placePinAt(original, revised, index);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, 10, "p"]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "ambiguous", candidates: [nodeId], position },
		});
	});

	it.each([
		{
			original:
				"<header><div><h2>Revenue</h2><p>UK</p></div></header><p>10</p><header><div><h2>Costs</h2><p>UK</p></div></header><p>20</p>",
			revision:
				"<header><div><h2>Revenue</h2><p>UK</p></div></header><p>20</p><header><div><h2>Costs</h2><p>UK</p></div></header><p>10</p>",
			index: 3,
			order: 12,
			tag: "p",
		},
		{
			original: '<h2>Revenue</h2><img id="chart" alt="" src="pixel.png"><h2>Cost</h2><img alt="" src="pixel.png">',
			revision: '<h2>Revenue</h2><img alt="" src="pixel.png"><h2>Cost</h2><img id="chart" alt="" src="pixel.png">',
			index: 2,
			order: 6,
			tag: "img",
		},
		{
			original: '<dl id="metrics"><dt>Revenue</dt><dd>10</dd><dt>Cost</dt><dd>20</dd></dl>',
			revision: '<dl id="metrics"><dt>Revenue</dt><dd>20</dd><dt>Cost</dt><dd>10</dd></dl>',
			index: 1,
			order: 7,
			tag: "dd",
		},
		{
			original: '<dl id="metrics"><dt>Revenue</dt><dd id="value">10</dd><dt>Cost</dt><dd>20</dd></dl>',
			revision: '<dl id="metrics"><dt>Revenue</dt><dd>20</dd><dt>Cost</dt><dd id="value">10</dd></dl>',
			index: 1,
			order: 7,
			tag: "dd",
		},
		{
			original: '<details id="metrics"><summary>Revenue</summary><p id="value">10</p></details>',
			revision: '<details id="metrics"><summary>Cost</summary><p id="value">10</p></details>',
			index: 1,
			order: 5,
			tag: "p",
		},
		{
			original: '<figure id="metrics"><figcaption>Revenue</figcaption><p id="value">10</p></figure>',
			revision: '<figure id="metrics"><figcaption>Cost</figcaption><p id="value">10</p></figure>',
			index: 2,
			order: 5,
			tag: "p",
		},
		{
			original:
				'<fieldset id="metrics"><legend>Revenue</legend><div id="current">Amount<p id="value">10</p></div></fieldset>',
			revision:
				'<fieldset id="metrics"><legend>Cost</legend><div id="current">Amount<p id="value">10</p></div></fieldset>',
			index: 1,
			order: 6,
			tag: "p",
		},
		{
			original: '<table id="metrics"><caption>Revenue</caption><tr><td id="value">10</td></tr></table>',
			revision: '<table id="metrics"><caption>Cost</caption><tr><td id="value">10</td></tr></table>',
			index: 2,
			order: 7,
			tag: "td",
		},
		{
			original: '<h2><img src="pixel.png" alt="Logo"></h2><p>10</p><h2><img src="other.png" alt="Logo"></h2><p>20</p>',
			revision: '<h2><img src="pixel.png" alt="Logo"></h2><p>20</p><h2><img src="other.png" alt="Logo"></h2><p>10</p>',
			index: 1,
			order: 8,
			tag: "p",
		},
		{
			original:
				'<header id="revenue"><h2>Amount</h2></header><p>10</p><header id="cost"><h2>Amount</h2></header><p>20</p>',
			revision:
				'<header id="revenue"><h2>Amount</h2></header><p>20</p><header id="cost"><h2>Amount</h2></header><p>10</p>',
			index: 1,
			order: 8,
			tag: "p",
		},
		{
			original: '<section id="group">Revenue<p>10</p></section><section id="group">Cost<p>20</p></section>',
			revision: '<section id="group">Revenue<p>20</p></section><section id="group">Cost<p>10</p></section>',
			index: 1,
			order: 6,
			tag: "p",
		},
		{
			original: "<h2>Revenue</h2><table><tr><td><h2>Notes</h2></td></tr></table><p>10</p>",
			revision: "<h2>Costs</h2><table><tr><td><h2>Notes</h2></td></tr></table><p>10</p>",
			index: 4,
			order: 9,
			tag: "p",
		},
		{
			original: "<h2>Revenue</h2><table><caption><h2>Notes</h2></caption><tr><td>Info</td></tr></table><p>10</p>",
			revision: "<h2>Costs</h2><table><caption><h2>Notes</h2></caption><tr><td>Info</td></tr></table><p>10</p>",
			index: 5,
			order: 10,
			tag: "p",
		},
		{
			original: "<h2>Revenue</h2><ul><li><h2>Notes</h2></li></ul><p>10</p>",
			revision: "<h2>Costs</h2><ul><li><h2>Notes</h2></li></ul><p>10</p>",
			index: 3,
			order: 7,
			tag: "p",
		},
		{
			original: "<h2>Revenue</h2><div><h2>Notes</h2><p>Info</p></div><p>10</p>",
			revision: "<h2>Costs</h2><div><h2>Notes</h2><p>Info</p></div><p>10</p>",
			index: 4,
			order: 7,
			tag: "p",
		},
		{
			original: "<h2>Revenue</h2><aside><h2>Notes</h2><p>10</p></aside>",
			revision: "<h2>Cost</h2><aside><h2>Notes</h2><p>10</p></aside>",
			index: 3,
			order: 6,
			tag: "p",
		},
		{
			original: "<main><p>First</p><p>Second</p></main><p>Outside</p>",
			revision: "<main><p>Outside</p><p>Second</p></main><p>First</p>",
			index: 0,
			order: 6,
			tag: "p",
		},
		{
			original: "<header><h2>Revenue</h2></header><p>10</p><header><h2>Cost</h2></header><p>20</p>",
			revision: "<header><h2>Revenue</h2></header><p>20</p><header><h2>Cost</h2></header><p>10</p>",
			index: 1,
			order: 8,
			tag: "p",
		},
		{
			original: "<div><span><h2>Revenue</h2></span></div><p>10</p>",
			revision: "<div><span><h2>Cost</h2></span></div><p>10</p>",
			index: 2,
			order: 6,
			tag: "p",
		},
		{
			original: "<hgroup><h2>Revenue</h2><p>April</p></hgroup><p>10</p>",
			revision: "<hgroup><h2>Costs</h2><p>April</p></hgroup><p>10</p>",
			index: 2,
			order: 6,
			tag: "p",
		},
		{
			original: '<figure id="chart">FY24<img src="pixel.png" alt="Chart"><img src="other.png" alt="Chart"></figure>',
			revision: '<figure id="chart">FY24<img src="other.png" alt="Chart"><img src="pixel.png" alt="Chart"></figure>',
			index: 0,
			order: 3,
			tag: "figure",
		},
		{
			original: "<dl><dt>Revenue</dt><dd>10</dd><dt>Cost</dt><dd>20</dd></dl>",
			revision: "<dl><dt>Revenue</dt><dd>20</dd><dt>Cost</dt><dd>10</dd></dl>",
			index: 1,
			order: 7,
			tag: "dd",
		},
		{
			original:
				"<details><summary>Revenue</summary><p>10</p></details><details><summary>Cost</summary><p>20</p></details>",
			revision:
				"<details><summary>Revenue</summary><p>20</p></details><details><summary>Cost</summary><p>10</p></details>",
			index: 1,
			order: 8,
			tag: "p",
		},
		{
			original:
				"<section><header><h2>Revenue</h2></header><p>10</p></section><section><header><h2>Cost</h2></header><p>20</p></section>",
			revision:
				"<section><header><h2>Revenue</h2></header><p>20</p></section><section><header><h2>Cost</h2></header><p>10</p></section>",
			index: 2,
			order: 10,
			tag: "p",
		},
		{
			original:
				"<table><caption>Revenue</caption><tr><th>April</th><td>10</td></tr></table><table><caption>Cost</caption><tr><th>April</th><td>20</td></tr></table>",
			revision:
				"<table><caption>Revenue</caption><tr><th>April</th><td>20</td></tr></table><table><caption>Cost</caption><tr><th>April</th><td>10</td></tr></table>",
			index: 3,
			order: 14,
			tag: "td",
		},
		{
			original: '<p>10</p><p id="cost">20</p>',
			revision: '<p>20</p><p id="cost">10</p>',
			index: 0,
			order: 4,
			tag: "p",
		},
		{
			original: "<section><h2>Revenue</h2><p>10</p></section><section><h2>Cost</h2><p>20</p></section>",
			revision: "<section><h2>Revenue</h2><p>20</p></section><section><h2>Cost</h2><p>10</p></section>",
			index: 2,
			order: 8,
			tag: "p",
		},
		{
			original: "<h2>Revenue</h2><section>Amount<p>10</p></section>",
			revision: "<h2>Cost</h2><section>Amount<p>10</p></section>",
			index: 2,
			order: 5,
			tag: "p",
		},
		{
			original: "<table><tr><th>Revenue</th><th>Cost</th></tr><tr><td>10</td><td>20</td></tr></table>",
			revision: "<table><tr><th>Revenue</th><th>Cost</th></tr><tr><td>20</td><td>10</td></tr></table>",
			index: 3,
			order: 10,
			tag: "td",
		},
		{
			original: "<table><tr><th>April</th><td>10</td><td>20</td></tr></table>",
			revision: "<table><tr><th>April</th><td>20</td><td>10</td></tr></table>",
			index: 2,
			order: 8,
			tag: "td",
		},
		{
			original: '<table><tr><th>April</th><td colspan="2">10</td><td>20</td></tr></table>',
			revision: '<table><tr><th>April</th><td colspan="2">10</td><td>30</td></tr></table>',
			index: 2,
			order: 7,
			tag: "td",
		},
		{
			original:
				'<table><tr id="revenue"><th>Revenue</th><td>10</td></tr><tr id="cost"><th>Cost</th><td>20</td></tr></table>',
			revision:
				'<table><tr id="revenue"><th>Revenue</th><td>20</td></tr><tr id="cost"><th>Cost</th><td>10</td></tr></table>',
			index: 2,
			order: 10,
			tag: "td",
		},
		{
			original: "<table><tr><th>Revenue</th><td>10</td></tr><tr><th>Cost</th><td>20</td></tr></table>",
			revision: "<table><tr><th>Revenue</th><td>20</td></tr><tr><th>Cost</th><td>10</td></tr></table>",
			index: 2,
			order: 10,
			tag: "td",
		},
		{
			original: '<section id="revenue"><div id="chart">Amount<p id="value">10</p></div></section>',
			revision: '<section id="cost"><div id="chart">Amount<p id="value">10</p></div></section>',
			index: 2,
			order: 5,
			tag: "p",
		},
		{
			original: '<p>Sales<meter value="0.9" aria-label="Q4 actual"></meter></p>',
			revision: '<p>Q4 sales<meter value="0.9" aria-label="Q4 actual"></meter></p><p>Sales</p>',
			index: 0,
			order: 5,
			tag: "p",
		},
		{
			original: '<p>Sales<meter value="0.9" aria-label="Q4 actual"></meter></p>',
			revision: '<p>Sales<meter value="0.6" aria-label="Q4 actual"></meter></p>',
			index: 0,
			order: 3,
			tag: "p",
		},
		{
			original: "<p>Amount 10<sup>3</sup></p>",
			revision: "<p>Amount 10<sup>4</sup></p><p>Amount 103</p>",
			index: 0,
			order: 5,
			tag: "p",
		},
		{
			original: '<figure>Sales<img src="pixel.png"></figure>',
			revision: '<figure>Sales<img src="other.png"></figure>',
			index: 0,
			order: 3,
			tag: "figure",
		},
		{
			original: '<img src="pixel.png" alt="Sales">',
			revision: '<img alt="Sales"><p>Sales</p>',
			index: 0,
			order: 4,
			tag: "p",
		},
		{
			original: '<figure>Current<img src="pixel.png" alt="Chart"></figure><figure>Forecast<img alt="Chart"></figure>',
			revision: '<figure>Current<img alt="Chart"></figure><figure>Forecast<img src="pixel.png" alt="Chart"></figure>',
			index: 2,
			order: 6,
			tag: "img",
		},
		{
			original: '<img src="pixel.png" alt="Sales">',
			revision: '<img alt=" Sales "><img src="pixel.png" alt="Sales">',
			index: 0,
			order: 4,
			tag: "img",
		},
		{
			original: '<img alt="Sales"><img src="pixel.png" alt="Sales">',
			revision: '<img src="pixel.png" alt="Sales">',
			index: 0,
			order: 3,
			tag: "img",
		},
		{
			original: '<figure>Trends<img alt="Sales"></figure>',
			revision: "<figure>Trends Sales</figure>",
			index: 0,
			order: 3,
			tag: "figure",
		},
		{
			original: "<pre>if ok:\n    x()\n    y()</pre>",
			revision: "<pre>if ok:\n    x()\n    y(42)</pre><pre>if ok:\n    x()\ny()</pre>",
			index: 0,
			order: 4,
			tag: "pre",
		},
	])("requires confirmation after changes to $original", async ({ original, revision, index, order, tag }) => {
		const { placement, ref, position, annotationId } = await placePinAt(
			publishedPreviewFixture(original, assets),
			publishedPreviewFixture(revision, assets),
			index,
		);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, order, tag]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "ambiguous", candidates: [nodeId], position },
		});
	});

	it.each([
		{
			original: '<h2>Revenue</h2><p id="metric">10</p><h2>Cost</h2><p>10</p>',
			revision: '<h2>Revenue</h2><p>10</p><h2>Cost</h2><p id="metric">10</p>',
			index: 1,
			orders: [4, 6],
		},
		{
			original: '<section><h2>Revenue</h2><p id="metric">10</p></section><section><h2>Cost</h2><p>10</p></section>',
			revision: '<section><h2>Revenue</h2><p>10</p></section><section><h2>Cost</h2><p id="metric">10</p></section>',
			index: 2,
			orders: [5, 8],
		},
		{
			original: '<h2>Revenue</h2><p id="metric">10</p><h2>Cost</h2><p>10</p>',
			revision: '<h2>Revenue</h2><p>20</p><h2>Cost</h2><p id="metric">10</p>',
			index: 1,
			orders: [6],
		},
		{
			original: '<h2>Revenue</h2><p id="metric">10</p><h2>Cost</h2><p>20</p>',
			revision: '<h2>Cost</h2><p id="metric">10</p><h2>Sales</h2><p>10</p>',
			index: 1,
			orders: [4, 6],
		},
	])(
		"requires confirmation for repeated text when an ID changes scope in $revision",
		async ({ original, revision, index, orders }) => {
			const { placement, ref, position, annotationId } = await placePinAt(
				publishedPreviewFixture(original),
				publishedPreviewFixture(revision),
				index,
			);
			const candidates = orders.map((order) => reviewDigest(["pi-artefacts:rendition-node:v1", ref, order, "p"]));
			expect(placement).toStrictEqual({
				annotationId,
				resolvedAgainst: ref,
				match: { kind: "ambiguous", candidates, position },
			});
		},
	);

	it.each([
		{ index: 2, order: 4, tag: "h2" },
		{ index: 3, order: 6, tag: "blockquote" },
	])("keeps a pin on the $tag when its peer headings change", async ({ index, order, tag }) => {
		const original = publishedPreviewFixture(
			'<h1>Harbour walking routes</h1><h2>Field review</h2><h2>Ferry times</h2><blockquote id="safety-note">Read the harbour safety note</blockquote>',
		);
		const revised = publishedPreviewFixture(
			'<h1>Harbour walking routes</h1><h2>Ferry times</h2><h2>New route</h2><blockquote id="safety-note">Read the harbour safety note</blockquote>',
		);
		const { placement, ref, position, annotationId } = await placePinAt(original, revised, index);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, order, tag]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "unique", point: { nodeId, position } },
		});
	});

	it.each([
		{
			original: '<dl id="metrics"><dt>Revenue</dt><dd id="value">10</dd></dl>',
			revision: '<p>Report</p><dl id="metrics"><dt>Revenue</dt><dd id="value">10</dd></dl>',
			index: 1,
			order: 6,
			tag: "dd",
		},
		{
			original: "<div><h1>Report</h1><p>Annual summary</p><script>let value = 10</script></div>",
			revision: "<div><h1>Report</h1><p>Annual summary</p><script>let value = 20</script></div>",
			index: 2,
			order: 5,
			tag: "p",
		},
		{
			original: '<div id="app"><h1>Report</h1><p>Annual summary</p><script>let value = 10</script></div>',
			revision: '<div id="app"><h1>Report</h1><p>Annual summary</p><script>let value = 20</script></div>',
			index: 2,
			order: 5,
			tag: "p",
		},
		{
			original: '<main><article id="report"><h1>Report</h1><p>Annual summary</p><p>Footnote 10</p></article></main>',
			revision: '<main><article id="report"><h1>Report</h1><p>Annual summary</p><p>Footnote 20</p></article></main>',
			index: 2,
			order: 6,
			tag: "p",
		},
		{
			original: '<p id="note">Revenue</p><p id="note">Cost</p>',
			revision: '<p id="note">Revenue</p>',
			index: 0,
			order: 3,
			tag: "p",
		},
		{
			original: '<h2>Test</h2><p id="note">Revenue</p><p id="note">Cost</p>',
			revision: '<h2>Test</h2><p id="note">Revenue</p>',
			index: 1,
			order: 4,
			tag: "p",
		},
		{
			original: "<main><p>First</p><p>Second</p></main>",
			revision: "<main><p>First</p><p>Second</p></main><script></script>",
			index: 0,
			order: 4,
			tag: "p",
		},
		{
			original: "<h2>Revenue</h2><aside><h2>Notes</h2></aside><p>10</p>",
			revision: "<h2>Revenue</h2><aside><h2>Appendix</h2></aside><p>10</p>",
			index: 3,
			order: 6,
			tag: "p",
		},
		{ original: "<h2>First</h2><h2>Ferry</h2>", revision: "<h2>Ferry</h2>", index: 1, order: 3, tag: "h2" },
		{
			original: "<main><section>Revenue<p>10</p></section><section>Old</section></main>",
			revision: "<main><section>New</section><section>Revenue<p>10</p></section></main>",
			index: 1,
			order: 6,
			tag: "p",
		},
	])("keeps a unique match after unrelated edits to $original", async ({ original, revision, index, order, tag }) => {
		const { placement, ref, position, annotationId } = await placePinAt(
			publishedPreviewFixture(original),
			publishedPreviewFixture(revision),
			index,
		);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, order, tag]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "unique", point: { nodeId, position } },
		});
	});

	it("keeps a pin when the same row moves and another cell changes", async () => {
		const original = publishedPreviewFixture(
			'<table><tr id="revenue"><th>Revenue</th><td>10</td><td>20</td></tr></table>',
		);
		const revised = publishedPreviewFixture(
			'<table><tr><th>Cost</th><td>30</td></tr><tr id="revenue"><th>Revenue</th><td>10</td><td>40</td></tr></table>',
		);
		const { placement, ref, position, annotationId } = await placePinAt(original, revised, 2);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, 10, "td"]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "unique", point: { nodeId, position } },
		});
	});

	it("keeps a pin when only sibling content, attribute order and comments change", async () => {
		const original = publishedPreviewFixture(
			'<p>Sales<meter value="0.9" aria-label="Q4 actual"></meter></p><p>Old</p>',
		);
		const revised = publishedPreviewFixture(
			'<p>New</p><p>Sales<!--annotation--><meter aria-label="Q4 actual" value="0.9"></meter></p>',
		);
		const { placement, ref, position, annotationId } = await placePinAt(original, revised);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, 4, "p"]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "unique", point: { nodeId, position } },
		});
	});

	it("keeps a pin on the Sales figure when only the Losses image renders in the revision", async () => {
		const original = publishedPreviewFixture(
			'<figure>Trends<img src="pixel.png" alt="Sales"></figure><figure>Trends<img alt="Losses"></figure>',
			assets,
		);
		const revised = publishedPreviewFixture(
			'<figure>Trends<img alt="Sales"></figure><figure>Trends<img src="pixel.png" alt="Losses"></figure>',
			assets,
		);
		const { placement, ref, position, annotationId } = await placePinAt(original, revised);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, 3, "figure"]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "unique", point: { nodeId, position } },
		});
	});

	it("excludes generated omission notices from pin evidence and preserves authored text", async () => {
		const snapshot = publishedPreviewFixture(
			'<section><button>Delete</button></section><aside><input type="number"></aside>' +
				'<div>Before<img alt="Photo">After</div><p>Interactive control omitted.</p>' +
				'<figure>Trends<img alt="Sales"></figure><figure>Trends<img alt="Losses"></figure><div><img></div>',
		);
		const { targets } = await transformReviewRendition(snapshot);
		assert.ok(targets);
		expect([...targets.values()]).toStrictEqual([
			{ structure, label: "Section" },
			{ structure, label: "Aside" },
			{
				structure,
				label: "Before Photo After",
				context: fingerprint("Before Photo After"),
			},
			{
				structure,
				label: "Interactive control omitted.",
				context: fingerprint("Interactive control omitted."),
			},
			{
				structure,
				label: "Trends Sales",
				context: fingerprint("Trends Sales"),
			},
			{
				structure,
				label: "Trends Losses",
				context: fingerprint("Trends Losses"),
			},
			{ structure, label: "Block" },
		]);
	});

	it("omits hidden meter fallback content from pin targets and context", async () => {
		const snapshot = publishedPreviewFixture(
			'<p>Station <meter value="0.9">90<strong> trips</strong></meter>90</p><meter value="0.6"><blockquote>Fallback</blockquote></meter>',
		);
		const { targets } = await transformReviewRendition(snapshot);
		const key = reviewDigest(["pi-artefacts:rendition-node:v1", snapshot.version.ref, 3, "p"]);
		expect(targets).toStrictEqual(
			new Map([[key, { structure, label: "Station 90", context: fingerprint("Station 90") }]]),
		);
	});

	it("takes trusted text only from within the marked element after HTML tree repair", async () => {
		const snapshot = publishedPreviewFixture(
			'<p id="example">Retained text <kbd>Displaced key</kbd> Trailing text</p><p>Next paragraph</p>',
		);
		const { targets } = await transformReviewRendition(snapshot);
		const key = (order: number) => reviewDigest(["pi-artefacts:rendition-node:v1", snapshot.version.ref, order, "p"]);
		expect(targets).toStrictEqual(
			new Map([
				[
					key(3),
					{
						structure,
						authorId: fingerprint("example"),
						label: "Retained text",
						context: fingerprint("Retained text"),
					},
				],
				[key(5), { structure, label: "Next paragraph", context: fingerprint("Next paragraph") }],
			]),
		);
	});

	it("keeps inline words together and retains rendered separators after leading whitespace", async () => {
		const snapshot = publishedPreviewFixture(
			`<h2 id="headline">${" ".repeat(600)}Q<strong>1</strong><br>Revenue <em>and</em> costs</h2>` +
				'<section id="results"><p>Actual</p><p>Forecast</p><table><tr><td>10</td><td>20</td></tr></table></section>',
		);
		const { targets } = await transformReviewRendition(snapshot);
		const key = (order: number, tag: string) =>
			reviewDigest(["pi-artefacts:rendition-node:v1", snapshot.version.ref, order, tag]);
		expect([targets?.get(key(3, "h2")), targets?.get(key(7, "section"))]).toStrictEqual([
			{
				structure,
				authorId: fingerprint("headline"),
				label: "Q1 Revenue and costs",
				context: fingerprint("Q1 Revenue and costs"),
			},
			{
				structure,
				scope,
				authorId: fingerprint("results"),
				label: "Actual Forecast 10 20",
				context: fingerprint("Actual Forecast 10 20"),
			},
		]);
	});

	it("keeps only unambiguous marks in the parsed rendition", () => {
		const source = parseFragment('<p id="one">First</p><p>Second</p><p>Third</p>');
		const inventory = new RenditionTargets(publishedPreviewFixture("<p>Example</p>").version.ref, source);
		const marks: string[] = [];
		for (const node of source.childNodes.filter((child) => tree.isElementNode(child))) {
			inventory.add(node.tagName, node, (nodeId) => {
				marks.push(nodeId);
			});
		}
		const [one, two] = marks;
		expect(marks).toHaveLength(3);
		assert.ok(one !== undefined);
		assert.ok(two !== undefined);
		const rendition = parseFragment(
			`<p data-review-node="${one}">Rendered first</p><p data-review-node="${two}">Rendered second</p><p data-review-node="${two}">Repeated second</p>`,
		);
		expect(inventory.inventory(rendition)).toStrictEqual(
			new Map([
				[
					one,
					{
						structure,
						authorId: fingerprint("one"),
						label: "Rendered first",
						context: fingerprint("Rendered first"),
					},
				],
			]),
		);
	});

	it.each([
		{
			original: '<hr id="chart">',
			revision: '<p id="chart">Revenue</p>',
			candidates: ["p"],
		},
		{
			original: '<h1 id="chart">Sales</h1>',
			revision: '<p id="chart">Sales</p>',
			candidates: ["p"],
		},
		{
			original: `<p id="${"x".repeat(129)}">Revenue</p>`,
			revision: `<p id="${"x".repeat(129)}">Costs</p><p id="different">Revenue</p>`,
			candidates: ["p", "p"],
		},
		{
			original: '<p id="chart">Revenue\u0001</p>',
			revision: '<p id="chart">Costs</p>',
			candidates: ["p"],
		},
		{
			original: '<p id="chart\u0001">Revenue</p>',
			revision: '<p id="chart\u0001">Costs</p><p id="chart">Revenue</p>',
			candidates: ["p", "p"],
		},
		{
			original: '<hr id="chart"><hr id="chart">',
			revision: '<hr id="chart"><hr id="chart">',
			candidates: ["hr", "hr"],
		},
		{
			original: '<hr id="chart"><hr id="chart">',
			revision: '<hr id="chart">',
			candidates: ["hr"],
		},
		{
			original: '<hr id="chart">',
			revision: '<hr id="chart"><hr id="chart">',
			candidates: ["hr", "hr"],
		},
		{
			original: '<hr id="chart">',
			revision: '<hr id="chart"><script id="chart"></script>',
			candidates: ["hr"],
		},
		{
			original: '<p id="chart">Revenue</p>',
			revision: '<p id="chart">Costs</p><hr id="chart"><p id="other">Revenue</p>',
			candidates: ["p", "hr", "p"],
		},
	])("requires confirmation for $original revised to $revision", async ({ original, revision, candidates }) => {
		const { placement, ref, position, annotationId } = await placePinAt(
			publishedPreviewFixture(original),
			publishedPreviewFixture(revision),
		);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: {
				kind: "ambiguous",
				position,
				candidates: candidates.map((tag, index) =>
					reviewDigest(["pi-artefacts:rendition-node:v1", ref, index + 3, tag]),
				),
			},
		});
	});

	it("distinguishes targets beyond the displayed prefix", async () => {
		const prefix = "x".repeat(160);
		const original = publishedPreviewFixture(`<p>${prefix} Sales</p>`);
		const revised = publishedPreviewFixture(`<p>${prefix} Losses</p><p>${prefix} Sales</p>`);
		const { placement, ref, position, annotationId } = await placePinAt(original, revised);
		const nodeId = reviewDigest(["pi-artefacts:rendition-node:v1", ref, 4, "p"]);
		expect(placement).toStrictEqual({
			annotationId,
			resolvedAgainst: ref,
			match: { kind: "unique", point: { nodeId, position } },
		});
	});

	it("derives exact node keys independently of author IDs and distinguishes duplicate IDs", async () => {
		const original = publishedPreviewFixture(`<h1 id="report">My report</h1><p id="repeated">First</p>
<p id="repeated">Second</p><hr><p id="${"x".repeat(129)}">${"hello ".repeat(40)}end</p>`);
		const later = { ...original, version: { ...original.version, ref: { ...original.version.ref, version: 2 } } };
		const first = await transformReviewRendition(original);
		const reopened = await transformReviewRendition(original);
		const revised = await transformReviewRendition(later);
		const { targets } = first;
		const { targets: revisedTargets } = revised;
		assert.ok(targets !== undefined);
		assert.ok(revisedTargets !== undefined);
		expect([...targets.values()]).toStrictEqual([
			{
				structure,
				authorId: fingerprint("report"),
				label: "My report",
				context: fingerprint("My report"),
			},
			{
				structure,
				scope,
				authorId: fingerprint("repeated", false),
				label: "First",
				context: fingerprint("First"),
			},
			{
				structure,
				scope,
				authorId: fingerprint("repeated", false),
				label: "Second",
				context: fingerprint("Second"),
			},
			{ structure, scope, label: "Horizontal rule" },
			{
				structure,
				scope,
				label: `${"hello ".repeat(10)}hel…`,
				authorId: { digest: createHash("sha256").update("x".repeat(129)).digest("hex"), unique: true },
				context: fingerprint(`${"hello ".repeat(40)}end`, true, `${"hello ".repeat(26)}hell`),
			},
		]);
		expect(reopened.targets).toStrictEqual(first.targets);
		expect([...targets.keys()].filter((key) => revisedTargets.has(key))).toStrictEqual([]);
	});

	it("distinguishes repeated and truncated context from complete text at the limit", async () => {
		const text = "z".repeat(64) + "🐦".repeat(48);
		const snapshot = publishedPreviewFixture(
			`<section><p>Total</p></section><p>${text} </p><p>${"x".repeat(160)} more</p><p>${"y".repeat(160)}<em>more</em></p>`,
		);
		const { targets } = await transformReviewRendition(snapshot);
		assert.ok(targets);
		expect([...targets.values()]).toStrictEqual([
			{ structure, label: "Total", context: fingerprint("Total", false) },
			{ structure, scope, label: "Total", context: fingerprint("Total", false) },
			{ structure, label: `${"z".repeat(63)}…`, context: fingerprint(text) },
			{
				structure,
				label: `${"x".repeat(63)}…`,
				context: fingerprint(`${"x".repeat(160)} more`, true, "x".repeat(160)),
			},
			{
				structure,
				label: `${"y".repeat(63)}…`,
				context: fingerprint(`${"y".repeat(160)}more`, true, "y".repeat(160)),
			},
		]);
	});
});
