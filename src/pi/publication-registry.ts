import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { OperationOrigin } from "../api/types.ts";
import type { CommittedPublication } from "../domain/publication.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { PiRegistryAppend } from "./registry-append.ts";
import type { PiRegistryAttempt, PiRegistryAuthority, PiRegistryContext } from "./registry-append.ts";
import { PUBLICATION_REFERENCE_TYPE, readRegistryReference } from "./registry-reference.ts";

export { PiRegistryAttemptError } from "./registry-append.ts";
export type { PiRegistryAttempt, PiRegistryBranch, PiRegistryObservation } from "./registry-append.ts";
export { PUBLICATION_REFERENCE_TYPE } from "./registry-reference.ts";
export type { PublicationReference } from "./registry-reference.ts";

export type PublicationRegistryAuthority = PiRegistryAuthority<CommittedPublication>;

/** Create at operation admission to retain that agent run's cancellation signal. No lifecycle is installed here. */
export class PiPublicationRegistryAppend {
	readonly #append: PiRegistryAppend<CommittedPublication>;

	constructor(
		pi: Readonly<Pick<ExtensionAPI, "appendEntry">>,
		ctx: PiRegistryContext,
		lifetime: Readonly<AbortSignal>,
		authority: PublicationRegistryAuthority,
		admission?: { readonly signal: Readonly<AbortSignal> | undefined },
	) {
		this.#append = new PiRegistryAppend(pi, ctx, lifetime, authority, admission);
	}

	inspect(
		operation: OperationKey,
		origin: OperationOrigin,
		recordId: string,
		result: CommittedPublication,
	): PiRegistryAttempt {
		const reference = readRegistryReference(PUBLICATION_REFERENCE_TYPE, {
			schemaVersion: 1,
			kind: "publish",
			operation,
			recordId,
		});
		return this.#append.inspect(reference, origin, result);
	}

	record(
		operation: OperationKey,
		origin: OperationOrigin,
		recordId: string,
		result: CommittedPublication,
	): PiRegistryAttempt {
		const reference = readRegistryReference(PUBLICATION_REFERENCE_TYPE, {
			schemaVersion: 1,
			kind: "publish",
			operation,
			recordId,
		});
		return this.#append.record(reference, origin, result);
	}
}
