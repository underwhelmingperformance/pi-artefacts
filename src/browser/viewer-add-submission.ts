import { selectedText } from "./viewer-quote.ts";
import type { SelectedText } from "./viewer-quote.ts";

type AddAttempt<Pin> = {
	readonly operation: string;
	readonly revision: number;
	readonly draftRevision?: number;
	readonly comment: string;
} & ({ readonly pin?: Pin; readonly quote?: never } | { readonly quote: SelectedText; readonly pin?: never });

interface RetainedAdd<Pin> {
	readonly attempt: AddAttempt<Pin>;
	readonly reload: boolean;
}

type AddState<Pin> =
	| { readonly kind: "editable" }
	| { readonly kind: "refresh" }
	| ({ readonly kind: "retry" } & RetainedAdd<Pin>)
	| ({ readonly kind: "unverifiable" } & RetainedAdd<Pin>);

type AddOutcome =
	| { readonly kind: "saved" | "expired" | "unverifiable" | "uncertain" }
	| { readonly kind: "stale" | "invalid"; readonly hadTarget: boolean };

interface AddStorage {
	readonly read: (key: string) => string | undefined;
	readonly write: (key: string, value: string) => void;
	readonly remove: (key: string) => void;
}

interface AddRecovery<Pin> {
	readonly storage: AddStorage;
	readonly recovery: string;
	readonly commentLimit: number;
	readonly isPin: (value: unknown) => value is Pin;
}

const recoveryKey = "pi-artefacts:pending-comment";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDraftRevision(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function restoreAdd<Pin>(options: AddRecovery<Pin>): AddAttempt<Pin> | undefined {
	try {
		const raw = options.storage.read(recoveryKey);
		if (raw === undefined) {
			return undefined;
		}

		const saved: unknown = JSON.parse(raw);
		if (!isRecord(saved)) {
			return undefined;
		}

		const { recovery, operation, revision, draftRevision, comment, pin, quote } = saved;
		if (
			recovery !== options.recovery ||
			typeof operation !== "string" ||
			!/^[a-z0-9_-]{1,64}$/u.test(operation) ||
			typeof revision !== "number" ||
			!Number.isSafeInteger(revision) ||
			revision < 0 ||
			(draftRevision !== undefined && !isDraftRevision(draftRevision)) ||
			typeof comment !== "string" ||
			comment.length > options.commentLimit ||
			(pin !== undefined && !options.isPin(pin)) ||
			(quote !== undefined && (pin !== undefined || !selectedText(quote)))
		) {
			return undefined;
		}

		const fields = { operation, revision, comment, ...(draftRevision === undefined ? {} : { draftRevision }) };
		if (quote !== undefined) {
			return { ...fields, quote };
		}
		return pin === undefined ? fields : { ...fields, pin };
	} catch {
		return undefined;
	}
}

class ViewerAddSubmission<Pin> {
	readonly #storage: AddStorage;
	readonly #recovery: string;
	#state: AddState<Pin>;

	constructor(options: AddRecovery<Pin>) {
		this.#storage = options.storage;
		this.#recovery = options.recovery;
		const attempt = restoreAdd(options);
		this.#state = attempt === undefined ? { kind: "editable" } : { kind: "retry", attempt, reload: true };
	}

	get state(): AddState<Pin> {
		return this.#state;
	}

	get attempt(): AddAttempt<Pin> | undefined {
		return "attempt" in this.#state ? this.#state.attempt : undefined;
	}

	get reloadWarning(): boolean {
		return "reload" in this.#state && !this.#state.reload;
	}

	begin(draft: AddAttempt<Pin>): AddAttempt<string> | undefined {
		if (this.#state.kind === "unverifiable" || this.#state.kind === "refresh") {
			return undefined;
		}

		if (this.#state.kind === "editable") {
			if (draft.draftRevision !== undefined && !isDraftRevision(draft.draftRevision)) {
				return undefined;
			}
			const attempt = structuredClone(draft);
			this.#state = { kind: "retry", attempt, reload: this.#persist(attempt) };
		}

		const { operation, revision, draftRevision, comment, pin, quote } = this.#state.attempt;
		const fields = { operation, revision, ...(draftRevision === undefined ? {} : { draftRevision }), comment };
		if (quote) {
			return { ...fields, quote: { ...quote } };
		}
		return pin === undefined ? fields : { ...fields, pin: JSON.stringify(pin) };
	}

	finish(reply?: unknown): AddOutcome {
		if (this.#state.kind !== "retry" || !isRecord(reply)) {
			return { kind: "uncertain" };
		}

		const { kind, saved, reason } = reply;
		if (kind === "page" && saved === true) {
			this.#clear("editable");
			return { kind: "saved" };
		}

		if (kind !== "error") {
			return { kind: "uncertain" };
		}

		switch (reason) {
			case "unavailable": {
				return { kind: "expired" };
			}
			case "attempt-unavailable": {
				this.#state = { ...this.#state, kind: "unverifiable" };
				return { kind: "unverifiable" };
			}
			case "stale":
			case "invalid": {
				const hadTarget = this.#state.attempt.pin !== undefined || this.#state.attempt.quote !== undefined;
				this.#clear(reason === "stale" ? "refresh" : "editable");
				return { kind: reason, hadTarget };
			}
			default: {
				return { kind: "uncertain" };
			}
		}
	}

	startNew(): { readonly hadTarget: boolean } | undefined {
		if (this.#state.kind !== "unverifiable") {
			return undefined;
		}

		const hadTarget = this.#state.attempt.pin !== undefined || this.#state.attempt.quote !== undefined;
		this.#clear("refresh");
		return { hadTarget };
	}

	refreshed(): boolean {
		if (this.#state.kind !== "refresh") {
			return false;
		}

		this.#state = { kind: "editable" };
		return true;
	}

	resetReview(): void {
		if (this.#state.kind === "unverifiable") {
			this.#state = { ...this.#state, kind: "retry" };
		}

		this.refreshed();
	}

	#persist(attempt: AddAttempt<Pin>): boolean {
		try {
			this.#storage.write(recoveryKey, JSON.stringify({ recovery: this.#recovery, ...attempt }));
			return true;
		} catch {
			return false;
		}
	}

	#clear(kind: "editable" | "refresh"): void {
		this.#state = { kind };
		try {
			this.#storage.remove(recoveryKey);
		} catch {
			// A denied removal does not change the outcome of the submission.
		}
	}
}

export function createViewerAddSubmission<Pin>(options: AddRecovery<Pin>): ViewerAddSubmission<Pin> {
	return new ViewerAddSubmission(options);
}
