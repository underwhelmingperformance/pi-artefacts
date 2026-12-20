import { data, element, preventRepeatedActivation } from "./viewer-dom.ts";

export function mountExport() {
	const view = document.querySelector("#render-export");
	if (!(view instanceof HTMLElement)) {
		return;
	}
	const endpoint = data(view, "endpoint");
	const file = data(view, "file");
	const status = element("#export-status", HTMLElement);
	const cancel = element("#cancel-export", HTMLButtonElement);
	const controls = {
		png: element("#export-png", HTMLButtonElement),
		pdf: element("#export-pdf", HTMLButtonElement),
	};
	const state: { active?: AbortController; previous?: string } = {};
	const download = async (format: keyof typeof controls) => {
		if (state.active !== undefined) {
			return;
		}
		state.active = new AbortController();
		const { signal } = state.active;
		const label = format.toUpperCase();
		status.textContent = `Preparing ${label}…`;
		cancel.hidden = false;
		cancel.focus();
		controls.png.disabled = true;
		controls.pdf.disabled = true;
		try {
			const response = await fetch(endpoint, {
				method: "POST",
				headers: { "X-Artefact-Export": format },
				signal,
				credentials: "omit",
				cache: "no-store",
				redirect: "error",
				mode: "same-origin",
			});
			if ([409, 422, 503].includes(response.status)) {
				status.textContent = await response.text();
				return;
			}
			if (
				response.status !== 200 ||
				response.headers.get("Content-Type") !== (format === "png" ? "image/png" : "application/pdf")
			) {
				throw new TypeError("Unexpected export response");
			}
			const blob = await response.blob();
			signal.throwIfAborted();
			if (state.previous !== undefined) {
				URL.revokeObjectURL(state.previous);
			}
			state.previous = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = state.previous;
			link.download = `${file}.${format}`;
			link.click();
			status.textContent = `${label} download requested.`;
		} catch {
			status.textContent = signal.aborted
				? "Export cancelled."
				: "Could not download this version. Try downloading static HTML.";
		} finally {
			delete state.active;
			controls.png.disabled = false;
			controls.pdf.disabled = false;
			if (document.activeElement === cancel) {
				controls[format].focus();
			}
			cancel.hidden = true;
		}
	};
	for (const format of ["png", "pdf"] as const) {
		controls[format].addEventListener("keydown", preventRepeatedActivation);
		controls[format].addEventListener("click", (event) => {
			if (event.isTrusted) {
				void download(format);
			}
		});
	}
	cancel.addEventListener("keydown", preventRepeatedActivation);
	cancel.addEventListener("click", () => state.active?.abort());
	window.addEventListener("pagehide", () => state.active?.abort());
	view.hidden = false;
}
