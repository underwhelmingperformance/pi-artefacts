import { Buffer } from "node:buffer";

import { parseIdentifier, parseVersionRef } from "../api/identifiers.ts";
import type { ArtefactId, BindingId, Generation, VersionRef } from "../api/types.ts";
import {
	appDataDigest,
	appDataPage,
	parseAppDataGet,
	parseAppDataList,
	parseAppDataMutation,
} from "../domain/app-data.ts";
import type { AppDataAction, AppDataGet, AppDataPage, AppDataReceipt } from "../domain/app-data.ts";
import { fixedDataFields, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { sameReference } from "../domain/retained-reference.ts";
import type { AppDataStore } from "../storage/app-data-store.ts";
import { AtomicFileError } from "../storage/atomic-errors.ts";

export type AppDataAccess = "read" | "write";

interface AppDataInspectionSelection {
	readonly bindingId: BindingId;
	readonly expectedBindingGeneration: Generation;
	readonly ref: VersionRef;
}

export type AppDataInspection =
	| { readonly status: "missing" }
	| {
			readonly status: "present";
			readonly incarnation: string;
			readonly revision: number;
			readonly documentCount: number;
	  };

export function appDataInspectionSelection(input: unknown): AppDataInspectionSelection {
	return validateInput(() => {
		const fields = fixedDataFields(input, [["bindingId", "expectedBindingGeneration", "ref"]]);
		const binding = parseIdentifier("binding", fields.get("bindingId"));
		const generation = parseIdentifier("generation", fields.get("expectedBindingGeneration"));
		const ref = fixedDataFields(fields.get("ref"), [["artefactId", "version"]]);
		const parsed = parseVersionRef(Object.fromEntries(ref));
		if (!binding.ok || !generation.ok || !parsed.ok) {
			throw new InputValidationError("Invalid application data inspection selection");
		}
		return { bindingId: binding.value, expectedBindingGeneration: generation.value, ref: parsed.value };
	});
}

interface AppDataAdmission {
	readonly ref: VersionRef;
	readonly bindingId: BindingId;
	readonly bindingGeneration: Generation;
	/** Stable scope of the authorisation, not a bearer token and not an operation ID. */
	readonly authority: string;
	/** Checks the same exact admission, without I/O, redirection or deferred work. */
	readonly recheck: () => boolean;
}

/** The trusted caller captures one origin; the port never selects a new origin from ambient state. */
export interface AppDataAdmissionPort {
	readonly admit: (access: AppDataAccess, signal?: Readonly<AbortSignal>) => Promise<AppDataAdmission | undefined>;
}

export class AppDataAuthorityError extends Error {
	override readonly name = "AppDataAuthorityError";
	constructor() {
		super("Application data is not authorised for the exact version and binding");
	}
}

interface CheckedAdmission {
	readonly artefactId: ArtefactId;
	readonly authorityScope: string;
	readonly recheck: () => void;
}

export class AppDataService {
	readonly #store: Pick<AppDataStore, "read" | "mutate">;
	readonly #admission: AppDataAdmissionPort;

	constructor(store: Pick<AppDataStore, "read" | "mutate">, admission: AppDataAdmissionPort) {
		this.#store = store;
		this.#admission = admission;
	}

	async inspect(input: unknown, signal?: Readonly<AbortSignal>): Promise<AppDataInspection> {
		const selection = appDataInspectionSelection(input);
		const { artefactId, recheck } = await this.#admit("read", signal, selection);
		const result = await this.#store.read(
			artefactId,
			recheck,
			(state): AppDataInspection =>
				state === undefined
					? { status: "missing" }
					: {
							status: "present",
							incarnation: state.incarnation,
							revision: state.receipts.length,
							documentCount: state.documents.length,
						},
			signal,
		);
		recheck();
		signal?.throwIfAborted();
		return result;
	}

	async get(input: unknown, signal?: Readonly<AbortSignal>): Promise<AppDataGet> {
		const key = validateInput(() => parseAppDataGet(input));
		const { artefactId, recheck } = await this.#admit("read", signal);
		const result = await this.#store.read(
			artefactId,
			recheck,
			(state): AppDataGet => {
				if (!state) {
					return {};
				}
				const { incarnation } = state;
				const document = state.documents.find((item) => item.key === key);
				return document ? { incarnation, document } : { incarnation };
			},
			signal,
		);
		recheck();
		signal?.throwIfAborted();
		return result;
	}

	async list(input: unknown, signal?: Readonly<AbortSignal>): Promise<AppDataPage> {
		const request = validateInput(() => parseAppDataList(input));
		const { artefactId, recheck } = await this.#admit("read", signal);
		const result = await this.#store.read(artefactId, recheck, (state) => appDataPage(state, request), signal);
		recheck();
		signal?.throwIfAborted();
		return result;
	}

	create(input: unknown, signal?: Readonly<AbortSignal>): Promise<AppDataReceipt> {
		return this.#mutate("create", input, signal);
	}

	update(input: unknown, signal?: Readonly<AbortSignal>): Promise<AppDataReceipt> {
		return this.#mutate("update", input, signal);
	}

	delete(input: unknown, signal?: Readonly<AbortSignal>): Promise<AppDataReceipt> {
		return this.#mutate("delete", input, signal);
	}

	async #mutate(action: AppDataAction, input: unknown, signal?: Readonly<AbortSignal>): Promise<AppDataReceipt> {
		const mutation = validateInput(() => parseAppDataMutation(action, input));
		const { artefactId, authorityScope, recheck } = await this.#admit("write", signal);
		try {
			return await this.#store.mutate(artefactId, authorityScope, mutation, recheck, signal);
		} catch (error) {
			if (error instanceof AtomicFileError && error.cause instanceof AppDataAuthorityError) {
				throw error.cause;
			}
			throw error;
		}
	}

	async #admit(
		access: AppDataAccess,
		signal?: Readonly<AbortSignal>,
		selection?: AppDataInspectionSelection,
	): Promise<CheckedAdmission> {
		const admission = await this.#admission.admit(access, signal);
		if (!admission) {
			throw new AppDataAuthorityError();
		}
		const { authority, recheck } = admission;
		const ref = parseVersionRef(admission.ref);
		const binding = parseIdentifier("binding", admission.bindingId);
		const generation = parseIdentifier("generation", admission.bindingGeneration);
		if (
			!ref.ok ||
			!binding.ok ||
			!generation.ok ||
			typeof authority !== "string" ||
			authority.length === 0 ||
			authority.length > 128 ||
			!authority.isWellFormed() ||
			Buffer.byteLength(authority, "utf8") > 128 ||
			typeof recheck !== "function"
		) {
			throw new AppDataAuthorityError();
		}
		if (
			selection !== undefined &&
			(selection.bindingId !== binding.value ||
				selection.expectedBindingGeneration !== generation.value ||
				!sameReference(selection.ref, ref.value))
		) {
			throw new AppDataAuthorityError();
		}
		const validate = () => {
			const authorised: unknown = recheck();
			if (authorised !== true) {
				throw new AppDataAuthorityError();
			}
		};
		validate();
		return {
			artefactId: ref.value.artefactId,
			authorityScope: appDataDigest(["app-data-authority-v1", ref.value, binding.value, generation.value, authority]),
			recheck: validate,
		};
	}
}
