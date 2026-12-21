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

async function openVersion(base: string, version: string, announce: (message: string) => void) {
	const tab = window.open("about:blank", "_blank");
	if (tab === null) {
		announce("Allow this page to open a new tab, then try again.");
		return;
	}
	try {
		const response = await fetch(`${base}/open/${version}`, {
			method: "POST",
			headers: { "X-Artefact-Open": "version" },
			redirect: "error",
			cache: "no-store",
		});
		if (response.ok) {
			const url = await response.text();
			if (/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/p\/[0-9a-f]{64}\/viewer$/u.test(url)) {
				tab.location.replace(url);
				return;
			}
		}
	} catch {
		tab.close();
		announce("Could not reach Pi. Reopen the artefact from /artefacts.");
		return;
	}
	tab.close();
	announce(`Could not open version ${version}. Check the current version in Pi.`);
}

type FollowButton = Readonly<Pick<HTMLButtonElement, "after" | "focus">> & { readonly dataset: Readonly<DOMStringMap> };

function versionChoice(open: FollowButton) {
	const original = data(open, "version");
	const group = document.createElement("div");
	group.className = "version-choice";
	const label = document.createElement("span");
	label.setAttribute("aria-live", "polite");
	const action = document.createElement("button");
	action.type = "button";
	action.addEventListener("keydown", preventRepeatedActivation);
	group.append(label, action);
	let target: string | undefined = void 0;
	let description = "";
	async function launch(version: string) {
		action.disabled = true;
		label.textContent = description;
		try {
			await openVersion(data(open, "url"), version, (message) => {
				if (target === version) {
					label.textContent = message;
				}
			});
		} finally {
			action.disabled = false;
		}
	}
	action.addEventListener("click", (event) => {
		if (!event.isTrusted || target === undefined || action.disabled) {
			return;
		}
		void launch(target);
	});
	return (version: string, container?: Readonly<Pick<HTMLDialogElement, "append">>) => {
		if ((version === original && !container) || open.dataset["canOpen"] === undefined) {
			group.remove();
			target = undefined;
			return;
		}
		target = version;
		action.textContent = `Open version ${version}`;
		action.title = "Open in a new tab";
		description = container ? "" : `Reading version ${original}. Pi selected version ${version}.`;
		label.textContent = description;
		if (container) {
			if (group.parentElement !== container) {
				container.append(group);
			}
			return;
		}
		open.after(group);
	};
}

function follow(open: FollowButton, offer: ReturnType<typeof versionChoice>) {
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
	const original = data(open, "version");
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
		offer(view.current?.version ?? original);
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
			offer(version, dialog);
			close.textContent = version === original ? `Return to version ${original}` : `Keep reading version ${original}`;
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
	const offer = versionChoice(open);
	open.setAttribute("aria-haspopup", "dialog");
	open.addEventListener("keydown", preventRepeatedActivation);
	open.addEventListener("click", (event) => {
		if (event.isTrusted) {
			follow(open, offer);
		}
	});
	open.hidden = false;
}

mountFollowing();
