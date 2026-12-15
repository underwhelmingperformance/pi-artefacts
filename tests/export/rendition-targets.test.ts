import assert from "node:assert/strict";

import { defaultTreeAdapter as tree, parseFragment } from "parse5";
import { describe, expect, it } from "vitest";

import { reviewDigest } from "../../src/domain/review-journal.ts";
import { RenditionTargets } from "../../src/export/rendition-targets.ts";
import { transformReviewRendition } from "../../src/export/static-html.ts";
import { publishedPreviewFixture } from "../server/published-preview-fixture.ts";

describe(transformReviewRendition, () => {
	it("omits hidden meter fallback content from pin targets and context", async () => {
		const snapshot = publishedPreviewFixture(
			'<p>Station <meter value="0.9">90<strong> trips</strong></meter>90</p><meter value="0.6"><blockquote>Fallback</blockquote></meter>',
		);
		const { targets } = await transformReviewRendition(snapshot);
		const key = reviewDigest(["pi-artefacts:rendition-node:v1", snapshot.version.ref, 3, "p"]);
		expect(targets).toStrictEqual(new Map([[key, { label: "Station 90", context: "Station 90" }]]));
	});

	it("takes trusted text only from within the marked element after HTML tree repair", async () => {
		const snapshot = publishedPreviewFixture(
			'<p id="example">Retained text <kbd>Displaced key</kbd> Trailing text</p><p>Next paragraph</p>',
		);
		const { targets } = await transformReviewRendition(snapshot);
		const key = (order: number) => reviewDigest(["pi-artefacts:rendition-node:v1", snapshot.version.ref, order, "p"]);
		expect(targets).toStrictEqual(
			new Map([
				[key(3), { stableId: "example", label: "Retained text", context: "Retained text" }],
				[key(5), { label: "Next paragraph", context: "Next paragraph" }],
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
			{ stableId: "headline", label: "Q1 Revenue and costs", context: "Q1 Revenue and costs" },
			{ stableId: "results", label: "Actual Forecast 10 20", context: "Actual Forecast 10 20" },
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
			new Map([[one, { stableId: "one", label: "Rendered first", context: "Rendered first" }]]),
		);
	});

	it("derives exact node keys independently of author IDs and retains only unique bounded evidence", async () => {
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
			{ stableId: "report", label: "My report", context: "My report" },
			{ label: "First", context: "First" },
			{ label: "Second", context: "Second" },
			{ label: "Horizontal rule" },
			{ label: `${"hello ".repeat(10)}hel…`, context: `${"hello ".repeat(26)}hell` },
		]);
		expect(reopened.targets).toStrictEqual(first.targets);
		expect([...targets.keys()].filter((key) => revisedTargets.has(key))).toStrictEqual([]);
	});
});
