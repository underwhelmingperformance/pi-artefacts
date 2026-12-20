import { data, preventRepeatedActivation } from "./viewer-dom.ts";

export function mountInteractiveView() {
	const run = document.querySelector<HTMLButtonElement>("#view-mode button#run-artefact[data-url]");
	if (!run) {
		return;
	}

	const url = data(run, "url");
	run.setAttribute("aria-haspopup", "dialog");
	run.addEventListener("keydown", (event) => {
		preventRepeatedActivation(event);
		if (event.key === "Escape" && event.repeat) {
			event.stopPropagation();
		}
	});
	run.addEventListener("click", (event) => {
		if (!event.isTrusted) {
			return;
		}

		const dialog = document.createElement("dialog");
		dialog.id = "interactive-preview";
		dialog.className = "preview-dialog";
		const heading = document.createElement("h2");
		heading.id = "interactive-heading";
		heading.textContent = "Interactive preview";
		dialog.setAttribute("aria-labelledby", heading.id);
		const hint = document.createElement("p");
		hint.id = "interactive-hint";
		hint.textContent = "Use Shift+Tab to move back to Close.";
		dialog.setAttribute("aria-describedby", hint.id);
		const title = document.createElement("hgroup");
		title.append(heading, hint);

		const close = document.createElement("button");
		close.type = "button";
		close.textContent = "Close";
		close.addEventListener("keydown", preventRepeatedActivation);
		const stop = () => {
			dialog.close();
			dialog.remove();
			run.focus({ preventScroll: true });
		};
		close.addEventListener("click", stop);
		dialog.addEventListener("keydown", (keydown) => {
			if (keydown.key === "Escape") {
				keydown.stopPropagation();
			}
		});
		dialog.addEventListener("cancel", (cancel) => {
			cancel.preventDefault();
			stop();
		});

		const frame = document.createElement("iframe");
		frame.title = "Interactive artefact";
		frame.setAttribute("sandbox", "allow-scripts");
		frame.referrerPolicy = "no-referrer";
		frame.src = url;
		dialog.append(title, close, frame);
		document.body.append(dialog);
		dialog.showModal();
	});
	run.hidden = false;
}
