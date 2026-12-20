import type { ReadFollowing } from "./following.ts";
import { previewResponse } from "./inert-preview.ts";
import type { CheckedPublishedSnapshot, LoopbackResponse, PreviewRequest, PreviewResponse } from "./inert-preview.ts";

type Render = (snapshot: CheckedPublishedSnapshot) => Promise<PreviewResponse>;

function missing() {
	return previewResponse(404, "Not found");
}

export class FollowingPreview {
	readonly #read: ReadFollowing;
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
		this.#read = read;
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
		const displayed = target === this.#path ? undefined : Number(target.slice(this.#path.length + 1));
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
		return this.#update(displayed, signal);
	}

	async #update(displayed: number | undefined, signal: Readonly<AbortSignal>): Promise<LoopbackResponse> {
		const completion = Promise.withResolvers<void>();
		this.#active = completion.promise;
		const admission: { current?: () => boolean } = {};
		const active = () => !signal.aborted && admission.current?.() === true;
		try {
			const snapshot = await this.#read(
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
			const frame = await this.#render(snapshot);
			return () => {
				if (!active()) {
					return missing();
				}
				this.#latest = { target: this.#frame + version, serve: () => (active() ? frame : this.#unavailable()) };
				return previewResponse(200, String(version), undefined, "text/plain; charset=utf-8");
			};
		} catch {
			return previewResponse(503, "The selected preview is unavailable.");
		} finally {
			this.#active = undefined;
			completion.resolve();
		}
	}
}
