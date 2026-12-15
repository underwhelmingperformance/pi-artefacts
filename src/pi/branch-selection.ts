import type { PiActiveBranchBindingProjection, PiBranchBindingProjection } from "./active-branch-binding-projection.ts";
import type { PiRegistryBranch } from "./registry-append.ts";
import { BINDING_MUTATION_REFERENCE_TYPE, PUBLICATION_REFERENCE_TYPE } from "./registry-reference.ts";

export function branchExtends(earlier: PiRegistryBranch, current: PiRegistryBranch): boolean {
	return (
		earlier.sessionId === current.sessionId &&
		earlier.entries.every((entry, index) => current.entries[index]?.id === entry.id)
	);
}

export function registryCurrent(checked: PiRegistryBranch, current: PiRegistryBranch): boolean {
	return current.entries
		.slice(checked.entries.length)
		.every(
			(entry) =>
				entry.type !== "custom" ||
				(entry.customType !== BINDING_MUTATION_REFERENCE_TYPE && entry.customType !== PUBLICATION_REFERENCE_TYPE),
		);
}

export interface PiCommandOrigin {
	readonly origin: PiRegistryBranch;
	readonly projector: Pick<PiActiveBranchBindingProjection, "project">;
	readonly signal: Readonly<AbortSignal>;
	readonly requireOrigin: () => void;
}

interface Selection {
	readonly branch: PiRegistryBranch;
	readonly projection: PiBranchBindingProjection;
}

type State =
	| { readonly phase: "initial"; readonly revision: 0; readonly admitted?: never; readonly selected?: never }
	| {
			readonly phase: "rebuilding";
			readonly revision: number;
			readonly admitted: PiRegistryBranch;
			readonly selected: Selection | undefined;
	  }
	| {
			readonly phase: "ready";
			readonly revision: number;
			readonly admitted: PiRegistryBranch;
			readonly selected: Selection;
	  };

export class PiBranchSelection {
	#state: State = { phase: "initial", revision: 0 };

	get revision(): number {
		return this.#state.revision;
	}

	get ready(): boolean {
		return this.#state.phase === "ready";
	}

	get selected(): Selection | undefined {
		return this.#state.selected;
	}

	get admitted(): PiRegistryBranch | undefined {
		return this.#state.admitted;
	}

	begin(replace: boolean, branch: PiRegistryBranch): number {
		const revision = this.revision + 1;
		this.#state = {
			phase: "rebuilding",
			revision,
			admitted: replace ? branch : (this.admitted ?? branch),
			selected: this.selected,
		};
		return revision;
	}

	isCompatible(branch: PiRegistryBranch): boolean {
		const { admitted, selected } = this.#state;
		return (
			admitted !== undefined &&
			selected !== undefined &&
			branchExtends(admitted, branch) &&
			branchExtends(selected.branch, branch)
		);
	}

	admit(branch: PiRegistryBranch): Selection | undefined {
		if (this.#state.phase !== "ready" || !this.isCompatible(branch)) {
			return undefined;
		}
		this.#state = { ...this.#state, admitted: branch };
		return this.#state.selected;
	}

	install(
		revision: number,
		source: PiRegistryBranch,
		current: PiRegistryBranch,
		projection: PiBranchBindingProjection,
	): "ready" | "retry" | "stale" {
		const state = this.#state;
		if (
			state.phase === "initial" ||
			revision !== state.revision ||
			!branchExtends(source, current) ||
			!branchExtends(state.admitted, current) ||
			(state.phase === "ready" && !branchExtends(state.selected.branch, current))
		) {
			return "stale";
		}
		if (!registryCurrent(source, current)) {
			return "retry";
		}
		this.#state = { phase: "ready", revision, admitted: current, selected: { branch: current, projection } };
		return "ready";
	}
}
