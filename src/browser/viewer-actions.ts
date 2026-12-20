import type { ViewerCommentInput } from "../protocol/viewer-comments.ts";

type Action = Exclude<ViewerCommentInput["action"], "earlier" | "place">;
type Activity<Handle, Selection> =
	| { readonly action: "read"; readonly handle: Handle; readonly selection?: Selection }
	| { readonly action: Exclude<Action, "read">; readonly handle: Handle };

export class ViewerActions<Handle, Selection> {
	#current: Activity<Handle, Selection> | undefined;

	get current(): Activity<Handle, Selection> | undefined {
		return this.#current;
	}

	begin(action: Action, handle: Handle): boolean {
		if (this.#current && (action !== "close" || this.#current.action === "close")) {
			return false;
		}
		this.#current = { action, handle };
		return true;
	}

	deferSelection(selection: Selection): void {
		if (this.#current?.action === "read") {
			this.#current = { ...this.#current, selection };
		}
	}

	clearSelection(): void {
		if (this.#current?.action === "read") {
			this.#current = { action: "read", handle: this.#current.handle };
		}
	}

	finish(handle: Handle): Activity<Handle, Selection> | undefined {
		if (!this.#current || this.#current.handle !== handle) {
			return undefined;
		}
		const current = this.#current;
		this.#current = undefined;
		return current;
	}

	cancel(): Handle | undefined {
		const current = this.#current;
		this.#current = undefined;
		return current?.handle;
	}
}
