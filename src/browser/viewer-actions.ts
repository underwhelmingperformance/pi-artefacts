import type { ViewerCommentInput } from "../protocol/viewer-comments.ts";

type Action =
	| Exclude<ViewerCommentInput["action"], "earlier" | "place" | "quote-match" | "place-quote">
	| "save-before-add"
	| "save-before-close";
type Activity<Handle, Selection> =
	| { readonly action: "read"; readonly handle: Handle; readonly selection?: Selection }
	| { readonly action: Exclude<Action, "read">; readonly handle: Handle };

export class ViewerActions<Handle, Selection> {
	#current: Activity<Handle, Selection> | undefined;

	get current(): Activity<Handle, Selection> | undefined {
		return this.#current;
	}

	get savingDraft(): boolean {
		return this.#current?.action === "save-before-add" || this.#current?.action === "save-before-close";
	}

	begin(action: Action, handle: Handle): boolean {
		const current = this.#current?.action;
		const closing = action === "close" || (action === "save-before-close" && current !== "save-before-close");
		if (current === "close" || (current !== undefined && !closing)) {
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
