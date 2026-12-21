import { detachedJson } from "../domain/app-data-value.ts";
import type { PageDataRequest } from "../protocol/page-data-operation.ts";
import { decodePageDataReply } from "../protocol/page-data.ts";
import type { PageOperationReply } from "../protocol/page-data.ts";
import { data, preventRepeatedActivation } from "./viewer-dom.ts";

function record(value: unknown): value is Readonly<Record<string, unknown>> {
	return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function encode(request: PageDataRequest): string | undefined {
	try {
		return new URLSearchParams({ request: JSON.stringify(request) }).toString();
	} catch {
		return undefined;
	}
}

async function send(endpoint: string, request: PageDataRequest, signal?: Readonly<AbortSignal>): Promise<unknown> {
	const body = encode(request);
	if (body === undefined) {
		return { ok: false, code: "invalid" };
	}
	try {
		const response = await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body,
			credentials: "omit",
			redirect: "error",
			cache: "no-store",
			keepalive: request.action === "close",
			...(signal ? { signal } : {}),
		});
		return await response.json();
	} catch {
		return { ok: false, code: "unavailable" };
	}
}

function operation(message: unknown, token: string): Extract<PageDataRequest, { readonly input: unknown }> | undefined {
	if (!record(message) || message["kind"] !== "pi-data") {
		return undefined;
	}
	const { action } = message;
	const { input } = message;
	if (action === "create" || action === "update") {
		if (!record(input)) {
			return undefined;
		}
		try {
			return { action, token, input: { ...input, value: detachedJson(input["value"]) } };
		} catch {
			return undefined;
		}
	}
	if (action === "get" || action === "list" || action === "delete") {
		return { action, token, input };
	}
	return undefined;
}

function connect(
	frameWindow: () => WindowProxy | null,
	respond: (reply: Readonly<MessagePort>, message: unknown) => Promise<void>,
	signal: Readonly<AbortSignal>,
) {
	const handshake = new AbortController();

	window.addEventListener(
		"message",
		(event) => {
			const [channel] = event.ports;
			if (
				event.origin !== "null" ||
				event.source === null ||
				event.source !== frameWindow() ||
				!record(event.data) ||
				event.data["kind"] !== "pi-data-ready" ||
				event.ports.length !== 1 ||
				!channel
			) {
				return;
			}

			handshake.abort();
			signal.addEventListener(
				"abort",
				() => {
					channel.close();
				},
				{ once: true },
			);
			channel.addEventListener(
				"message",
				(request) => {
					const [reply] = request.ports;
					if (!reply || signal.aborted) {
						return;
					}
					void respond(reply, request.data);
				},
				{ signal },
			);
			channel.start();
		},
		{ signal: AbortSignal.any([signal, handshake.signal]) },
	);
}

async function runWithData(button: Readonly<Pick<HTMLButtonElement, "focus">>, endpoint: string, url: string) {
	const lifetime = new AbortController();
	const { signal } = lifetime;
	const dialog = document.createElement("dialog");
	dialog.className = "preview-dialog";
	dialog.setAttribute("aria-label", "Run with data");
	const status = document.createElement("p");
	status.setAttribute("role", "status");
	status.textContent = "Confirm access to local data in Pi.";
	const close = document.createElement("button");
	close.type = "button";
	close.textContent = "Close";
	const stop = () => {
		lifetime.abort();
		dialog.close();
		dialog.remove();
		button.focus({ preventScroll: true });
	};
	window.addEventListener("pagehide", stop, { signal });
	close.addEventListener("keydown", preventRepeatedActivation);
	close.addEventListener("click", stop);
	dialog.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			event.stopPropagation();
		}
	});
	dialog.addEventListener("cancel", (event) => {
		event.preventDefault();
		stop();
	});
	dialog.append(status, close);
	document.body.append(dialog);
	dialog.showModal();

	const grant = await send(endpoint, { action: "grant" }, signal);
	const value = record(grant) && grant["ok"] === true ? grant["value"] : undefined;
	const token = record(value) ? value["token"] : undefined;
	if (typeof token !== "string" || !/^[a-f0-9]{64}$/u.test(token)) {
		status.textContent =
			record(grant) && grant["code"] === "denied"
				? "Access was not approved. Close to return to the preview."
				: "Could not open local data. Close and try again when Pi is ready.";
		return;
	}

	const revoke = () => {
		void send(endpoint, { action: "close", token });
	};
	if (signal.aborted) {
		revoke();
		return;
	}
	signal.addEventListener("abort", revoke, { once: true });
	status.textContent =
		"Closing, changing branch or reloading Pi ends access. Save before publishing an update or selecting a version for this copy.";
	const frame = document.createElement("iframe");
	frame.title = "Interactive artefact with local data";
	frame.setAttribute("sandbox", "allow-scripts");
	frame.referrerPolicy = "no-referrer";
	let revoked = false;
	const respond = async (reply: Readonly<MessagePort>, message: unknown) => {
		const request = operation(message, token);
		const result: PageOperationReply = request
			? decodePageDataReply(request.action, await send(endpoint, request, signal))
			: { ok: false, code: "invalid" };
		if (!signal.aborted) {
			reply.postMessage(result, []);
		}
		reply.close();
		if (result.ok || signal.aborted || revoked) {
			return;
		}
		if (result.code === "denied") {
			revoked = true;
			status.textContent =
				"Access to local data ended. Copy any unsaved work before closing. Reopen the current version in Pi and check the saved data before retrying.";
		}
		if (result.code === "unavailable") {
			status.textContent =
				"Pi could not confirm an earlier operation. Copy any unsaved work before closing. Check the saved data before retrying.";
		}
	};
	connect(() => frame.contentWindow, respond, signal);
	frame.src = `${url}#data`;
	dialog.append(frame);
}

const button = document.querySelector<HTMLButtonElement>("#run-with-data");
const run = document.querySelector<HTMLButtonElement>("#run-artefact");
if (button && run) {
	const url = data(run, "url");
	button.setAttribute("aria-haspopup", "dialog");
	button.addEventListener("keydown", preventRepeatedActivation);
	button.addEventListener("click", (event) => {
		if (event.isTrusted) {
			void runWithData(button, data(button, "endpoint"), url);
		}
	});
	button.hidden = false;
}
