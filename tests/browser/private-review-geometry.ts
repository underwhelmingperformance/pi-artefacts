export const geometryDocuments = {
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
