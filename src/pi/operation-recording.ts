import { isDeepStrictEqual } from "node:util";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { BindingId, BindingSnapshot } from "../api/types.ts";
import type { CreateOrigin } from "../domain/binding-create.ts";
import { isDraftReservation, publicationRecordId } from "../domain/publication.ts";
import type { PublicationRecord } from "../domain/publication.ts";
import { operationKeyDigest } from "../domain/storage-model.ts";
import { authoringBinding } from "../service/authoring-service.ts";
import type {
	AuthoringContext,
	AuthoringRecord,
	AuthoringRecordingMode,
	OperationRegistrySnapshot,
} from "../service/authoring-service.ts";
import { errorCause } from "../storage/errors.ts";
import { PiBindingMutationRegistryAppend, PiRegistryAttemptError } from "./binding-mutation-registry.ts";
import { PiPublicationRegistryAppend } from "./publication-registry.ts";
import { PiRegistryInspection, registryReferences } from "./registry-append.ts";
import type { PiRegistryAttempt, PiRegistryBranch, PiRegistryContext } from "./registry-append.ts";
import { bindingMutationRecordId } from "./registry-reference.ts";

interface RecordingAdmission {
	readonly order: number;
	readonly signal: Readonly<AbortSignal>;
}

interface RecordingHost {
	readonly pi: Readonly<Pick<ExtensionAPI, "appendEntry">>;
	readonly ctx: PiRegistryContext;
	readonly lifetime: Readonly<AbortSignal>;
	readonly branch: () => PiRegistryBranch;
	readonly projected: (id: BindingId) => BindingSnapshot | undefined;
	readonly available: (record: AuthoringRecord, branch: PiRegistryBranch) => boolean;
	readonly recorded: () => void;
	readonly diagnose: (error: Readonly<Error>) => Promise<void>;
}

type Recording = Pick<AuthoringContext, "admitRecording" | "record" | "canRetryRecording">;

export class PiOperationRecording {
	readonly #host: RecordingHost;
	readonly #admissions = new Map<string, RecordingAdmission>();
	#order = 0;

	constructor(host: RecordingHost) {
		this.#host = host;
	}

	snapshot(
		storageId: string,
		consumerId: string,
		signal: Readonly<AbortSignal>,
		connected: PiRegistryBranch,
	): OperationRegistrySnapshot {
		const inspection = new PiRegistryInspection(this.#host.ctx, this.#host.lifetime, signal);
		const branch = this.#host.branch();
		const entries = branch.entries.map((entry) => entry.id);
		const anchors = new Set(entries);
		const recorded = new Set<string>();
		let valid = true;
		try {
			for (const { reference } of registryReferences(branch)) {
				const { operation, recordId } = reference;
				if (operation.storageId === storageId && operation.consumerId === consumerId) {
					recorded.add(recordId);
				}
			}
		} catch (error) {
			valid = false;
			void this.#host.diagnose(new PiRegistryAttemptError("validate", errorCause(error)));
		}
		return {
			references: valid ? [...recorded].toSorted() : undefined,
			addedEntries: entries.slice(connected.entries.length),
			inspect: ({ kind, operation, origin }) => {
				const recordId = kind === "publish" ? publicationRecordId(operation) : bindingMutationRecordId(kind, operation);
				return inspection.status(recordId, valid ? recorded.has(recordId) : undefined, origin, branch, anchors);
			},
		};
	}

	admit(signal: Readonly<AbortSignal>, active: (origin: CreateOrigin) => boolean): Recording {
		const order = ++this.#order;
		const remember = (key: string, admitted: Readonly<AbortSignal>): void => {
			if ((this.#admissions.get(key)?.order ?? -1) < order) {
				this.#admissions.set(key, { order, signal: admitted });
			}
		};
		return {
			admitRecording: (operation, caller) => {
				remember(operationKeyDigest(operation), caller === undefined ? signal : AbortSignal.any([caller, signal]));
			},
			record: (record, mode, recordingSignal) => {
				const key = operationKeyDigest(record.operation);
				// A late commit completion must not replace a newer request's cancellation signal.
				if (mode === "explicit" && active(record.origin)) {
					remember(key, recordingSignal);
				}
				const admitted = mode === "automatic" ? this.#admissions.get(key)?.signal : recordingSignal;
				const attempt = this.#attempt(record, mode, admitted);
				if (mode !== "inspect" && attempt.registry.status === "recorded") {
					this.#admissions.delete(key);
					this.#host.recorded();
				}
				if (attempt.error) {
					void this.#host.diagnose(attempt.error);
				}
				return attempt.registry;
			},
			canRetryRecording: (record) =>
				this.#admissions.get(operationKeyDigest(record.operation))?.signal.aborted !== true &&
				this.#host.available(record, this.#host.branch()),
		};
	}

	#attempt(
		record: AuthoringRecord,
		mode: AuthoringRecordingMode,
		signal: Readonly<AbortSignal> | undefined,
	): PiRegistryAttempt {
		if (record.kind === "publish") {
			if (isDraftReservation(record)) {
				throw new TypeError("Cannot record an uncaptured publication");
			}
			return this.#recordPublication(record, mode, signal);
		}
		const recordId = bindingMutationRecordId(record.kind, record.operation);
		let adapter: PiBindingMutationRegistryAppend | undefined = undefined;
		try {
			adapter = new PiBindingMutationRegistryAppend(
				this.#host.pi,
				this.#host.ctx,
				this.#host.lifetime,
				(origin, result, branch) => {
					const current = this.#host.projected(authoringBinding(record).id);
					return (
						this.#host.available(record, branch) &&
						isDeepStrictEqual(origin, record.origin) &&
						result.kind === record.kind &&
						isDeepStrictEqual(result.binding, authoringBinding(record)) &&
						((current === undefined && record.kind !== "checkout") ||
							isDeepStrictEqual(current, authoringBinding(record)) ||
							(record.kind === "checkout" && isDeepStrictEqual(current, record.expectedBinding)))
					);
				},
				{ signal },
			);
		} catch (error) {
			return {
				registry: { status: "pending", recordId, reason: "stale-branch" },
				error: new PiRegistryAttemptError("validate", errorCause(error)),
			};
		}
		const attempt = mode === "inspect" ? adapter.inspect.bind(adapter) : adapter.record.bind(adapter);
		return attempt(record.operation, record.origin, recordId, {
			kind: record.kind,
			binding: authoringBinding(record),
		});
	}

	#recordPublication(
		record: PublicationRecord,
		mode: AuthoringRecordingMode,
		signal: Readonly<AbortSignal> | undefined,
	): PiRegistryAttempt {
		const recordId = publicationRecordId(record.operation);
		let adapter: PiPublicationRegistryAppend | undefined = undefined;
		try {
			adapter = new PiPublicationRegistryAppend(
				this.#host.pi,
				this.#host.ctx,
				this.#host.lifetime,
				(origin, result, branch) => {
					const current = this.#host.projected(record.binding.id);
					return (
						this.#host.available(record, branch) &&
						isDeepStrictEqual(origin, record.origin) &&
						isDeepStrictEqual(result, record.result) &&
						(isDeepStrictEqual(current, record.binding) || isDeepStrictEqual(current, record.result.successorBinding))
					);
				},
				{ signal },
			);
		} catch (error) {
			return {
				registry: { status: "pending", recordId, reason: "stale-branch" },
				error: new PiRegistryAttemptError("validate", errorCause(error)),
			};
		}
		const attempt = mode === "inspect" ? adapter.inspect.bind(adapter) : adapter.record.bind(adapter);
		return attempt(record.operation, record.origin, recordId, record.result);
	}
}
