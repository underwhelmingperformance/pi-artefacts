import { renderToString } from "katex";

import type { OfflineLibraryEntrypoints } from "../../src/offline-libraries/assets.ts";

export function fixtureDocuments(entrypoints: OfflineLibraryEntrypoints): ReadonlyMap<string, string> {
	function document(body: string, script: string, assets: readonly (keyof OfflineLibraryEntrypoints)[]): string {
		const resources = assets.map((key) => {
			const path = `/assets/${entrypoints[key]}`;
			return path.endsWith(".css") ? `<link rel="stylesheet" href="${path}">` : `<script src="${path}"></script>`;
		});
		return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Offline asset fixture</title>
			<link rel="icon" href="data:,">${resources.join("\n")}</head><body>${body}
			<output id="state">pending</output><script>
			(async () => { ${script}; await document.fonts.ready; document.querySelector('#state').textContent = 'ready'; })()
			.catch(error => { document.querySelector('#state').textContent = 'failed: ' + error.stack; });
			</script></body></html>`;
	}
	const documents = new Map<string, string>();
	for (const legacy of [false, true]) {
		documents.set(
			legacy ? "/mermaid-maths" : "/mermaid",
			document(
				'<pre id="diagram-source">graph TD; A[Start] --> B[Finish]</pre><div id="diagram"></div>',
				`mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 32768,
					maxEdges: 500, forceLegacyMathML: ${legacy} });
				const source = ${legacy ? "'graph TD; A[\"$$x^2$$\"] --> B[Finish]'" : "document.querySelector('#diagram-source').textContent"};
				const result = await mermaid.render('offline-diagram', source);
				document.querySelector('#diagram').innerHTML = result.svg;`,
				legacy ? ["katexCss", "mermaid"] : ["mermaid"],
			),
		);
	}
	documents.set(
		"/chart",
		document(
			'<canvas id="chart" width="320" height="200" aria-label="Values 2 and 4"></canvas>',
			`new Chart(document.querySelector('#chart'), { type: 'bar',
				data: { labels: ['First', 'Second'], datasets: [{ data: [2, 4], backgroundColor: '#ff0000' }] },
				options: { responsive: false, animation: false, devicePixelRatio: 1,
					plugins: { legend: { display: false } }, scales: { y: { min: 0, max: 4 } } } });`,
			["chartjs"],
		),
	);
	documents.set(
		"/d3",
		document(
			'<svg id="bars" width="200" height="100" role="img" aria-label="Three bars"></svg>',
			`d3.select('#bars').selectAll('rect').data([2, 4, 6]).join('rect')
				.attr('x', (_, index) => index * 30).attr('y', value => 100 - value * 10)
				.attr('width', 20).attr('height', value => value * 10).attr('fill', 'steelblue');`,
			["d3"],
		),
	);
	for (const scheme of ["Light", "Dark"] as const) {
		documents.set(
			`/highlight-${scheme.toLowerCase()}`,
			document(
				'<pre><code id="code" class="language-javascript">const answer = 42;</code></pre>' +
					'<pre><code id="diff" class="language-diff">- old\n+ new</code></pre>',
				"hljs.highlightAll();",
				["highlight", scheme === "Light" ? "highlightLightCss" : "highlightDarkCss"],
			),
		);
	}
	documents.set(
		"/maths",
		document(
			`<div id="server-maths">${renderToString("x^2", { throwOnError: true })}</div><div id="client-maths"></div>`,
			"katex.render('x^2', document.querySelector('#client-maths'), { throwOnError: true });",
			["katexCss", "katex"],
		),
	);
	return documents;
}
