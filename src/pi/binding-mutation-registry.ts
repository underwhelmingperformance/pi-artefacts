import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { BindingSnapshot, OperationOrigin } from "../api/types.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { PiRegistryAppend } from "./registry-append.ts";
import type { PiRegistryAttempt, PiRegistryAuthority, PiRegistryContext } from "./registry-append.ts";
import { BINDING_MUTATION_REFERENCE_TYPE, readRegistryReference } from "./registry-reference.ts";
import type { BindingMutationKind } from "./registry-reference.ts";

export { PiRegistryAttemptError } from "./registry-append.ts";
export type { PiRegistryAttempt, PiRegistryBranch, PiRegistryObservation } from "./registry-append.ts";
export { bindingMutationRecordId, BINDING_MUTATION_REFERENCE_TYPE } from "./registry-reference.ts";
export type { BindingMutationKind, BindingMutationReference } from "./registry-reference.ts";

/** The complete successor installed by a committed CREATE, ATTACH or CHECKOUT operation. */
export interface BindingMutationRegistryResult {
	readonly kind: BindingMutationKind;
	readonly binding: BindingSnapshot;
}

export type BindingMutationRegistryAuthority = PiRegistryAuthority<BindingMutationRegistryResult>;

/** Create at operation admission to retain that agent run's cancellation signal. No lifecycle is installed here. */
export class PiBindingMutationRegistryAppend {
	readonly #append: PiRegistryAppend<BindingMutationRegistryResult>;

	constructor(
		pi: Readonly<Pick<ExtensionAPI, "appendEntry">>,
		ctx: PiRegistryContext,
		lifetime: Readonly<AbortSignal>,
		authority: BindingMutationRegistryAuthority,
		admission?: { readonly signal: Readonly<AbortSignal> | undefined },
	) {
		this.#append = new PiRegistryAppend(pi, ctx, lifetime, authority, admission);
	}

	record(
		operation: OperationKey,
		origin: OperationOrigin,
		recordId: string,
		result: BindingMutationRegistryResult,
	): PiRegistryAttempt {
		return this.#attempt(operation, origin, recordId, result, true);
	}

	inspect(
		operation: OperationKey,
		origin: OperationOrigin,
		recordId: string,
		result: BindingMutationRegistryResult,
	): PiRegistryAttempt {
		return this.#attempt(operation, origin, recordId, result, false);
	}

	#attempt(
		operation: OperationKey,
		origin: OperationOrigin,
		recordId: string,
		result: BindingMutationRegistryResult,
		append: boolean,
	): PiRegistryAttempt {
		const reference = readRegistryReference(BINDING_MUTATION_REFERENCE_TYPE, {
			schemaVersion: 1,
			kind: result.kind,
			operation,
			recordId,
		});
		return append ? this.#append.record(reference, origin, result) : this.#append.inspect(reference, origin, result);
	}
}
