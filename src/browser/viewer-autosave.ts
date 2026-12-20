import type {
	ViewerDraftInput,
	ViewerDraftReply,
	ViewerEarlierDraftInput,
	ViewerEarlierDraftReply,
	ViewerTemporaryDraftReply,
	Reply,
} from "../protocol/viewer-comments.ts";
import type { DraftChange, DraftContent } from "./viewer-draft.ts";
import { DraftEditor } from "./viewer-draft.ts";
import type { SelectedText } from "./viewer-quote.ts";

type Request = ViewerDraftInput<string, string, SelectedText> | ViewerEarlierDraftInput;
type Response =
	| ViewerDraftReply
	| ViewerTemporaryDraftReply
	| ViewerEarlierDraftReply
	| Extract<Reply, { kind: "error" }>
	| undefined;
type EarlierDraft =
	| { readonly kind: "idle" | "empty" | "failed" }
	| { readonly kind: "loading"; readonly controller: Readonly<AbortController> }
	| { readonly kind: "found"; readonly content: DraftContent };

interface Connection {
	readonly capability: string;
	readonly controller: Readonly<AbortController>;
}
type OpenMode = "resume" | "added" | "recover" | { readonly kind: "quote"; readonly quote: SelectedText };
type Destination =
	| { readonly kind: "temporary"; readonly connection: Connection; readonly owner: string }
	| { readonly kind: "ready"; readonly connection: Connection; readonly editor: DraftEditor };

type Session =
	| { readonly kind: "closed" }
	| { readonly kind: "loading"; readonly connection: Connection }
	| { readonly kind: "failed"; readonly connection: Connection; readonly mode: OpenMode }
	| {
			readonly kind: "moved";
			readonly connection: Connection;
			readonly destination: Destination;
			readonly local: DraftContent;
	  }
	| Destination;

interface Controls {
	readonly schedule: (task: () => void) => () => void;
	readonly request: (input: Request, signal: Readonly<AbortSignal>) => Promise<Response>;
	readonly content: () => DraftContent;
	readonly restore: (content: DraftContent) => void;
	readonly update: () => void;
	readonly refuse: (reason: "invalid" | "binding-changed" | "unavailable") => void;
}

function draftRequest(capability: string, change: DraftChange): Request {
	const { operation, revision, action } = change;
	if (action === "discard-draft") {
		return { action, capability, operation, revision };
	}
	const { userComment: comment, target } = change;
	const fields = { action, capability, operation, revision, comment };
	switch (target.kind) {
		case "pin": {
			return { ...fields, pin: JSON.stringify(target.point) };
		}
		case "quote": {
			const { start, end, exact } = target;
			return { ...fields, quote: { start, end, exact } };
		}
		case "document": {
			return fields;
		}
		default: {
			return target satisfies never;
		}
	}
}

export class ViewerAutosave {
	readonly #controls: Controls;
	#session: Session = { kind: "closed" };
	#earlier: EarlierDraft = { kind: "idle" };
	#previous: DraftEditor | ViewerTemporaryDraftReply | "recover" | undefined;
	#cancel: (() => void) | undefined;
	#writing: Promise<void> | undefined;

	constructor(controls: Controls) {
		this.#controls = controls;
	}

	get editor() {
		return this.#session.kind === "ready" ? this.#session.editor : undefined;
	}

	get status() {
		return this.#session.kind;
	}

	get feedbackState(): "loading" | "blocked" | "ready" {
		if (this.status === "loading" || this.earlier.kind === "loading") {
			return "loading";
		}
		return this.status === "temporary" || this.editor?.state.kind === "clean" ? "ready" : "blocked";
	}

	get moved(): DraftContent | undefined {
		if (this.#session.kind !== "moved") {
			return undefined;
		}
		const { destination } = this.#session;
		return destination.kind === "ready"
			? destination.editor.content
			: { userComment: "", target: { kind: "document" } };
	}

	get unsaved(): "none" | "conflict" | "unconfirmed" {
		const previous = this.#previous;
		if (this.#session.kind !== "closed" || previous === undefined || !this.#controls.content().userComment) {
			return "none";
		}
		if (previous instanceof DraftEditor) {
			if (previous.state.kind === "clean") {
				return "none";
			}
			if (previous.state.kind === "conflict") {
				return "conflict";
			}
		}
		return "unconfirmed";
	}

	get earlier() {
		return this.#earlier;
	}

	get canFindEarlier() {
		const { editor } = this;
		if (editor?.state.kind !== "clean" || editor.state.revision !== 0 || editor.saved) {
			return false;
		}
		const { userComment, target } = this.#controls.content();
		return userComment === "" && target.kind === "document";
	}

	async findEarlier() {
		const session = this.#session;
		if (
			session.kind !== "ready" ||
			!this.canFindEarlier ||
			this.#earlier.kind === "loading" ||
			this.#earlier.kind === "found"
		) {
			return;
		}
		const lookup = { kind: "loading", controller: new AbortController() } as const;
		this.#earlier = lookup;
		this.#controls.update();
		const { capability } = session.connection;
		const reply = await this.#controls.request({ action: "earlier-draft", capability }, lookup.controller.signal);
		if (session !== this.#session || this.#earlier !== lookup) {
			return;
		}
		if (!this.canFindEarlier) {
			this.dismissEarlier();
			return;
		}
		if (reply?.kind !== "earlier-draft") {
			this.#earlier = { kind: "failed" };
			if (reply?.kind === "error" && (reply.reason === "binding-changed" || reply.reason === "unavailable")) {
				this.#controls.refuse(reply.reason);
			}
			this.#controls.update();
			return;
		}
		if (reply.owner !== session.editor.owner) {
			this.dismissEarlier();
			this.#controls.refuse("binding-changed");
			return;
		}
		const { draft } = reply;
		this.#earlier =
			draft.status === "empty"
				? { kind: "empty" }
				: { kind: "found", content: { userComment: draft.userComment, target: draft.target } };
		this.#controls.update();
	}

	#clearEarlier() {
		if (this.#earlier.kind === "loading") {
			this.#earlier.controller.abort();
		}
		this.#earlier = { kind: "idle" };
	}

	dismissEarlier() {
		this.#clearEarlier();
		this.#controls.update();
	}

	async copyEarlier() {
		if (this.#earlier.kind !== "found" || !this.canFindEarlier) {
			return;
		}
		this.#controls.restore(this.#earlier.content);
		this.edit();
		await this.flush();
	}

	stop() {
		this.#clearEarlier();
		this.#cancel?.();
		this.#cancel = undefined;
		this.#writing = undefined;
		if (this.#session.kind !== "closed") {
			this.#session.connection.controller.abort();
		}
		if (this.#session.kind === "temporary") {
			this.#previous = { kind: "temporary-draft", owner: this.#session.owner };
		} else if (this.editor) {
			this.#previous = this.editor;
		}
		this.#session = { kind: "closed" };
	}

	async retry() {
		const session = this.#session;
		if (session.kind === "failed") {
			await this.open(session.connection.capability, session.mode);
			return;
		}
		await this.flush();
	}

	async open(capability: string, mode: OpenMode = "resume") {
		this.stop();
		if (mode === "added") {
			this.#previous = undefined;
		}
		if (mode === "recover") {
			this.#previous ??= "recover";
		}
		const connection = { capability, controller: new AbortController() };
		this.#session = { kind: "loading", connection };
		this.#controls.update();
		const reply = await this.#controls.request({ action: "draft", capability }, connection.controller.signal);
		if (connection.controller.signal.aborted) {
			return;
		}
		if (reply?.kind !== "draft" && reply?.kind !== "temporary-draft") {
			this.#session = { kind: "failed", connection, mode };
			this.#failure(reply);
			this.#controls.update();
			return;
		}
		const previous = this.#previous === "recover" ? undefined : this.#previous;
		const changed = previous !== undefined && previous.owner !== reply.owner;
		const unverified = this.#previous === "recover" && reply.kind === "temporary-draft";
		const prior = changed ? undefined : previous;
		const local = this.#controls.content();
		if (
			(changed || unverified) &&
			local.userComment &&
			(mode === "recover" || !(previous instanceof DraftEditor) || previous.state.kind !== "clean")
		) {
			const destination: Destination =
				reply.kind === "draft"
					? { kind: "ready", connection, editor: new DraftEditor(reply) }
					: { kind: "temporary", connection, owner: reply.owner };
			const original = previous instanceof DraftEditor ? previous.content : local;
			this.#session = { kind: "moved", connection, destination, local: original };
			this.#controls.restore(original);
			this.#controls.update();
			return;
		}
		if (reply.kind === "temporary-draft") {
			if (prior instanceof DraftEditor) {
				this.#controls.refuse("binding-changed");
				return;
			}
			if (changed) {
				this.#controls.restore({
					userComment: "",
					target: typeof mode === "object" ? { kind: "quote", ...mode.quote } : { kind: "document" },
				});
			}
			this.#session = { kind: "temporary", connection, owner: reply.owner };
			this.#previous = undefined;
			this.#controls.update();
			return;
		}
		if (prior && !(prior instanceof DraftEditor)) {
			this.#controls.refuse("binding-changed");
			return;
		}
		const editor = prior ?? new DraftEditor(reply);
		if (prior) {
			if (!editor.resume(reply)) {
				this.#controls.refuse("binding-changed");
				return;
			}
		} else if (this.#previous === "recover" && local.userComment !== "") {
			editor.recover(local);
		} else if (!editor.saved && !changed) {
			editor.edit(local);
		}
		if (typeof mode === "object") {
			const selected = { userComment: editor.content.userComment, target: { kind: "quote", ...mode.quote } } as const;
			if (editor.saved) {
				editor.recover(selected);
			} else {
				editor.edit(selected);
			}
		}
		this.#session = { kind: "ready", connection, editor };
		this.#previous = undefined;
		this.#controls.restore(editor.content);
		this.#controls.update();
		this.#schedule();
	}

	edit() {
		const local = this.#controls.content();
		const { editor } = this;
		if (!editor) {
			const previous = this.#previous;
			if (!(previous instanceof DraftEditor) || previous.content.userComment !== "") {
				return;
			}
			if (local.userComment === "" && local.target.kind !== "lost") {
				previous.edit(local);
			}
			return;
		}
		this.#clearEarlier();
		editor.edit(local);
		this.#schedule();
		this.#controls.update();
	}

	resolve(choice: "local" | "saved") {
		const { moved } = this;
		if (this.#session.kind === "moved" && moved) {
			const { destination, local } = this.#session;
			const content = choice === "local" ? local : moved;
			this.#previous = undefined;
			this.#session = destination;
			this.editor?.edit(content);
			this.#controls.restore(content);
			this.#controls.update();
			this.#schedule();
			return;
		}
		const { editor } = this;
		if (editor?.state.kind !== "conflict") {
			return;
		}
		editor.resolve(choice);
		this.#controls.restore(editor.content);
		this.#controls.update();
		this.#schedule();
	}

	#schedule() {
		this.#cancel?.();
		this.#cancel = undefined;
		if (this.editor?.state.kind === "dirty") {
			this.#cancel = this.#controls.schedule(() => {
				void this.flush();
			});
		}
	}

	async flush(intent: "save" | "discard" = "save") {
		const session = this.#session;
		const retry = session.kind === "ready" && session.editor.state.kind === "uncertain";
		await this.#attempt(intent);
		if (retry && session === this.#session && this.editor?.state.kind === "dirty") {
			await this.#attempt("save");
		}
	}

	async #attempt(intent: "save" | "discard") {
		this.#cancel?.();
		this.#cancel = undefined;
		const task = this.#writeAfter(this.#writing, intent);
		this.#writing = task;
		try {
			await task;
		} finally {
			if (this.#writing === task) {
				this.#writing = undefined;
				this.#controls.update();
			}
		}
	}

	async #writeAfter(previous: Promise<void> | undefined, intent: "save" | "discard") {
		const session = this.#session;
		if (session.kind !== "ready") {
			return;
		}
		if (previous) {
			await previous;
			if (this.#session !== session || (intent === "save" && session.editor.state.kind !== "dirty")) {
				return;
			}
		}
		const change = session.editor.begin(intent);
		if (!change) {
			return;
		}
		this.#controls.update();
		await this.#write(session.connection.capability, session.connection.controller.signal, change);
	}

	#failure(reply: Response) {
		if (
			reply?.kind === "error" &&
			(reply.reason === "binding-changed" || reply.reason === "unavailable" || reply.reason === "invalid")
		) {
			this.#controls.refuse(reply.reason);
		}
	}

	async #write(capability: string, signal: Readonly<AbortSignal>, change: DraftChange) {
		const { editor } = this;
		if (!editor) {
			return;
		}
		let reply = await this.#controls.request(draftRequest(capability, change), signal);
		if (signal.aborted) {
			return;
		}
		const outcome = reply?.kind === "error" && reply.reason === "conflict" ? "conflict" : "reply";
		if (outcome === "conflict") {
			reply = await this.#controls.request({ action: "draft", capability }, signal);
			if (signal.aborted) {
				return;
			}
		}
		if (reply?.kind === "error" && reply.reason === "invalid") {
			if (editor.reject(change)) {
				this.#schedule();
				return;
			}
		} else {
			editor.receive(change, reply?.kind === "draft" ? reply : undefined, outcome);
		}
		if (reply?.kind !== "draft") {
			this.#failure(reply);
			return;
		}
		if (change.action === "discard-draft" && editor.state.kind === "clean") {
			this.#controls.restore(editor.content);
		}
		this.#schedule();
	}
}
