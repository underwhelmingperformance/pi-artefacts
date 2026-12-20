function enforcedPolicy(): boolean {
	if (
		globalThis.parent === document.defaultView ||
		globalThis.origin !== "null" ||
		typeof ReportingObserver !== "function" ||
		typeof RTCPeerConnection !== "function"
	) {
		return false;
	}
	const { policy } = document.documentElement.dataset;
	if (policy === undefined) {
		return false;
	}
	const observer = new ReportingObserver(() => {}, { types: ["connection-allowlist"] });
	try {
		observer.observe();
		// Chromium queues the enforcement report synchronously at construction. No ICE servers or peer are needed.
		new RTCPeerConnection({ iceServers: [] }).close();
		return observer.takeRecords().some((report) => {
			const body: unknown = report.body;
			return (
				report.type === "connection-allowlist" &&
				typeof body === "object" &&
				body !== null &&
				"disposition" in body &&
				body.disposition === "enforce" &&
				"connection" in body &&
				body.connection === "webrtc" &&
				"allowlist" in body &&
				Array.isArray(body.allowlist) &&
				JSON.stringify(body.allowlist) === policy
			);
		});
	} catch {
		return false;
	} finally {
		observer.disconnect();
	}
}

async function showDocument() {
	const status = document.querySelector<HTMLElement>("[role=status]");
	if (!status) {
		return;
	}
	const refuse = (message: string) => {
		status.dataset["refused"] = "";
		status.textContent = message;
	};
	if (!enforcedPolicy()) {
		refuse(
			"Scripts remain off. This browser could not confirm network isolation. Close this preview to return to the document.",
		);
		return;
	}
	try {
		const response = await fetch("../document", { credentials: "omit", cache: "no-store", redirect: "error" });
		if (response.ok) {
			const html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await response.arrayBuffer());
			const frame = document.createElement("iframe");
			frame.title = "Published document";
			frame.setAttribute("sandbox", "allow-scripts");
			frame.referrerPolicy = "no-referrer";
			// A srcdoc frame inherits the enclosing response's network restrictions and resolves relative assets against its URL.
			frame.srcdoc = html;
			status.replaceWith(frame);
			return;
		}
	} catch {
		refuse("Scripts remain off. Could not read this version. Close this preview and try again.");
		return;
	}
	refuse("Scripts remain off. This version is no longer available.");
}

document.addEventListener(
	"DOMContentLoaded",
	() => {
		void showDocument();
	},
	{ once: true },
);
