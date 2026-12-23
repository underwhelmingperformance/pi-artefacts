import type { ViewerDraftReply, ViewerDraftTarget } from "../protocol/viewer-comments.ts";

export interface DraftContent {
	readonly userComment: string;
	readonly target: ViewerDraftTarget;
}

interface DraftSnapshot {
	readonly owner: string;
	readonly operation: string;
	readonly draft: ViewerDraftReply["draft"];
}

export type DraftChange = {
	readonly operation: string;
	readonly revision: number;
} & (
	| {
			readonly action: "save-draft";
			readonly target: Exclude<ViewerDraftTarget, { kind: "lost" }>;
			readonly userComment: string;
	  }
	| { readonly action: "discard-draft"; readonly discarded: DraftContent }
);

type DraftState =
	| { readonly kind: "clean"; readonly revision: number }
	| { readonly kind: "dirty" }
	| { readonly kind: "saving" | "uncertain"; readonly change: DraftChange }
	| { readonly kind: "conflict"; readonly saved: DraftContent };

const blank: DraftContent = { userComment: "", target: { kind: "document" } };

function contentOf({ draft }: DraftSnapshot): DraftContent {
	if (draft.status === "empty") {
		return blank;
	}
	return { userComment: draft.userComment, target: draft.target };
}

export function sameTarget(left: ViewerDraftTarget, right: ViewerDraftTarget): boolean {
	switch (left.kind) {
		case "pin": {
			return (
				right.kind === "pin" &&
				left.point.nodeId === right.point.nodeId &&
				left.point.position.x === right.point.position.x &&
				left.point.position.y === right.point.position.y
			);
		}
		case "quote": {
			return (
				right.kind === "quote" && left.start === right.start && left.end === right.end && left.exact === right.exact
			);
		}
		case "lost":
		case "document": {
			return left.kind === right.kind;
		}
		default: {
			return left satisfies never;
		}
	}
}

function equal(left: DraftContent, right: DraftContent): boolean {
	return left.userComment === right.userComment && sameTarget(left.target, right.target);
}

export class DraftEditor {
	#base: DraftSnapshot;
	#content: DraftContent;
	#state: DraftState;

	constructor(initial: DraftSnapshot) {
		this.#base = initial;
		this.#content = contentOf(initial);
		this.#state = { kind: "clean", revision: initial.draft.revision };
	}

	get content() {
		return this.#content;
	}

	get state() {
		return this.#state;
	}

	get owner() {
		return this.#base.owner;
	}

	get saved() {
		return this.#base.draft.status === "saved";
	}

	#compare(): DraftState {
		return this.#content.userComment === "" || equal(this.#content, contentOf(this.#base))
			? { kind: "clean", revision: this.#base.draft.revision }
			: { kind: "dirty" };
	}

	edit(next: DraftContent) {
		this.#content = next;
		if (this.#state.kind === "clean" || this.#state.kind === "dirty") {
			this.#state = this.#compare();
		}
	}

	begin(intent: "save" | "discard" = "save"): DraftChange | undefined {
		const state = this.#state;
		if (state.kind === "conflict" || state.kind === "saving") {
			return undefined;
		}
		if (state.kind === "uncertain") {
			return this.#start({ ...state.change });
		}
		const {
			operation,
			draft: { revision },
		} = this.#base;
		const { userComment, target } = this.#content;
		if (intent === "discard") {
			return this.#start({ action: "discard-draft", operation, revision, discarded: this.#content });
		}
		if (state.kind === "clean" || target.kind === "lost") {
			return undefined;
		}
		return this.#start({ action: "save-draft", operation, revision, userComment, target });
	}

	#start(change: DraftChange) {
		this.#state = { kind: "saving", change };
		return change;
	}

	#acceptDiscard(change: DraftChange) {
		if (change.action !== "discard-draft") {
			return;
		}
		const { discarded } = change;
		const lostPin = discarded.target.kind === "pin" && this.#content.target.kind === "lost";
		if (equal(discarded, this.#content) || (lostPin && discarded.userComment === this.#content.userComment)) {
			this.#content = blank;
		}
	}

	receive(change: DraftChange, next?: DraftSnapshot, outcome: "reply" | "conflict" = "reply") {
		if (this.#state.kind !== "saving" || this.#state.change !== change) {
			return;
		}
		if (!next || next.owner !== this.owner || next.draft.revision <= change.revision) {
			this.#state = { kind: "uncertain", change };
			return;
		}
		this.#reconcile(next, outcome);
	}

	recover(local: DraftContent) {
		this.#content = local;
		const saved = contentOf(this.#base);
		this.#state = equal(saved, local) ? this.#compare() : { kind: "conflict", saved };
	}

	reject(change: DraftChange): boolean {
		if (this.#state.kind !== "saving" || this.#state.change !== change) {
			return false;
		}
		this.#state = this.#compare();
		return change.action === "save-draft" && !equal(change, this.#content);
	}

	resume(next: DraftSnapshot): boolean {
		if (next.owner !== this.owner || next.draft.revision < this.#base.draft.revision) {
			return false;
		}
		this.#reconcile(next, "resume");
		return true;
	}

	#reconcile(next: DraftSnapshot, outcome: "reply" | "conflict" | "resume") {
		const state = this.#state;
		const revisionChanged = next.draft.revision !== this.#base.draft.revision;
		const saved = contentOf(next);
		const keepSelection =
			!revisionChanged &&
			next.draft.status === "empty" &&
			(this.#content.target.kind === "quote" || this.#content.target.kind === "pin");
		if (state.kind === "clean" && !this.saved && !keepSelection) {
			this.#content = saved;
		}
		this.#base = next;
		if ("change" in state && state.change.action === "discard-draft" && next.draft.revision === state.change.revision) {
			this.#state = { kind: "uncertain", change: state.change };
			return;
		}
		const acknowledged =
			outcome !== "conflict" &&
			"change" in state &&
			next.draft.revision === state.change.revision + 1 &&
			(state.change.action === "save-draft" ? equal(saved, state.change) : !this.saved);
		if (acknowledged && "change" in state) {
			this.#acceptDiscard(state.change);
		}
		const diverged = state.kind === "conflict" || revisionChanged;
		this.#state =
			diverged && !acknowledged && !equal(saved, this.#content) ? { kind: "conflict", saved } : this.#compare();
	}

	resolve(choice: "local" | "saved") {
		if (this.#state.kind !== "conflict") {
			return;
		}
		if (choice === "saved") {
			this.#content = this.#state.saved;
		}
		this.#state = this.#compare();
	}
}
