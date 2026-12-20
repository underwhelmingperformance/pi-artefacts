import { element, preventRepeatedActivation } from "./viewer-dom.ts";

const run = element("#run", HTMLButtonElement);
const dialog = element("dialog", HTMLDialogElement);
const close = element("#close", HTMLButtonElement);
const source = element("#publication", HTMLScriptElement);

function stop() {
	dialog.querySelector("iframe")?.remove();
	dialog.close();
}

run.addEventListener("keydown", preventRepeatedActivation);
close.addEventListener("keydown", preventRepeatedActivation);
close.addEventListener("click", stop);
dialog.addEventListener("cancel", (event) => {
	event.preventDefault();
	stop();
});
globalThis.addEventListener("pagehide", stop);

if (location.protocol === "file:" && globalThis.top === globalThis.self && "sandbox" in HTMLIFrameElement.prototype) {
	run.addEventListener("click", (event) => {
		if (!event.isTrusted || dialog.open) {
			return;
		}
		const frame = document.createElement("iframe");
		frame.title = "Interactive artefact";
		frame.setAttribute("sandbox", "allow-scripts");
		frame.referrerPolicy = "no-referrer";
		const binary = atob(source.text);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) {
			bytes[index] = binary.codePointAt(index)!;
		}
		frame.srcdoc = new TextDecoder().decode(bytes);
		dialog.append(frame);
		dialog.showModal();
	});
	run.disabled = false;
}
