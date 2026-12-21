/// <reference lib="esnext.error" />

import { access, mkdir, rename } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";

import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { publicationRecordId } from "../../src/domain/publication.ts";
import { decodeBindingSnapshot } from "../../src/domain/storage-model.ts";
import {
	bindingMutationRecordId,
	BINDING_MUTATION_REFERENCE_TYPE,
	PiBindingMutationRegistryAppend,
	PiRegistryAttemptError,
} from "../../src/pi/binding-mutation-registry.ts";
import type { BindingMutationKind } from "../../src/pi/binding-mutation-registry.ts";
import { PiPublicationRegistryAppend, PUBLICATION_REFERENCE_TYPE } from "../../src/pi/publication-registry.ts";
import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { bindingMutationRegistryFixture } from "./binding-mutation-registry-fixture.ts";
import { registryFixture } from "./publication-registry-fixture.ts";

const kinds = ["create", "attach", "checkout"] as const;
type Fixture = ReadonlyDeep<Awaited<ReturnType<typeof bindingMutationRegistryFixture>>>;

async function withRegistry(
	kind: BindingMutationKind,
	run: (fixture: Fixture) => void | Promise<void>,
	persistent = false,
): Promise<void> {
	const fixture = await bindingMutationRegistryFixture(kind, persistent);
	try {
		await run(fixture);
	} finally {
		await fixture.close();
	}
}

function requireValue<Value>(value: Value | undefined): Value {
	if (value === undefined) {
		throw new Error("Missing real Pi binding mutation fixture value");
	}
	return value;
}

type ReferenceFixture = ReadonlyDeep<
	Pick<Awaited<ReturnType<typeof registryFixture>>, "record" | "recordId" | "key" | "anchor" | "manager" | "runtime">
>;

async function withRegistryReference(
	kind: BindingMutationKind | "publish",
	run: (fixture: ReferenceFixture) => void,
): Promise<void> {
	const fixture = kind === "publish" ? await registryFixture() : await bindingMutationRegistryFixture(kind);
	try {
		run(fixture);
	} finally {
		await fixture.close();
	}
}

function siblingObservationError(throws: boolean, cause: Readonly<Error>, malformed: Readonly<Error>) {
	const appendError = new PiRegistryAttemptError("append", cause);
	return new PiRegistryAttemptError(
		"observe",
		throws
			? new AggregateError([appendError, malformed], "Append and branch observation failed", { cause: appendError })
			: malformed,
	);
}

function preservesAppendCause(
	throws: boolean,
	error: ReadonlyDeep<PiRegistryAttemptError> | undefined,
	cause: Readonly<Error>,
): boolean {
	if (!throws) {
		return error?.cause instanceof InputValidationError;
	}
	const primary = combinedCause(error?.cause);
	return primary instanceof PiRegistryAttemptError && primary.stage === "append" && primary.cause === cause;
}

function malformedReferenceError(kind: BindingMutationKind | "publish") {
	return new InputValidationError(
		kind === "publish" ? "Invalid Pi publication reference" : "Invalid Pi binding mutation reference",
	);
}

function recorded(fixture: Fixture) {
	return { status: "recorded", recordId: fixture.recordId, persistence: "session-managed" };
}

function pending(fixture: Fixture, reason: "transition" | "stale-branch" | "append-failed") {
	return { registry: { status: "pending", recordId: fixture.recordId, reason } };
}

function observation(fixture: Fixture) {
	const entry = requireValue(fixture.manager.getBranch().at(-1));
	return { sessionId: fixture.key.sessionId, entryId: entry.id, parentId: entry.parentId };
}

function reference(fixture: Fixture) {
	return { schemaVersion: 1, kind: fixture.result.kind, operation: fixture.key, recordId: fixture.recordId };
}

const authorityChanges: readonly [string, (binding: BindingSnapshot) => BindingSnapshot][] = [
	[
		"generation",
		(binding) => decodeBindingSnapshot({ ...binding, generation: "generation_33333333-3333-4333-8333-333333333333" }),
	],
	["feedback", (binding) => ({ ...binding, feedback: { ...binding.feedback, sessionId: "other" } })],
	[
		"draft",
		(binding) =>
			decodeBindingSnapshot({
				...binding,
				draft: { id: "draft_22222222-2222-4222-8222-222222222222", directory: "/changed", entryFile: "index.html" },
			}),
	],
	["selection", (binding) => ({ ...binding, selectedVersion: { artefactId: binding.artefactId, version: 2 } })],
];

const failures: readonly [string, () => unknown][] = [
	["native Error", () => new Error("Authority unavailable")],
	["foreign-realm Error", (): unknown => runInNewContext('new Error("Foreign authority unavailable")')],
	[
		"revoked proxy",
		() => {
			const { proxy, revoke } = Proxy.revocable({}, {});
			revoke();
			return proxy;
		},
	],
	["non-Error symbol", () => Symbol("Authority unavailable")],
];

function onAppend(action: () => void): Parameters<AgentSession["subscribe"]>[0] {
	return (event) => {
		if (event.type === "entry_appended") {
			action();
		}
	};
}

function failAfterAbandon(throws: boolean, fail: () => never): void {
	if (throws) {
		fail();
	}
}

function appendDiagnostic(throws: boolean, cause: Readonly<Error>) {
	return throws ? { error: new PiRegistryAttemptError("append", cause) } : {};
}

function combinedCause(error: Readonly<Error> | undefined): unknown {
	if (!(error instanceof AggregateError)) {
		throw new Error("Missing combined append/observation error");
	}
	return error.cause;
}

function failureDetails(failure: unknown, error: Readonly<Error> | undefined) {
	const native = Error.isError(failure);
	return {
		direct: error === failure,
		nested: error?.cause === failure,
		expectedDirect: native,
		expectedNested: !native,
	};
}

function entryData(entry: ReadonlyDeep<SessionEntry> | undefined): unknown {
	if (entry?.type !== "custom") {
		throw new Error("Missing custom registry entry");
	}
	return entry.data;
}

function customType(kind: BindingMutationKind | "publish") {
	return kind === "publish" ? PUBLICATION_REFERENCE_TYPE : BINDING_MUTATION_REFERENCE_TYPE;
}

function recordIdOf(kind: BindingMutationKind | "publish", fixture: Fixture) {
	return kind === "publish" ? publicationRecordId(fixture.key) : bindingMutationRecordId(kind, fixture.key);
}

function otherKinds(kind: BindingMutationKind) {
	return [...kinds, "publish" as const].filter((other) => other !== kind);
}

function foreignKey(fixture: Fixture, foreign: boolean) {
	return foreign ? { ...fixture.key, sessionId: "foreign" } : fixture.key;
}

function hasMutationReferences(fixture: Fixture) {
	return fixture.manager
		.getEntries()
		.some((entry) => entry.type === "custom" && entry.customType === BINDING_MUTATION_REFERENCE_TYPE);
}

describe.each([...kinds, "publish"] as const)("pi %s historical registry evidence", (kind) => {
	it.each([
		{ throws: false, selected: "sibling" },
		{ throws: true, selected: "sibling" },
		{ throws: false, selected: "original" },
	] as const)(
		"retains a checked commit before a later malformed sibling (throws $throws, selects $selected)",
		async ({ throws, selected }) => {
			await withRegistryReference(kind, (fixture) => {
				const cause = new Error("Subscriber failed after installing a malformed sibling");
				const referenceType = customType(kind);
				const data = { schemaVersion: 1, kind, operation: fixture.key, recordId: fixture.recordId };
				const unsubscribe = fixture.runtime.session.subscribe(
					onAppend(() => {
						const original = requireValue(fixture.manager.getLeafEntry()).id;
						fixture.manager.branch(fixture.anchor);
						const sibling = fixture.manager.appendCustomEntry(referenceType, { ...data, schemaVersion: 2 });
						fixture.manager.branch({ original, sibling }[selected]);
						failAfterAbandon(throws, () => {
							throw cause;
						});
					}),
				);
				try {
					const outcome = fixture.record();
					const retained = requireValue(fixture.manager.getEntries().at(-2));
					const malformed = requireValue(fixture.manager.getEntries().at(-1));
					expect({ outcome, retained, malformed }).toStrictEqual({
						outcome: {
							registry: { status: "pending", recordId: fixture.recordId, reason: "stale-branch" },
							observation: { sessionId: fixture.key.sessionId, entryId: retained.id, parentId: fixture.anchor },
							error: siblingObservationError(throws, cause, malformedReferenceError(kind)),
						},
						retained: {
							type: "custom",
							customType: referenceType,
							data,
							id: retained.id,
							parentId: fixture.anchor,
							timestamp: retained.timestamp,
						},
						malformed: {
							type: "custom",
							customType: referenceType,
							data: { ...data, schemaVersion: 2 },
							id: malformed.id,
							parentId: fixture.anchor,
							timestamp: malformed.timestamp,
						},
					});
					expect(preservesAppendCause(throws, outcome.error, cause)).toBe(true);
				} finally {
					unsubscribe();
				}
			});
		},
	);
});

describe.each(kinds)("pi %s registry append", (kind) => {
	it("records only a checked operation reference and replays without another append", async () => {
		await withRegistry(kind, (fixture) => {
			const outcome = fixture.record();
			const entry = fixture.manager.getBranch().at(-1);
			expect({ outcome, entry }).toStrictEqual({
				outcome: { registry: recorded(fixture), observation: observation(fixture) },
				entry: {
					type: "custom",
					customType: BINDING_MUTATION_REFERENCE_TYPE,
					data: reference(fixture),
					id: entry?.id,
					parentId: fixture.anchor,
					timestamp: entry?.timestamp,
				},
			});
			const entries = fixture.manager.getEntries();
			expect({ replay: fixture.record(), entries: fixture.manager.getEntries() }).toStrictEqual({
				replay: outcome,
				entries,
			});
		});
	});

	it("does not confuse session-managed recording with a first custom-only session file flush", async () => {
		await withRegistry(
			kind,
			async (fixture) => {
				const file = requireValue(fixture.manager.getSessionFile());
				expect(fixture.record()).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
				await expect(access(file)).rejects.toSatisfy((error: unknown) => hasFileErrorCode(error, "ENOENT"));
				fixture.manager.appendMessage({ role: "user", content: "flush", timestamp: 0 });
				await expect(access(file)).resolves.toBeUndefined();
			},
			true,
		);
	});

	it.each([false, true])("retains independent commit evidence after branch abandonment (throw: %s)", async (throws) => {
		await withRegistry(kind, (fixture) => {
			const cause = new Error("Subscriber abandoned the commit");
			const unsubscribe = fixture.runtime.session.subscribe(
				onAppend(() => {
					fixture.manager.branch(fixture.anchor);
					failAfterAbandon(throws, () => {
						throw cause;
					});
				}),
			);
			try {
				const outcome = fixture.record();
				const retained = requireValue(fixture.manager.getEntries().at(-1));
				expect({ outcome, leaf: fixture.manager.getLeafId(), retained }).toStrictEqual({
					outcome: {
						...pending(fixture, "stale-branch"),
						observation: { sessionId: fixture.key.sessionId, entryId: retained.id, parentId: fixture.anchor },
						...appendDiagnostic(throws, cause),
					},
					leaf: fixture.anchor,
					retained: {
						type: "custom",
						customType: BINDING_MUTATION_REFERENCE_TYPE,
						data: reference(fixture),
						id: retained.id,
						parentId: fixture.anchor,
						timestamp: retained.timestamp,
					},
				});
			} finally {
				unsubscribe();
			}
		});
	});

	it("does not adopt a pre-existing abandoned entry after a real persistence rollback", async () => {
		await withRegistry(
			kind,
			async (fixture) => {
				fixture.manager.appendMessage({ role: "user", content: "flush", timestamp: 0 });
				expect(fixture.record().registry).toStrictEqual(recorded(fixture));
				fixture.manager.branch(fixture.anchor);
				const file = requireValue(fixture.manager.getSessionFile());
				await rename(file, `${file}.saved`);
				await mkdir(file);
				const entries = fixture.manager.getEntries();
				const outcome = fixture.record();
				expect({
					outcome,
					entries: fixture.manager.getEntries(),
					leaf: fixture.manager.getLeafId(),
					stage: outcome.error?.stage,
					directoryFailure: hasFileErrorCode(outcome.error?.cause, "EISDIR"),
				}).toStrictEqual({
					outcome: { ...pending(fixture, "append-failed"), error: outcome.error },
					entries,
					leaf: fixture.anchor,
					stage: "append",
					directoryFailure: true,
				});
				expect(outcome.error).toBeInstanceOf(PiRegistryAttemptError);
			},
			true,
		);
	});

	it("retains evidence when a post-commit subscriber disposes the real SDK context", async () => {
		await withRegistry(kind, (fixture) => {
			const cause = new Error("Disposed after commit");
			fixture.runtime.session.subscribe(
				onAppend(() => {
					fixture.runtime.session.dispose();
					throw cause;
				}),
			);
			const outcome = fixture.record();
			expect(outcome).toStrictEqual({
				...pending(fixture, "stale-branch"),
				observation: observation(fixture),
				error: outcome.error,
			});
			expect(outcome.error?.stage).toBe("observe");
			expect(combinedCause(outcome.error?.cause)).toStrictEqual(new PiRegistryAttemptError("append", cause));
		});
	});

	it.each(authorityChanges)("rejects a changed complete successor %s", async (_name, change) => {
		await withRegistry(kind, (fixture) => {
			fixture.changeBinding(change(fixture.result.binding));
			const entries = fixture.manager.getEntries();
			expect({ outcome: fixture.record(), entries: fixture.manager.getEntries() }).toStrictEqual({
				outcome: pending(fixture, "stale-branch"),
				entries,
			});
		});
	});

	it("requires original ancestry even without an explicit anchor", async () => {
		await withRegistry(kind, (fixture) => {
			const { anchorEntryId: _anchor, ...origin } = fixture.origin;
			expect(fixture.append.record(fixture.key, origin, fixture.recordId, fixture.result)).toStrictEqual({
				registry: recorded(fixture),
				observation: observation(fixture),
			});
			fixture.manager.resetLeaf();
			const entries = fixture.manager.getEntries();
			expect({
				outcome: fixture.append.record(fixture.key, origin, fixture.recordId, fixture.result),
				entries: fixture.manager.getEntries(),
			}).toStrictEqual({
				outcome: pending(fixture, "stale-branch"),
				entries,
			});
		});
	});

	it("uses the full real branch ancestry rather than the compacted context", async () => {
		await withRegistry(kind, (fixture) => {
			const kept = fixture.manager.appendCustomEntry("kept-after-compaction", {});
			fixture.manager.appendCompaction("Fixture summary", kept, 1000);
			expect(fixture.manager.buildContextEntries().some((entry) => entry.id === fixture.anchor)).toBe(false);
			expect(fixture.record()).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
		});
	});

	it("checks the final real leaf again after authority validation", async () => {
		await withRegistry(kind, (fixture) => {
			const append = new PiBindingMutationRegistryAppend(
				fixture.original.pi,
				fixture.original.ctx,
				fixture.original.lifetime.signal,
				() => {
					fixture.manager.appendCustomEntry("moved", {});
					return true;
				},
			);
			expect(append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result)).toStrictEqual(
				pending(fixture, "stale-branch"),
			);
			expect(hasMutationReferences(fixture)).toBe(false);
		});
	});

	it("rejects changed sessions and runtime lifetime before a new append", async () => {
		await withRegistry(kind, (fixture) => {
			fixture.original.lifetime.abort();
			expect(fixture.record()).toStrictEqual(pending(fixture, "stale-branch"));
			fixture.manager.newSession();
			expect(fixture.record()).toStrictEqual(pending(fixture, "stale-branch"));
		});
	});

	it("inspects absence and accepted references without appending or guessing a failed attempt", async () => {
		await withRegistry(kind, (fixture) => {
			const entries = fixture.manager.getEntries();
			expect({
				result: fixture.append.inspect(fixture.key, fixture.origin, fixture.recordId, fixture.result),
				entries: fixture.manager.getEntries(),
			}).toStrictEqual({
				result: { registry: { status: "pending", recordId: fixture.recordId, reason: "unrecorded" } },
				entries,
			});
			const accepted = fixture.record();
			const recordedEntries = fixture.manager.getEntries();
			expect({
				result: fixture.append.inspect(fixture.key, fixture.origin, fixture.recordId, fixture.result),
				entries: fixture.manager.getEntries(),
			}).toStrictEqual({ result: accepted, entries: recordedEntries });
			fixture.manager.resetLeaf();
			expect({
				result: fixture.append.inspect(fixture.key, fixture.origin, fixture.recordId, fixture.result),
				entries: fixture.manager.getEntries(),
			}).toStrictEqual({ result: pending(fixture, "stale-branch"), entries: recordedEntries });
		});
	});

	it("keeps transition work pending and drains only after cancelled navigation releases its barrier", async () => {
		await withRegistry(kind, async (fixture) => {
			fixture.manager.appendCustomEntry("later", {});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			fixture.setBeforeTree(() => {
				entered.resolve();
				return release.promise;
			});
			fixture.setCancel(true);
			const navigation = fixture.runtime.session.navigateTree(fixture.anchor);
			try {
				await entered.promise;
				expect({
					idle: fixture.original.ctx.isIdle(),
					signal: fixture.original.ctx.signal,
					attempt: fixture.record(),
					inspection: fixture.append.inspect(fixture.key, fixture.origin, fixture.recordId, fixture.result),
				}).toStrictEqual({
					idle: false,
					signal: undefined,
					attempt: pending(fixture, "transition"),
					inspection: pending(fixture, "transition"),
				});
			} finally {
				release.resolve();
			}
			await expect(navigation).resolves.toStrictEqual({ cancelled: true });
			expect(fixture.record()).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
			fixture.setCancel(false);
			await fixture.runtime.session.navigateTree(requireValue(fixture.manager.getBranch()[0]?.id));
			expect(fixture.record()).toStrictEqual(pending(fixture, "stale-branch"));
		});
	});

	it("replays an active reference as a read before lifetime, phase or authority gates", async () => {
		await withRegistry(kind, async (fixture) => {
			const accepted = fixture.record();
			fixture.changeAnchor();
			fixture.original.lifetime.abort();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			fixture.setBeforeTree(() => {
				entered.resolve();
				return release.promise;
			});
			fixture.setCancel(true);
			const navigation = fixture.runtime.session.navigateTree(fixture.anchor);
			try {
				await entered.promise;
				const entries = fixture.manager.getEntries();
				expect({ attempt: fixture.record(), entries: fixture.manager.getEntries() }).toStrictEqual({
					attempt: accepted,
					entries,
				});
			} finally {
				release.resolve();
				await navigation;
			}
		});
	});

	it.each([
		{ name: "undefined", signal: undefined },
		{ name: "unrelated", signal: new AbortController().signal },
	])("retains constructor cancellation when supplementary admission is $name", async (admission) => {
		await withRegistry(kind, async (fixture) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			fixture.setBeforeAgent(() => {
				entered.resolve();
				return release.promise;
			});
			const prompt = fixture.runtime.session.prompt("offline retained admission");
			try {
				await entered.promise;
				const append = new PiBindingMutationRegistryAppend(
					fixture.original.pi,
					fixture.original.ctx,
					fixture.original.lifetime.signal,
					() => true,
					{ signal: admission.signal },
				);
				const accepted = append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result);
				const abort = fixture.runtime.session.abort();
				release.resolve();
				await abort;
				await prompt;
				expect(append.inspect(fixture.key, fixture.origin, fixture.recordId, fixture.result)).toStrictEqual(accepted);
				fixture.manager.branch(fixture.anchor);
				expect(append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result)).toStrictEqual(
					pending(fixture, "stale-branch"),
				);
			} finally {
				release.resolve();
				await prompt;
			}
		});
	});

	it("admits active agent work but rejects its current and retained cancellation signals", async () => {
		await withRegistry(kind, async (fixture) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			fixture.setBeforeAgent(() => {
				entered.resolve();
				return release.promise;
			});
			const prompt = fixture.runtime.session.prompt("offline fixture");
			try {
				await entered.promise;
				const append = new PiBindingMutationRegistryAppend(
					fixture.original.pi,
					fixture.original.ctx,
					fixture.original.lifetime.signal,
					() => true,
				);
				expect(fixture.record()).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
				const abort = fixture.runtime.session.abort();
				fixture.manager.branch(fixture.anchor);
				expect({ signal: fixture.original.ctx.signal?.aborted, attempt: fixture.record() }).toStrictEqual({
					signal: true,
					attempt: pending(fixture, "stale-branch"),
				});
				release.resolve();
				await abort;
				await prompt;
				expect({
					signal: fixture.original.ctx.signal,
					attempt: append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result),
				}).toStrictEqual({ signal: undefined, attempt: pending(fixture, "stale-branch") });
			} finally {
				release.resolve();
				await prompt;
			}
		});
	});

	it.each(failures)("preserves %s thrown by authority before guarded classification", async (_name, createFailure) => {
		await withRegistry(kind, (fixture) => {
			const failure = createFailure();
			const append = new PiBindingMutationRegistryAppend(
				fixture.original.pi,
				fixture.original.ctx,
				fixture.original.lifetime.signal,
				() => {
					throw failure;
				},
			);
			const entries = fixture.manager.getEntries();
			const outcome = append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result);
			const details = failureDetails(failure, outcome.error?.cause);
			expect({
				registry: outcome.registry,
				observation: outcome.observation,
				stage: outcome.error?.stage,
				details: { direct: details.direct, nested: details.nested },
				entries: fixture.manager.getEntries(),
			}).toStrictEqual({
				...pending(fixture, "stale-branch"),
				observation: undefined,
				stage: "validate",
				details: { direct: details.expectedDirect, nested: details.expectedNested },
				entries,
			});
			expect(outcome.error).toBeInstanceOf(PiRegistryAttemptError);
		});
	});

	it.each(otherKinds(kind))(
		"does not acknowledge a different kind's %s entry with the same operation",
		async (other) => {
			await withRegistry(kind, (fixture) => {
				const otherId = recordIdOf(other, fixture);
				fixture.manager.appendCustomEntry(customType(other), {
					schemaVersion: 1,
					kind: other,
					operation: fixture.key,
					recordId: otherId,
				});
				const parentId = fixture.manager.getLeafId();
				const outcome = fixture.record();
				const entry = requireValue(fixture.manager.getBranch().at(-1));
				expect(outcome).toStrictEqual({
					registry: recorded(fixture),
					observation: { sessionId: fixture.key.sessionId, entryId: entry.id, parentId },
				});
				expect(entryData(entry)).toStrictEqual(reference(fixture));
			});
		},
	);

	it("does not let a binding mutation entry acknowledge publication with the same operation", async () => {
		await withRegistry(kind, (fixture) => {
			fixture.record();
			const append = new PiPublicationRegistryAppend(
				fixture.original.pi,
				fixture.original.ctx,
				fixture.original.lifetime.signal,
				() => false,
			);
			const recordId = publicationRecordId(fixture.key);
			expect(append.record(fixture.key, fixture.origin, recordId, fixture.publicationResult)).toStrictEqual({
				registry: { status: "pending", recordId, reason: "stale-branch" },
			});
		});
	});

	it.each(["storageId", "consumerId", "operationId"] as const)(
		"requires the complete operation identity: %s",
		async (field) => {
			await withRegistry(kind, (fixture) => {
				const differences = {
					storageId: "22222222-2222-4222-8222-222222222222",
					consumerId: "other",
					operationId: newOperationId(),
				};
				const key = { ...fixture.key, [field]: differences[field] };
				fixture.manager.appendCustomEntry(BINDING_MUTATION_REFERENCE_TYPE, {
					schemaVersion: 1,
					kind,
					operation: key,
					recordId: bindingMutationRecordId(kind, key),
				});
				const parentId = fixture.manager.getLeafId();
				const outcome = fixture.record();
				expect(outcome).toStrictEqual({
					registry: recorded(fixture),
					observation: { ...observation(fixture), parentId },
				});
			});
		},
	);

	it.each([false, true])(
		"fails closed on malformed relevant references, including foreign entries (foreign: %s)",
		async (foreign) => {
			await withRegistry(kind, (fixture) => {
				fixture.record();
				const key = foreignKey(fixture, foreign);
				fixture.manager.appendCustomEntry(BINDING_MUTATION_REFERENCE_TYPE, {
					...reference(fixture),
					schemaVersion: 2,
					operation: key,
					recordId: bindingMutationRecordId(kind, key),
				});
				const entries = fixture.manager.getEntries();
				const outcome = fixture.record();
				expect({ outcome, entries: fixture.manager.getEntries() }).toStrictEqual({
					outcome: {
						...pending(fixture, "stale-branch"),
						error: new PiRegistryAttemptError(
							"validate",
							new InputValidationError("Invalid Pi binding mutation reference"),
						),
					},
					entries,
				});
			});
		},
	);

	it("fails closed on malformed legacy publication references", async () => {
		await withRegistry(kind, (fixture) => {
			fixture.manager.appendCustomEntry(PUBLICATION_REFERENCE_TYPE, {
				schemaVersion: 2,
				kind: "publish",
				operation: fixture.key,
				recordId: publicationRecordId(fixture.key),
			});
			const entries = fixture.manager.getEntries();
			expect({ outcome: fixture.record(), entries: fixture.manager.getEntries() }).toStrictEqual({
				outcome: {
					...pending(fixture, "stale-branch"),
					error: new PiRegistryAttemptError("validate", new InputValidationError("Invalid Pi publication reference")),
				},
				entries,
			});
		});
	});

	it("does not replay publication past a malformed binding mutation reference", async () => {
		await withRegistry(kind, (fixture) => {
			const append = new PiPublicationRegistryAppend(
				fixture.original.pi,
				fixture.original.ctx,
				fixture.original.lifetime.signal,
				() => true,
			);
			const recordId = publicationRecordId(fixture.key);
			expect(append.record(fixture.key, fixture.origin, recordId, fixture.publicationResult).registry).toStrictEqual({
				status: "recorded",
				recordId,
				persistence: "session-managed",
			});
			fixture.manager.appendCustomEntry(BINDING_MUTATION_REFERENCE_TYPE, { ...reference(fixture), schemaVersion: 2 });
			const entries = fixture.manager.getEntries();
			expect({
				outcome: append.record(fixture.key, fixture.origin, recordId, fixture.publicationResult),
				entries: fixture.manager.getEntries(),
			}).toStrictEqual({
				outcome: {
					registry: { status: "pending", recordId, reason: "stale-branch" },
					error: new PiRegistryAttemptError(
						"validate",
						new InputValidationError("Invalid Pi binding mutation reference"),
					),
				},
				entries,
			});
		});
	});

	it("does not copy binding facts into custom entries or accept them when supplied", async () => {
		await withRegistry(kind, (fixture) => {
			fixture.manager.appendCustomEntry(BINDING_MUTATION_REFERENCE_TYPE, {
				...reference(fixture),
				binding: fixture.result.binding,
			});
			const outcome = fixture.record();
			expect(outcome).toStrictEqual({ ...pending(fixture, "stale-branch"), error: outcome.error });
			expect(outcome.error?.cause).toBeInstanceOf(InputValidationError);
		});
	});

	it("preserves inherited foreign-session entries without acknowledging or rerouting them", async () => {
		await withRegistry(kind, async (fixture) => {
			const accepted = requireValue(fixture.record().observation);
			await fixture.runtime.fork(accepted.entryId, { position: "at" });
			const active = fixture.active();
			const sessionId = active.ctx.sessionManager.getSessionId();
			const key = { ...fixture.key, sessionId, operationId: newOperationId() };
			const recordId = bindingMutationRecordId(kind, key);
			const origin = { ...fixture.origin, sessionId, anchorEntryId: accepted.entryId };
			const result = {
				...fixture.result,
				binding: { ...fixture.result.binding, feedback: { ...fixture.result.binding.feedback, sessionId } },
			};
			const append = new PiBindingMutationRegistryAppend(
				active.pi,
				active.ctx,
				active.lifetime.signal,
				(source, expected, branch) =>
					isDeepStrictEqual(
						{ source, expected, hasAnchor: branch.entries.some((entry) => entry.id === accepted.entryId) },
						{ source: origin, expected: result, hasAnchor: true },
					),
			);
			expect(append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result)).toStrictEqual(
				pending(fixture, "stale-branch"),
			);
			const parentId = active.ctx.sessionManager.getLeafId();
			const outcome = append.record(key, origin, recordId, result);
			const entry = requireValue(active.ctx.sessionManager.getBranch().at(-1));
			expect({
				outcome,
				inherited: entryData(active.ctx.sessionManager.getEntry(accepted.entryId)),
				oldFeedback: fixture.result.binding.feedback.sessionId,
			}).toStrictEqual({
				outcome: {
					registry: { status: "recorded", recordId, persistence: "session-managed" },
					observation: { sessionId, entryId: entry.id, parentId },
				},
				inherited: reference(fixture),
				oldFeedback: fixture.key.sessionId,
			});
		});
	});

	it("validates the logical record ID and origin before touching Pi", async () => {
		await withRegistry(kind, (fixture) => {
			expect(() => fixture.append.record(fixture.key, fixture.origin, "unrelated", fixture.result)).toThrow(
				InputValidationError,
			);
			expect(() =>
				fixture.append.record(
					fixture.key,
					{ ...fixture.origin, consumerId: "other" },
					fixture.recordId,
					fixture.result,
				),
			).toThrow(InputValidationError);
		});
	});
});
