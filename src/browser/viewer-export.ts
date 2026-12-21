import { data, element, preventRepeatedActivation } from "./viewer-dom.ts";

interface SectionFrame {
	readonly addEventListener: HTMLIFrameElement["addEventListener"];
	readonly dataset: Readonly<DOMStringMap>;
	readonly contentWindow: Readonly<Pick<Window, "postMessage">> | null;
}

async function sectionState(frame: SectionFrame, version: string, count: number, request: Readonly<AbortSignal>) {
	const signal = AbortSignal.any([request, AbortSignal.timeout(30_000)]);
	const channel = new MessageChannel();
	const result = Promise.withResolvers<unknown>();
	const abort = () => {
		result.reject(new DOMException("Preview interrupted", "AbortError"));
	};
	signal.addEventListener("abort", abort, { once: true });
	try {
		channel.port1.addEventListener(
			"message",
			(event) => {
				result.resolve(event.data);
			},
			{ once: true },
		);
		channel.port1.start();
		const requestState = () => {
			frame.contentWindow?.postMessage(`export-sections:${version}`, "*", [channel.port2]);
		};
		if (Object.hasOwn(frame.dataset, "loaded")) {
			requestState();
		} else {
			frame.addEventListener("load", requestState, { once: true, signal });
		}
		const flags = await result.promise;
		if (typeof flags !== "string" || flags.length !== count || /[^01]/u.test(flags)) {
			throw new TypeError("Invalid preview sections");
		}
		return flags;
	} finally {
		channel.port1.close();
		signal.removeEventListener("abort", abort);
	}
}

function checkInteractiveExport() {
	const status = document.querySelector("#interactive-status");
	const panel = status?.closest("details");
	if (!(status instanceof HTMLElement) || !panel) {
		return;
	}
	const download = element("#interactive-download", HTMLElement);
	const onToggle = () => {
		void check();
	};
	const check = async () => {
		if (!panel.open) {
			return;
		}
		panel.removeEventListener("toggle", onToggle);
		status.textContent = "Checking interactive HTML…";
		try {
			const response = await fetch(data(status, "check"), {
				credentials: "omit",
				cache: "no-store",
				redirect: "error",
				mode: "same-origin",
			});
			if (response.status === 422) {
				status.textContent = await response.text();
				return;
			}
			if (response.status === 200) {
				status.remove();
				download.hidden = false;
				return;
			}
			throw new TypeError("Unexpected interactive export response");
		} catch {
			status.textContent = "Could not check interactive HTML. Reopen Export to try again.";
			panel.addEventListener("toggle", onToggle);
		}
	};
	panel.addEventListener("toggle", onToggle);
	void check();
}

function mountExport() {
	checkInteractiveExport();
	const view = document.querySelector("#render-export");
	if (!(view instanceof HTMLElement)) {
		return;
	}
	const endpoint = data(view, "endpoint");
	const file = data(view, "file");
	const count = Number(data(view, "sections"));
	const version = data(view, "version");
	const expand = document.querySelector<HTMLInputElement>("#expand-sections");
	const sections = (signal: Readonly<AbortSignal>) => {
		if (expand?.checked === true) {
			return "1".repeat(count);
		}
		const frame = document.querySelector<HTMLIFrameElement>("#rendition-viewport iframe[src]");
		if (count === 0 || !frame) {
			return "";
		}
		return sectionState(frame, version, count, signal);
	};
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
				body: new TextEncoder().encode(await sections(signal)),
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

mountExport();
