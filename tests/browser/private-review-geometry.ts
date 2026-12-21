export const geometryDocuments = {
	"labelled-bars":
		'<style>main{display:grid;width:400px}svg,span{grid-column:1;grid-row:1}span{align-self:center;justify-self:center;background:white}</style><main><svg width="400" height="180" aria-label="Sales chart"><rect width="180" height="90" fill="blue"/><rect x="205" width="180" height="150" fill="orange"/></svg><span>Sales</span></main>',
	"covered-price": `<style>main{display:grid}p{grid-column:1;grid-row:1;background:white}</style><svg width="0" height="0"><defs><clipPath id="empty"><rect width="0" height="0"/></clipPath></defs></svg>
		<p style="clip-path:url(#empty)">Clipped paragraph</p><main><p>Old price £49</p><p>Current price £29</p></main>`,
	chart: `<h1>Cycle journeys</h1>
			<figure><figcaption>Journeys per day by route</figcaption>
			<details><summary>Canal <meter aria-label="Canal journeys" max="100" value="60"></meter> 60</summary>
				<p>Canal eastbound 38</p><p>Canal westbound 22</p></details>
			<details><summary>Station <meter aria-label="Station journeys" max="100" value="90"></meter> 90</summary>
				<p id="station-in">Station inbound 55</p><p>Station outbound 35</p></details></figure>`,
	"long-pick-labels": `<h2>Market movement matrix: ${"MMMMMMMM ".repeat(4).trimEnd()}</h2>
<h2>Wholesale week overview: ${"WWWWWWWW ".repeat(4).trimEnd()}</h2>`,
	"empty-boxes": "<main><div></div><section><div></div></section></main>",
	"collapsed-target": `<details>${"<br>".repeat(60)}<p>Collapsed and below the fold</p></details>`,
};
