import { decodeCommentReply } from "./viewer-comment-reply.ts";
import { decodeOriginalResult } from "./viewer-earlier-pins-input.ts";
import type { EarlierComment, EarlierCapability, EarlierAuthorityLoss } from "./viewer-earlier-pins-input.ts";

export type RequestOriginal = (
	fields:
		| { readonly action: "original"; readonly capability: EarlierCapability; readonly placement: string }
		| { readonly action: "check"; readonly capability: EarlierCapability; readonly original: string },
	signal: Readonly<AbortSignal>,
) => Promise<unknown>;

interface OriginalView {
	readonly capability: EarlierCapability;
	readonly controller: AbortController;
	readonly dialog: HTMLDialogElement;
}

const recovery = "Could not open the original preview. Return to the current version and refresh Earlier comments.";

function preventRepeatedActivation(event: Readonly<Pick<KeyboardEvent, "key" | "repeat" | "preventDefault">>) {
	if (event.key === "Enter" && event.repeat) {
		event.preventDefault();
	}
}

export class OriginalPinViewer {
	readonly #currentVersion: number;
	readonly #rendition: string;
	readonly #request: RequestOriginal;
	readonly #loseAuthority: (reason: EarlierAuthorityLoss) => void;
	#view: OriginalView | undefined;

	constructor(
		currentVersion: number,
		rendition: string,
		request: RequestOriginal,
		loseAuthority: (reason: EarlierAuthorityLoss) => void,
	) {
		this.#currentVersion = currentVersion;
		this.#rendition = rendition;
		this.#request = request;
		this.#loseAuthority = loseAuthority;
	}

	control(row: EarlierComment, admitted: () => EarlierCapability | undefined): HTMLButtonElement | undefined {
		const { placement } = row;
		if (placement === undefined) {
			return undefined;
		}
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = "View original";
		button.dataset["originalPin"] = "";
		button.setAttribute("aria-haspopup", "dialog");
		button.addEventListener("keydown", preventRepeatedActivation);
		button.addEventListener("click", (event) => {
			const capability = admitted();
			if (event.isTrusted && capability && this.#view === undefined) {
				void this.#show(row, placement, capability);
			}
		});
		return button;
	}

	sync(capability: EarlierCapability | undefined) {
		if (this.#view?.capability !== capability) {
			this.#close();
		}
	}

	#close() {
		const view = this.#view;
		if (!view) {
			return;
		}
		this.#view = undefined;
		view.controller.abort();
		view.dialog.close();
		view.dialog.remove();
	}

	async #show(row: EarlierComment, placement: string, capability: EarlierCapability) {
		const dialog = document.createElement("dialog");
		const controller = new AbortController();
		const view = { dialog, controller, capability };
		this.#view = view;
		dialog.id = "original-version";
		const heading = document.createElement("h2");
		heading.id = "original-heading";
		heading.textContent = `Original version ${row.version}`;
		dialog.setAttribute("aria-labelledby", heading.id);
		const back = document.createElement("button");
		back.type = "button";
		back.textContent = `Return to version ${this.#currentVersion}`;
		const text = document.createElement("p");
		text.dir = "auto";
		text.textContent = row.comment;
		const status = document.createElement("p");
		status.setAttribute("role", "status");
		status.textContent = "Opening original preview…";
		dialog.append(heading, back, text, status);
		dialog.addEventListener("cancel", (event) => {
			event.preventDefault();
			this.#close();
		});
		back.addEventListener("keydown", preventRepeatedActivation);
		back.addEventListener("click", () => {
			this.#close();
		});
		document.body.append(dialog);
		dialog.showModal();
		const raw = await this.#request({ action: "original", placement, capability }, controller.signal);
		if (this.#view !== view) {
			return;
		}
		const result = decodeOriginalResult(raw, row.version);
		if (result.kind === "failed") {
			status.textContent = recovery;
			return;
		}
		if (result.kind !== "original") {
			this.#close();
			this.#loseAuthority(result.kind);
			return;
		}
		const preview = document.createElement("iframe");
		preview.setAttribute("sandbox", "");
		preview.referrerPolicy = "no-referrer";
		preview.title = `Version ${row.version} preview`;
		const checkDelivery = async () => {
			const reply = await this.#request({ action: "check", capability, original: result.ticket }, controller.signal);
			if (this.#view !== view) {
				return;
			}
			const checked = decodeCommentReply(reply);
			if (checked?.kind === "checked") {
				status.remove();
				if (row.kind !== "document") {
					preview.contentWindow?.location.replace(`${preview.src}#original-pin`);
				}
				return;
			}
			if (checked?.kind === "error" && (checked.reason === "binding-changed" || checked.reason === "unavailable")) {
				this.#close();
				this.#loseAuthority(checked.reason);
				return;
			}
			preview.remove();
			status.textContent = recovery;
		};
		preview.addEventListener(
			"load",
			() => {
				void checkDelivery();
			},
			{ once: true, signal: controller.signal },
		);
		preview.src = `${this.#rendition}?original=${result.ticket}`;
		dialog.append(preview);
	}
}
