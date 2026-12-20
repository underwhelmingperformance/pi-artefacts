export const pathOriginal = `<h1>Harbour walking routes</h1><h2>Field review</h2><p>Access report draft</p>
<h2 id="step-free">Step-free access</h2><p>Old map</p><h2>Ferry times</h2><p>Saturday sailings only.</p>
<h2 id="east-gate">Gate hours</h2><p>Opens at six.</p><h2>Closed path</h2><p>Former estuary trail.</p>
<blockquote id="safety-note">Read the harbour safety note</blockquote>`;
const pathLater = `<h1>Harbour walking routes</h1><p>Field report</p>
<div><div>Field review</div></div><p>North quay access notes.</p><h2>Field review</h2><p>East quay access notes.</p>
<h2>Ferry times</h2><p>Saturday sailings only.</p><h2>New route</h2><p>Follow the towpath.</p>
<h2 id="step-free">Step-free access</h2><details open><summary>Map details</summary><p>Updated map</p></details><h2 id="east-gate">Information kiosk</h2>
<pre>Har<b>bo</b>ur conditions${" Harbour conditions".repeat(20)}\n${"Harbour conditions\n".repeat(59)}</pre><h2>Field review</h2><p>West quay access notes.</p>
<blockquote id="safety-note">Read the harbour safety note</blockquote><blockquote>${"Additional harbour safety advice. ".repeat(32)}</blockquote>`;

export function laterPreviewEntry(shape: unknown): string {
	if (shape === "targetless") {
		return "<main><span>Route preview without targets</span></main>";
	}
	return shape === "source-only" ? pathLater.padEnd(262_145, " ") : pathLater;
}
