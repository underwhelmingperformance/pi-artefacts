import { data, preventRepeatedActivation } from "./viewer-dom.ts";

interface Display {
	readonly focused: (source?: unknown) => boolean;
	readonly remove: () => void;
	readonly request: (command: { readonly position?: unknown }, signal: Readonly<AbortSignal>) => Promise<unknown>;
	readonly version: string;
}

async function requestPosition(post: (port: Readonly<MessagePort>) => void, signal: Readonly<AbortSignal>) {
	signal.throwIfAborted();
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
		post(channel.port2);
		return await result.promise;
	} finally {
		channel.port1.close();
		signal.removeEventListener("abort", abort);
	}
}

async function replacePreview(
	dialog: Readonly<Pick<HTMLDialogElement, "append">>,
	rendition: string,
	version: string,
	current: Display | undefined,
	signal: Readonly<AbortSignal>,
) {
	const frame = document.createElement("iframe");
	frame.title = `Preview of version ${version}`;
	frame.setAttribute("sandbox", "allow-scripts");
	frame.referrerPolicy = "no-referrer";
	frame.src = `${rendition}?following=${version}`;
	const next: Display = {
		version,
		focused: (source) => document.activeElement === frame && (source === undefined || source === frame.contentWindow),
		remove: () => {
			frame.remove();
		},
		request: (command, requestSignal) =>
			requestPosition((port) => {
				frame.contentWindow?.postMessage({ version, ...command }, "*", [port]);
			}, requestSignal),
	};
	const loaded = Promise.withResolvers<void>();
	const abort = () => {
		loaded.reject(new DOMException("Preview interrupted", "AbortError"));
	};
	frame.addEventListener(
		"load",
		() => {
			loaded.resolve();
		},
		{ once: true, signal },
	);
	signal.addEventListener("abort", abort, { once: true });
	frame.setAttribute("class", "loading");
	frame.setAttribute("inert", "");
	dialog.append(frame);
	try {
		await loaded.promise;
		const position = current && (await current.request({}, signal));
		const result = await next.request({ position }, signal);
		signal.throwIfAborted();
		if (result !== "ready") {
			throw new Error("Invalid preview response.");
		}
		const focused = current?.focused() === true;
		current?.remove();
		frame.removeAttribute("class");
		frame.removeAttribute("inert");
		if (focused) {
			frame.focus({ preventScroll: true });
		}
		return next;
	} catch (error) {
		frame.remove();
		throw error;
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

function follow(open: Readonly<Pick<HTMLButtonElement, "focus">> & { readonly dataset: Readonly<DOMStringMap> }) {
	const base = data(open, "url");
	const rendition = data(open, "frame");
	const dialog = document.createElement("dialog");
	dialog.id = "following-preview";
	dialog.className = "preview-dialog";
	dialog.setAttribute("aria-label", "Follow updates");
	const status = document.createElement("p");
	status.setAttribute("role", "status");
	function announce(message: string) {
		if (status.textContent !== message) {
			status.textContent = message;
		}
	}
	announce("Loading preview…");
	const close = document.createElement("button");
	close.type = "button";
	close.textContent = `Return to version ${data(open, "version")}`;
	const lifetime = new AbortController();
	const view: { current?: Display } = {};
	type Refresh =
		| { readonly kind: "paused" }
		| { readonly kind: "waiting"; readonly timer: number }
		| { readonly kind: "loading"; readonly request: AbortController };
	let refresh: Refresh = { kind: "paused" };
	function pause() {
		if (refresh.kind === "loading") {
			refresh.request.abort();
			return;
		}
		if (refresh.kind === "waiting") {
			clearTimeout(refresh.timer);
		}
		refresh = { kind: "paused" };
	}
	function stop() {
		pause();
		lifetime.abort();
		dialog.close();
		dialog.remove();
		open.focus({ preventScroll: true });
	}
	async function update() {
		if (refresh.kind === "loading" || document.hidden || lifetime.signal.aborted) {
			return;
		}
		const pending = new AbortController();
		refresh = { kind: "loading", request: pending };
		const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(30_000)]);
		try {
			const { current } = view;
			const url = current ? `${base}/${current.version}` : base;
			const response = await fetch(url, { cache: "no-store", redirect: "error", signal });
			if (response.status === 204 && current) {
				announce(`Following version ${current.version} · Scripts off`);
				return;
			}
			if (response.status !== 200) {
				throw new Error("Selection unavailable.");
			}
			const version = await response.text();
			signal.throwIfAborted();
			if (!/^[1-9][0-9]*$/u.test(version) || !Number.isSafeInteger(Number(version))) {
				throw new Error("Invalid version.");
			}
			view.current = await replacePreview(dialog, rendition, version, current, signal);
			announce(`Following version ${version} · Scripts off`);
		} catch {
			if (!pending.signal.aborted) {
				const { current } = view;
				announce(
					current
						? `Could not update. Showing version ${current.version}. Retrying…`
						: "Could not load the preview. Retrying…",
				);
			}
		} finally {
			refresh = { kind: "paused" };
			if (!lifetime.signal.aborted && !document.hidden) {
				refresh = {
					kind: "waiting",
					timer: globalThis.setTimeout(() => {
						void update();
					}, 2000),
				};
			}
		}
	}
	document.addEventListener(
		"visibilitychange",
		() => {
			if (document.hidden) {
				pause();
				return;
			}
			void update();
		},
		{ signal: lifetime.signal },
	);
	window.addEventListener("pagehide", stop, { signal: lifetime.signal });
	window.addEventListener(
		"message",
		(event) => {
			if (
				event.origin === "null" &&
				event.data === "follow-escape" &&
				view.current?.focused(event.source) === true &&
				document.hasFocus()
			) {
				stop();
			}
		},
		{ signal: lifetime.signal },
	);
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
	void update();
}

function mountFollowing() {
	const open = document.querySelector<HTMLButtonElement>("#view-mode button#follow-artefact");
	if (!open) {
		return;
	}
	open.setAttribute("aria-haspopup", "dialog");
	open.addEventListener("keydown", preventRepeatedActivation);
	open.addEventListener("click", (event) => {
		if (event.isTrusted) {
			follow(open);
		}
	});
	open.hidden = false;
}

mountFollowing();
