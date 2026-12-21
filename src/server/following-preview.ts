import type { ReadFollowing } from "./following.ts";
import { previewResponse } from "./inert-preview.ts";
import type { CheckedPublishedSnapshot, LoopbackResponse, PreviewRequest, PreviewResponse } from "./inert-preview.ts";

type Render = (snapshot: CheckedPublishedSnapshot) => Promise<{
	readonly frame: PreviewResponse;
	readonly omissions: readonly string[];
}>;

function missing() {
	return previewResponse(404, "Not found");
}

export class FollowingPreview {
	readonly #source: ReadFollowing;
	readonly #unavailable: () => PreviewResponse;
	readonly #render: Render;
	readonly #path: string;
	readonly #frame: string;
	readonly #stop = new AbortController();
	#active: Promise<void> | undefined;
	#latest: { readonly target: string; readonly serve: () => PreviewResponse } | undefined;

	constructor(
		read: ReadFollowing,
		render: Render,
		unavailable: () => PreviewResponse,
		path: string,
		rendition: string,
	) {
		this.#source = read;
		this.#unavailable = unavailable;
		this.#render = render;
		this.#path = path;
		this.#frame = `${rendition}?following=`;
	}

	close() {
		this.#stop.abort();
		this.#latest = undefined;
		return this.#active;
	}

	route(request: PreviewRequest): LoopbackResponse | Promise<LoopbackResponse> | undefined {
		const { target } = request;
		if (target.startsWith(this.#frame) && /^[1-9][0-9]*$/u.test(target.slice(this.#frame.length))) {
			return target === this.#latest?.target ? this.#latest.serve : this.#unavailable;
		}
		if (target !== this.#path && !target.startsWith(`${this.#path}/`)) {
			return undefined;
		}
		const selection = target === `${this.#path}/selection`;
		const displayed = target === this.#path || selection ? undefined : Number(target.slice(this.#path.length + 1));
		if (
			displayed !== undefined &&
			(!Number.isSafeInteger(displayed) || displayed < 1 || target !== `${this.#path}/${displayed}`)
		) {
			return missing();
		}
		if (this.#active !== undefined) {
			return previewResponse(429, "An update is already in progress.");
		}
		const { disconnectSignal } = request;
		const signal =
			disconnectSignal === undefined ? this.#stop.signal : AbortSignal.any([this.#stop.signal, disconnectSignal]);
		if (signal.aborted) {
			return missing();
		}
		return this.#update(selection ? "selection" : displayed, signal);
	}

	async #update(displayed: number | undefined | "selection", signal: Readonly<AbortSignal>): Promise<LoopbackResponse> {
		const completion = Promise.withResolvers<void>();
		this.#active = completion.promise;
		const admission: { current?: () => boolean } = {};
		const active = () => !signal.aborted && admission.current?.() === true;
		try {
			if (displayed === "selection") {
				const current = await this.#source.selectedVersion(signal);
				return () => {
					if (signal.aborted) {
						return missing();
					}
					const version = current();
					return version === undefined
						? missing()
						: previewResponse(200, String(version), undefined, "text/plain; charset=utf-8");
				};
			}
			const snapshot = await this.#source.read(
				displayed,
				(guard) => {
					admission.current = guard;
				},
				signal,
			);
			if (!active()) {
				return missing();
			}
			if (!snapshot) {
				return () => (active() ? previewResponse(204, "") : missing());
			}
			const { version } = snapshot.version.ref;
			const { frame, omissions } = await this.#render(snapshot);
			return () => {
				if (!active()) {
					return missing();
				}
				this.#latest = { target: this.#frame + version, serve: () => (active() ? frame : this.#unavailable()) };
				const response = previewResponse(200, String(version), undefined, "text/plain; charset=utf-8");
				if (omissions.length === 0) {
					return response;
				}
				return { ...response, headers: { ...response.headers, "X-Preview-Omissions": omissions.join(" ") } };
			};
		} catch {
			return previewResponse(503, "The selected preview is unavailable.");
		} finally {
			this.#active = undefined;
			completion.resolve();
		}
	}
}
