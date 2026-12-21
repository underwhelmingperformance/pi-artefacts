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
	const failure = document.createElement("span");
	failure.setAttribute("aria-live", "polite");
	interface Offer {
		readonly version: string;
		readonly action: HTMLButtonElement;
		readonly keep: HTMLButtonElement;
	}
	let displayed: Offer | undefined = void 0;
	let dismissed: string | undefined = void 0;
	function hide() {
		if (group.contains(document.activeElement)) {
			open.focus({ preventScroll: true });
		}
		if (failure.textContent && (group.contains(failure) || !failure.isConnected)) {
			open.after(failure);
		}
		group.remove();
		displayed = undefined;
	}
	async function launch(offer: Pick<Offer, "version"> & { readonly action: Pick<HTMLButtonElement, "disabled"> }) {
		offer.action.disabled = true;
		failure.textContent = "";
		try {
			await openVersion(data(open, "url"), offer.version, (message) => {
				failure.textContent = message;
				if (!failure.isConnected) {
					open.after(failure);
				}
			});
		} finally {
			offer.action.disabled = false;
		}
	}
	return (version?: string, container?: Readonly<Pick<HTMLDialogElement, "append">>) => {
		if (container || dismissed !== version) {
			dismissed = undefined;
		}
		if (
			version === undefined ||
			(!container && (version === original || version === dismissed)) ||
			open.dataset["canOpen"] === undefined
		) {
			hide();
			return;
		}
		if (displayed?.version === version && group.isConnected && displayed.keep.hidden === (container !== undefined)) {
			return;
		}
		const focused = document.activeElement;
		const action = document.createElement("button");
		action.type = "button";
		action.textContent = `Open version ${version}`;
		action.title = "Open in a new tab";
		const keep = document.createElement("button");
		keep.type = "button";
		keep.textContent = `Keep reading version ${original}`;
		keep.hidden = container !== undefined;
		const offer = { version, action, keep };
		for (const button of [action, keep]) {
			button.addEventListener("keydown", preventRepeatedActivation);
		}
		action.addEventListener("click", (event) => {
			if (event.isTrusted && displayed === offer && !action.disabled) {
				void launch(offer);
			}
		});
		keep.addEventListener("click", () => {
			failure.textContent = "";
			dismissed = version;
			hide();
		});
		label.textContent = container ? "" : `Reading version ${original}. Pi selected version ${version}.`;
		group.replaceChildren(label, action, keep, failure);
		if (container) {
			if (group.parentElement !== container) {
				container.append(group);
			}
		} else if (!group.isConnected) {
			open.after(group);
		}
		if (focused === displayed?.action) {
			action.focus({ preventScroll: true });
		}
		if (focused === displayed?.keep) {
			keep.focus({ preventScroll: true });
		}
		displayed = offer;
	};
}

function watchSelection(lifetime: Readonly<AbortSignal>, read: (signal: Readonly<AbortSignal>) => Promise<void>) {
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
	async function update() {
		if (refresh.kind === "loading" || document.hidden || lifetime.aborted) {
			return;
		}
		const pending = new AbortController();
		refresh = { kind: "loading", request: pending };
		const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(30_000)]);
		try {
			await read(signal);
		} finally {
			refresh = { kind: "paused" };
			if (!lifetime.aborted && !document.hidden) {
				refresh = {
					kind: "waiting",
					timer: globalThis.setTimeout(() => {
						void update();
					}, 2000),
				};
			}
		}
	}
	lifetime.addEventListener("abort", pause, { once: true });
	document.addEventListener(
		"visibilitychange",
		() => {
			if (document.hidden) {
				pause();
				return;
			}
			void update();
		},
		{ signal: lifetime },
	);
	void update();
}

async function selectedVersion(response: Response) {
	if (response.status !== 200) {
		throw new Error("Selection unavailable.");
	}
	const version = await response.text();
	if (!/^[1-9][0-9]*$/u.test(version) || !Number.isSafeInteger(Number(version))) {
		throw new Error("Invalid version.");
	}
	return version;
}

function follow(open: FollowButton, offer: ReturnType<typeof versionChoice>, resume: () => void) {
	const base = data(open, "url");
	const rendition = data(open, "frame");
	const dialog = document.createElement("dialog");
	dialog.id = "following-preview";
	dialog.className = "preview-dialog";
	dialog.setAttribute("aria-label", "Follow updates");
	const status = document.createElement("p");
	status.setAttribute("role", "status");
	const heading = document.createElement("div");
	const details = document.createElement("details");
	details.hidden = true;
	const summary = document.createElement("summary");
	summary.textContent = "Preview omissions";
	const omissions = document.createElement("p");
	details.append(summary, omissions);
	heading.append(status, details);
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
	function stop() {
		lifetime.abort();
		dialog.close();
		dialog.remove();
		offer(view.current?.version ?? original);
		resume();
		open.focus({ preventScroll: true });
	}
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
	dialog.append(heading, close);
	document.body.append(dialog);
	dialog.showModal();
	watchSelection(lifetime.signal, async (signal) => {
		try {
			const { current } = view;
			const url = current ? `${base}/${current.version}` : base;
			const response = await fetch(url, { cache: "no-store", redirect: "error", signal });
			if (response.status === 204 && current) {
				announce(`Following version ${current.version} · Scripts off`);
				return;
			}
			const version = await selectedVersion(response);
			signal.throwIfAborted();
			view.current = await replacePreview(dialog, rendition, version, current, signal);
			const warning = response.headers.get("X-Preview-Omissions");
			omissions.textContent = warning;
			details.hidden = warning === null;
			offer(version, dialog);
			close.textContent = version === original ? `Return to version ${original}` : `Keep reading version ${original}`;
			announce(`Following version ${version} · Scripts off`);
		} catch {
			if (!lifetime.signal.aborted && !document.hidden) {
				const { current } = view;
				announce(
					current
						? `Could not update. Showing version ${current.version}. Retrying…`
						: "Could not load the preview. Retrying…",
				);
			}
		}
	});
}

function mountFollowing() {
	const open = document.querySelector<HTMLButtonElement>("#view-mode button#follow-artefact");
	if (!open) {
		return;
	}
	const offer = versionChoice(open);
	const observe = () => {
		const lifetime = new AbortController();
		if (open.dataset["canOpen"] !== undefined) {
			watchSelection(lifetime.signal, async (signal) => {
				try {
					const response = await fetch(`${data(open, "url")}/selection`, {
						cache: "no-store",
						redirect: "error",
						signal,
					});
					if (response.status === 404 && !signal.aborted) {
						offer();
						return;
					}
					const version = await selectedVersion(response);
					signal.throwIfAborted();
					offer(version);
				} catch {
					// Keep the current offer until Pi confirms a different selection.
				}
			});
		}
		return lifetime;
	};
	let observer = observe();
	open.setAttribute("aria-haspopup", "dialog");
	open.addEventListener("keydown", preventRepeatedActivation);
	open.addEventListener("click", (event) => {
		if (event.isTrusted) {
			observer.abort();
			follow(open, offer, () => {
				observer = observe();
			});
		}
	});
	open.hidden = false;
}

mountFollowing();
