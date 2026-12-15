import type { PiRegistryContext } from "./registry-append.ts";

interface Destination {
	readonly origin: string | null;
	readonly descendant: string | undefined;
}

type Navigation =
	| { readonly phase: "stable" }
	| { readonly phase: "prepared" | "nested"; readonly destination: Destination };

export class PiTreeNavigation {
	#state: Navigation = { phase: "stable" };

	prepare(manager: PiRegistryContext["sessionManager"], origin: string | null, target: string): "reopen" | "move" {
		const path = manager.getBranch(target);
		const entry = path.at(-1);

		// Reopening a direct message in the editor and cancelling the navigation can leave identical trees.
		const reopen =
			entry?.parentId === origin &&
			(entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user"));
		this.#state = {
			phase: this.changed(manager) ? "nested" : "prepared",
			destination: { origin, descendant: reopen ? undefined : path.find((child) => child.parentId === origin)?.id },
		};
		return reopen ? "reopen" : "move";
	}

	changed(manager: PiRegistryContext["sessionManager"]): boolean {
		return this.#state.phase === "nested" || this.#moved(manager);
	}

	consumeChange(manager: PiRegistryContext["sessionManager"]): boolean {
		// Pi installs each branch before dispatching session_tree. Nested handlers can finish in either order.
		if (this.#moved(manager)) {
			this.#state = { phase: "stable" };
			return true;
		}
		if (this.#state.phase === "nested") {
			this.#state = { phase: "prepared", destination: this.#state.destination };
			return true;
		}
		return false;
	}

	#moved(manager: PiRegistryContext["sessionManager"]): boolean {
		if (this.#state.phase === "stable") {
			return false;
		}
		const { origin, descendant } = this.#state.destination;
		if (manager.getLeafId() === origin) {
			return false;
		}
		// Cancellation emits no event. A new append is unrelated unless the existing target path is now active.
		const branch = manager.getBranch();
		return (
			(origin !== null && !branch.some((entry) => entry.id === origin)) ||
			branch.some((entry) => entry.id === descendant)
		);
	}
}
