import { capturePosition, restorePosition } from "./reading-position.ts";

if (!Object.is(parent, globalThis) && document.currentScript) {
	const { following } = document.currentScript.dataset;
	if (following !== undefined) {
		addEventListener("keydown", (event) => {
			if (event.isTrusted && event.key === "Escape" && !event.repeat && document.hasFocus()) {
				event.preventDefault();
				parent.postMessage("follow-escape", location.origin);
			}
		});
		addEventListener("message", (event) => {
			const data: unknown = event.data;
			const { ports } = event;
			const [reply] = ports;
			if (
				event.source !== parent ||
				event.origin !== location.origin ||
				!reply ||
				typeof data !== "object" ||
				data === null ||
				!("version" in data) ||
				(following !== "unavailable" && data.version !== following)
			) {
				return;
			}
			if (following === "unavailable") {
				reply.postMessage("unavailable", []);
				return;
			}
			if ("position" in data) {
				const restore = () => {
					if (innerWidth === 0 || innerHeight === 0) {
						addEventListener("resize", restore, { once: true });
						return;
					}
					restorePosition(data.position);
					reply.postMessage("ready", []);
				};
				restore();
				return;
			}
			reply.postMessage(capturePosition(), []);
		});
	}
}
