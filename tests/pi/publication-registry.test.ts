import { access, mkdir, readFile, rename } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { publicationRecordId } from "../../src/domain/publication.ts";
import { decodeBindingSnapshot } from "../../src/domain/storage-model.ts";
import {
	PiPublicationRegistryAppend,
	PiRegistryAttemptError,
	PUBLICATION_REFERENCE_TYPE,
} from "../../src/pi/publication-registry.ts";
import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { registryFixture } from "./publication-registry-fixture.ts";

type Fixture = Awaited<ReturnType<typeof registryFixture>>;
type ReadonlyFixture = ReadonlyDeep<Fixture>;

function recorded(fixture: ReadonlyFixture) {
	return { status: "recorded", recordId: fixture.recordId, persistence: "session-managed" };
}

function pending(fixture: ReadonlyFixture, reason: "transition" | "stale-branch" | "append-failed") {
	return { registry: { status: "pending", recordId: fixture.recordId, reason } };
}

function requireValue<Value>(value: Value | undefined): Value {
	if (value === undefined) {
		throw new Error("Missing real Pi test fixture value");
	}
	return value;
}

function observation(fixture: ReadonlyFixture) {
	const entry = requireValue(fixture.manager.getBranch().at(-1));
	return { sessionId: fixture.key.sessionId, entryId: entry.id, parentId: entry.parentId };
}

function reference(fixture: ReadonlyFixture) {
	return { schemaVersion: 1, kind: "publish", operation: fixture.key, recordId: fixture.recordId };
}

async function fileExists(file: string): Promise<boolean> {
	try {
		await access(file);
		return true;
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return false;
		}
		throw error;
	}
}

const withRegistry: (
	run: (fixture: ReadonlyFixture) => void | Promise<void>,
	persistent?: boolean,
) => Promise<void> = async (run, persistent = false) => {
	const fixture = await registryFixture(persistent);
	try {
		await run(fixture);
	} finally {
		await fixture.close();
	}
};

const invalidReferences: readonly [string, (fixture: ReadonlyFixture) => unknown][] = [
	["unknown version", (fixture) => ({ ...reference(fixture), schemaVersion: 2 })],
	["malformed", () => ({})],
	[
		"unknown foreign-session version",
		(fixture) => {
			const operation = { ...fixture.key, sessionId: "other" };
			return { ...reference(fixture), schemaVersion: 2, operation, recordId: publicationRecordId(operation) };
		},
	],
	["copied receipt facts", (fixture) => ({ ...reference(fixture), binding: fixture.result.successorBinding })],
	["wrong logical ID", (fixture) => ({ ...reference(fixture), recordId: "unrelated" })],
];

const thrownFailures: readonly {
	readonly kind: string;
	readonly createFailure: () => unknown;
	readonly message: string;
	readonly direct: boolean;
	readonly nested: boolean;
}[] = [
	{
		kind: "revoked proxy",
		createFailure: () => {
			const { proxy, revoke } = Proxy.revocable({}, {});
			revoke();
			return proxy;
		},
		message: "Pi threw a non-Error value",
		direct: false,
		nested: true,
	},
	{
		kind: "foreign-realm Error",
		createFailure: (): unknown => runInNewContext('new Error("Foreign error sentinel")'),
		message: "Foreign error sentinel",
		direct: true,
		nested: false,
	},
	{
		kind: "non-Error symbol",
		createFailure: () => Symbol("Failure sentinel"),
		message: "Pi threw a non-Error value",
		direct: false,
		nested: true,
	},
];

function appendSubscriber(action: () => void, before?: () => void): Parameters<AgentSession["subscribe"]>[0] {
	return (event) => {
		if (event.type === "entry_appended") {
			before?.();
			action();
		}
	};
}

function aggregateCause(error: Readonly<Error> | undefined): unknown {
	if (!(error instanceof AggregateError)) {
		throw new Error("Missing aggregate failure");
	}
	return error.cause;
}

function hasReference(fixture: ReadonlyFixture): boolean {
	return fixture.manager
		.getEntries()
		.some((entry) => entry.type === "custom" && entry.customType === PUBLICATION_REFERENCE_TYPE);
}

async function replaceSameSession(fixture: ReadonlyFixture, mode: string): Promise<void> {
	if (mode === "reload") {
		await fixture.runtime.session.reload();
		return;
	}
	fixture.manager.appendMessage({ role: "user", content: "flush before resume", timestamp: 0 });
	await fixture.runtime.switchSession(requireValue(fixture.manager.getSessionFile()));
}

describe("pi publication registry append", () => {
	it("records a publication on the active branch without reading unrelated branches", async () => {
		await withRegistry((fixture) => {
			fixture.manager.appendCustomEntry("sibling");
			fixture.manager.branch(fixture.anchor);
			using entries = vi.spyOn(fixture.manager, "getEntries");
			entries.mockImplementation(() => {
				throw new Error("The full session is unavailable");
			});
			const outcome = fixture.record();
			expect(outcome).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
		});
	});

	it("records only a checked reference using real void append, replays exactly and flushes later", async () => {
		await withRegistry(async (fixture) => {
			const file = requireValue(fixture.manager.getSessionFile());
			await expect(fileExists(file)).resolves.toBe(false);
			const outcome = fixture.record();
			const entry = fixture.manager.getBranch().at(-1);
			expect({ outcome, entry, exists: await fileExists(file) }).toStrictEqual({
				outcome: { registry: recorded(fixture), observation: observation(fixture) },
				entry: {
					type: "custom",
					customType: PUBLICATION_REFERENCE_TYPE,
					data: reference(fixture),
					id: outcome.observation?.entryId,
					parentId: fixture.anchor,
					timestamp: entry?.timestamp,
				},
				exists: false,
			});
			const entries = fixture.manager.getEntries();
			expect({ replay: fixture.record(), entries: fixture.manager.getEntries() }).toStrictEqual({
				replay: outcome,
				entries,
			});
			fixture.manager.appendMessage({ role: "user", content: "flush", timestamp: 0 });
			const saved = await readFile(file, "utf8");
			const persistedEntry: unknown = JSON.parse(requireValue(saved.trim().split("\n").at(-2)));
			expect({ saved: persistedEntry, reopened: SessionManager.open(file).getBranch() }).toStrictEqual({
				saved: entry,
				reopened: fixture.manager.getBranch(),
			});
		}, true);
	});

	it("preserves an actual post-commit subscriber exception alongside observed success", async () => {
		await withRegistry((fixture) => {
			const cause = new Error("Subscriber failed after commit");
			const unsubscribe = fixture.runtime.session.subscribe(
				appendSubscriber(() => {
					throw cause;
				}),
			);
			try {
				const outcome = fixture.record();
				expect(outcome).toStrictEqual({
					registry: recorded(fixture),
					observation: observation(fixture),
					error: new PiRegistryAttemptError("append", cause),
				});
				expect(outcome.error?.cause).toBe(cause);
				expect(fixture.record()).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
			} finally {
				unsubscribe();
			}
		});
	});

	it.each(thrownFailures)(
		"preserves $kind from a post-commit subscriber without losing the reference",
		async ({ createFailure, message, direct, nested }) => {
			await withRegistry((fixture) => {
				const failure = createFailure();
				const unsubscribe = fixture.runtime.session.subscribe(
					appendSubscriber(() => {
						throw failure;
					}),
				);
				try {
					const outcome = fixture.record();
					const diagnostic = requireValue(outcome.error);
					const entry = requireValue(fixture.manager.getBranch().at(-1));
					expect({
						registry: outcome.registry,
						observation: outcome.observation,
						entry,
						error: {
							name: diagnostic.name,
							stage: diagnostic.stage,
							message: diagnostic.cause.message,
							direct: diagnostic.cause === failure,
							nested: diagnostic.cause.cause === failure,
						},
					}).toStrictEqual({
						registry: recorded(fixture),
						observation: observation(fixture),
						entry: {
							type: "custom",
							customType: PUBLICATION_REFERENCE_TYPE,
							data: reference(fixture),
							id: entry.id,
							parentId: fixture.anchor,
							timestamp: entry.timestamp,
						},
						error: { name: "PiRegistryAttemptError", stage: "append", message, direct, nested },
					});
					expect(diagnostic).toBeInstanceOf(PiRegistryAttemptError);
					expect(fixture.record()).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
				} finally {
					unsubscribe();
				}
			});
		},
	);

	it("preserves the exact committed reference when a subscriber restores the pre-append leaf and throws", async () => {
		await withRegistry((fixture) => {
			const cause = new Error("Subscriber abandoned the committed reference");
			const unsubscribe = fixture.runtime.session.subscribe(
				appendSubscriber(
					() => {
						throw cause;
					},
					() => {
						fixture.manager.branch(fixture.anchor);
					},
				),
			);
			try {
				const outcome = fixture.record();
				const retained = requireValue(fixture.manager.getEntries().at(-1));
				expect(outcome).toStrictEqual({
					...pending(fixture, "stale-branch"),
					observation: { sessionId: fixture.key.sessionId, entryId: retained.id, parentId: fixture.anchor },
					error: new PiRegistryAttemptError("append", cause),
				});
				expect({ leaf: fixture.manager.getLeafId(), active: fixture.manager.getBranch(), retained }).toStrictEqual({
					leaf: fixture.anchor,
					active: fixture.manager.getBranch(fixture.anchor),
					retained: {
						type: "custom",
						customType: PUBLICATION_REFERENCE_TYPE,
						data: reference(fixture),
						id: retained.id,
						parentId: fixture.anchor,
						timestamp: retained.timestamp,
					},
				});
				expect(outcome.error?.cause).toBe(cause);
			} finally {
				unsubscribe();
			}
		});
	});

	it("preserves post-append branch evidence even if a subscriber invalidates the SDK context", async () => {
		await withRegistry((fixture) => {
			const cause = new Error("Subscriber disposed the session after commit");
			fixture.runtime.session.subscribe(
				appendSubscriber(
					() => {
						throw cause;
					},
					() => {
						fixture.runtime.session.dispose();
					},
				),
			);
			const outcome = fixture.record();
			expect(outcome).toStrictEqual({
				...pending(fixture, "stale-branch"),
				observation: observation(fixture),
				error: outcome.error,
			});
			expect(outcome.error).toBeInstanceOf(PiRegistryAttemptError);
			const combined = outcome.error?.cause;
			expect(combined).toBeInstanceOf(AggregateError);
			expect(aggregateCause(combined)).toStrictEqual(new PiRegistryAttemptError("append", cause));
		});
	});

	it("recognises a persisted append after a subscriber reloads the file and leaves the branch", async () => {
		await withRegistry((fixture) => {
			const parentId = fixture.manager.appendMessage({ role: "user", content: "flush", timestamp: 0 });
			const file = requireValue(fixture.manager.getSessionFile());
			const unsubscribe = fixture.runtime.session.subscribe(
				appendSubscriber(() => {
					fixture.manager.setSessionFile(file);
					fixture.manager.branch(parentId);
				}),
			);
			try {
				const outcome = fixture.record();
				const retained = requireValue(fixture.manager.getEntries().at(-1));
				expect(outcome).toStrictEqual({
					...pending(fixture, "stale-branch"),
					observation: { sessionId: fixture.key.sessionId, entryId: retained.id, parentId },
				});
			} finally {
				unsubscribe();
			}
		}, true);
	});

	it("reports real persistence rollback without a pre-append observation", async () => {
		await withRegistry(async (fixture) => {
			fixture.manager.appendMessage({ role: "user", content: "flush", timestamp: 0 });
			const file = requireValue(fixture.manager.getSessionFile());
			await rename(file, `${file}.saved`);
			await mkdir(file);
			const before = { leaf: fixture.manager.getLeafId(), entries: fixture.manager.getEntries() };
			const outcome = fixture.record();
			expect(outcome.error).toBeInstanceOf(PiRegistryAttemptError);
			expect({
				stage: outcome.error?.stage,
				directoryFailure: hasFileErrorCode(outcome.error?.cause, "EISDIR"),
			}).toStrictEqual({ stage: "append", directoryFailure: true });
			expect(outcome).toStrictEqual({ ...pending(fixture, "append-failed"), error: outcome.error });
			expect({ leaf: fixture.manager.getLeafId(), entries: fixture.manager.getEntries() }).toStrictEqual(before);
		}, true);
	});

	it("does not mistake a pre-existing abandoned reference for a new commit after persistence rollback", async () => {
		await withRegistry(async (fixture) => {
			fixture.manager.appendMessage({ role: "user", content: "flush", timestamp: 0 });
			const prior = fixture.record();
			fixture.manager.branch(fixture.anchor);
			const file = requireValue(fixture.manager.getSessionFile());
			await rename(file, `${file}.saved`);
			await mkdir(file);
			const entries = fixture.manager.getEntries();
			const outcome = fixture.record();
			expect({ prior: prior.registry, outcome, entries: fixture.manager.getEntries() }).toStrictEqual({
				prior: recorded(fixture),
				outcome: { ...pending(fixture, "append-failed"), error: outcome.error },
				entries,
			});
			expect({
				stage: outcome.error?.stage,
				directoryFailure: hasFileErrorCode(outcome.error?.cause, "EISDIR"),
			}).toStrictEqual({ stage: "append", directoryFailure: true });
		}, true);
	});

	it.each(["generation", "routing", "draft", "selectedVersion", "origin", "ancestry"])(
		"rejects a stale complete authority check: %s",
		async (change) => {
			await withRegistry((fixture) => {
				fixture.changeAuthority(change);
				const entries = fixture.manager.getEntries();
				expect(fixture.record()).toStrictEqual(pending(fixture, "stale-branch"));
				expect(fixture.manager.getEntries()).toStrictEqual(entries);
			});
		},
	);

	it("does not grant universal branch authority when the origin has no anchor", async () => {
		await withRegistry((fixture) => {
			fixture.manager.resetLeaf();
			const { anchorEntryId: _anchor, ...origin } = fixture.origin;
			expect(fixture.append.record(fixture.key, origin, fixture.recordId, fixture.result)).toStrictEqual(
				pending(fixture, "stale-branch"),
			);
		});
	});

	it("rejects a changed real session ID", async () => {
		await withRegistry((fixture) => {
			fixture.manager.newSession();
			expect(fixture.record()).toStrictEqual(pending(fixture, "stale-branch"));
		});
	});

	it("rejects an aborted runtime lifetime before any append", async () => {
		await withRegistry((fixture) => {
			fixture.original.lifetime.abort();
			expect(fixture.record()).toStrictEqual(pending(fixture, "stale-branch"));
		});
	});

	it("accepts a real active agent signal and rejects a retained aborted run before a new append", async () => {
		await withRegistry(async (fixture) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			fixture.setBeforeAgent(() => {
				entered.resolve();
				return release.promise;
			});
			const prompt = fixture.runtime.session.prompt("offline fixture");
			try {
				await entered.promise;
				expect({ idle: fixture.original.ctx.isIdle(), signal: fixture.original.ctx.signal?.aborted }).toStrictEqual({
					idle: false,
					signal: false,
				});
				const append = new PiPublicationRegistryAppend(
					fixture.original.pi,
					fixture.original.ctx,
					fixture.original.lifetime.signal,
					() => true,
				);
				expect(fixture.record()).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
				const abort = fixture.runtime.session.abort();
				fixture.manager.branch(fixture.anchor);
				expect({ currentSignal: fixture.original.ctx.signal?.aborted, attempt: fixture.record() }).toStrictEqual({
					currentSignal: true,
					attempt: pending(fixture, "stale-branch"),
				});
				release.resolve();
				await abort;
				await prompt;
				const entries = fixture.manager.getEntries();
				expect({
					currentSignal: fixture.original.ctx.signal,
					attempt: append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result),
					entries: fixture.manager.getEntries(),
				}).toStrictEqual({ currentSignal: undefined, attempt: pending(fixture, "stale-branch"), entries });
			} finally {
				release.resolve();
				await prompt;
			}
		});
	});

	it("distinguishes cancelled navigation from successful branch changes with a transition barrier", async () => {
		await withRegistry(async (fixture) => {
			fixture.manager.appendCustomEntry("later", {});
			const target = requireValue(fixture.manager.getBranch()[0]?.id);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			fixture.setBeforeTree(() => {
				entered.resolve();
				return release.promise;
			});
			fixture.setCancel(true);
			const navigation = fixture.runtime.session.navigateTree(target);
			try {
				await entered.promise;
				expect({
					idle: fixture.original.ctx.isIdle(),
					signal: fixture.original.ctx.signal,
					attempt: fixture.record(),
				}).toStrictEqual({ idle: false, signal: undefined, attempt: pending(fixture, "transition") });
			} finally {
				release.resolve();
			}
			await expect(navigation).resolves.toStrictEqual({ cancelled: true });
			expect(fixture.record()).toStrictEqual({ registry: recorded(fixture), observation: observation(fixture) });
			fixture.setCancel(false);
			await fixture.runtime.session.navigateTree(target);
			expect({ attempt: fixture.record(), retained: hasReference(fixture) }).toStrictEqual({
				attempt: pending(fixture, "stale-branch"),
				retained: true,
			});
		});
	});

	it("replays an existing active reference despite a later generation, phase or lifetime change", async () => {
		await withRegistry(async (fixture) => {
			const recordedOutcome = fixture.record();
			fixture.changeAuthority("generation");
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
				expect({ outcome: fixture.record(), entries: fixture.manager.getEntries() }).toStrictEqual({
					outcome: recordedOutcome,
					entries,
				});
			} finally {
				release.resolve();
				await navigation;
			}
		});
	});

	it("rejects an earlier delayed callback after real replacement but not cancelled replacement", async () => {
		await withRegistry(async (fixture) => {
			fixture.setCancel(true);
			await expect(fixture.runtime.newSession()).resolves.toStrictEqual({ cancelled: true });
			expect(fixture.record().registry).toStrictEqual(recorded(fixture));
			const release = Promise.withResolvers<void>();
			async function delayedRecord() {
				await release.promise;
				return fixture.record();
			}
			const delayed = delayedRecord();
			fixture.setCancel(false);
			await expect(fixture.runtime.newSession()).resolves.toStrictEqual({ cancelled: false });
			release.resolve();
			const outcome = await delayed;
			expect({ outcome, errors: fixture.errors }).toStrictEqual({
				outcome: { ...pending(fixture, "stale-branch"), error: outcome.error },
				errors: [],
			});
			expect(outcome.error).toBeInstanceOf(PiRegistryAttemptError);
		});
	});

	it.each(["reload", "resume"])(
		"replays with fresh SDK bindings and the same session identity after %s",
		async (mode) => {
			await withRegistry(async (fixture) => {
				const accepted = fixture.record();
				await replaceSameSession(fixture, mode);
				const active = fixture.active();
				const replay = new PiPublicationRegistryAppend(active.pi, active.ctx, active.lifetime.signal, () => {
					throw new Error("Replay must not ask for fresh write authority");
				});
				const entries = active.ctx.sessionManager.getEntries();
				expect({
					outcome: replay.record(fixture.key, fixture.origin, fixture.recordId, fixture.result),
					entries: active.ctx.sessionManager.getEntries(),
					sessionId: active.ctx.sessionManager.getSessionId(),
				}).toStrictEqual({ outcome: accepted, entries, sessionId: fixture.key.sessionId });
				const stale = fixture.record();
				expect(stale).toStrictEqual({ ...pending(fixture, "stale-branch"), error: stale.error });
				expect(stale.error).toBeInstanceOf(PiRegistryAttemptError);
				expect(fixture.errors).toStrictEqual([]);
			}, true);
		},
	);

	it("records a fresh fork operation without acknowledging or rerouting its inherited foreign-session reference", async () => {
		await withRegistry(async (fixture) => {
			const accepted = requireValue(fixture.record().observation);
			await fixture.runtime.fork(accepted.entryId, { position: "at" });
			const active = fixture.active();
			const sessionId = active.ctx.sessionManager.getSessionId();
			const freshBinding = decodeBindingSnapshot({
				...fixture.result.successorBinding,
				id: "binding_22222222-2222-4222-8222-222222222222",
				generation: "generation_33333333-3333-4333-8333-333333333333",
				feedback: { kind: "pi", sessionId, bindingId: "binding_22222222-2222-4222-8222-222222222222" },
			});
			const origin = {
				...fixture.origin,
				sessionId,
				anchorEntryId: accepted.entryId,
				bindingId: freshBinding.id,
				bindingGeneration: freshBinding.generation,
			};
			const result = {
				version: fixture.result.version,
				successorBinding: decodeBindingSnapshot({
					...freshBinding,
					generation: "generation_44444444-4444-4444-8444-444444444444",
				}),
			};
			const key = { ...fixture.key, sessionId, operationId: newOperationId() };
			const recordId = publicationRecordId(key);
			const authorityChecks: string[] = [];
			const append = new PiPublicationRegistryAppend(
				active.pi,
				active.ctx,
				active.lifetime.signal,
				(source, expected, branch) => {
					authorityChecks.push(branch.sessionId);
					return isDeepStrictEqual(
						{
							source,
							expected,
							sessionId: branch.sessionId,
							hasAnchor: branch.entries.some((entry) => entry.id === origin.anchorEntryId),
						},
						{ source: origin, expected: result, sessionId, hasAnchor: true },
					);
				},
			);
			expect({
				inherited: active.ctx.sessionManager.getEntry(accepted.entryId)?.type,
				sameSession: sessionId === fixture.key.sessionId,
				oldAttempt: append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result),
			}).toStrictEqual({
				inherited: "custom",
				sameSession: false,
				oldAttempt: pending(fixture, "stale-branch"),
			});
			const parentId = active.ctx.sessionManager.getLeafId();
			const outcome = append.record(key, origin, recordId, result);
			const entry = requireValue(active.ctx.sessionManager.getBranch().at(-1));
			expect({ outcome, authorityChecks, entry }).toStrictEqual({
				outcome: {
					registry: { status: "recorded", recordId, persistence: "session-managed" },
					observation: { sessionId, entryId: entry.id, parentId },
				},
				authorityChecks: [sessionId],
				entry: {
					type: "custom",
					customType: PUBLICATION_REFERENCE_TYPE,
					data: { schemaVersion: 1, kind: "publish", operation: key, recordId },
					id: entry.id,
					parentId,
					timestamp: entry.timestamp,
				},
			});
			expect({
				inherited: active.ctx.sessionManager.getEntry(accepted.entryId),
				oldFeedback: fixture.result.successorBinding.feedback,
			}).toStrictEqual({
				inherited: {
					type: "custom",
					customType: PUBLICATION_REFERENCE_TYPE,
					data: reference(fixture),
					id: accepted.entryId,
					parentId: accepted.parentId,
					timestamp: active.ctx.sessionManager.getEntry(accepted.entryId)?.timestamp,
				},
				oldFeedback: { kind: "pi", sessionId: fixture.key.sessionId, bindingId: fixture.origin.bindingId },
			});
		});
	});

	it("retains a typed authority exception without appending a reference", async () => {
		await withRegistry((fixture) => {
			const cause = new Error("Current authority unavailable");
			const append = new PiPublicationRegistryAppend(
				fixture.original.pi,
				fixture.original.ctx,
				fixture.original.lifetime.signal,
				() => {
					throw cause;
				},
			);
			const entries = fixture.manager.getEntries();
			expect({
				outcome: append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result),
				entries: fixture.manager.getEntries(),
			}).toStrictEqual({
				outcome: { ...pending(fixture, "stale-branch"), error: new PiRegistryAttemptError("validate", cause) },
				entries,
			});
		});
	});

	it.each(thrownFailures)(
		"fails closed with typed diagnostics when authority throws $kind",
		async ({ createFailure, message, direct, nested }) => {
			await withRegistry((fixture) => {
				const failure = createFailure();
				const append = new PiPublicationRegistryAppend(
					fixture.original.pi,
					fixture.original.ctx,
					fixture.original.lifetime.signal,
					() => {
						throw failure;
					},
				);
				const entries = fixture.manager.getEntries();
				const outcome = append.record(fixture.key, fixture.origin, fixture.recordId, fixture.result);
				const diagnostic = requireValue(outcome.error);
				expect({
					registry: outcome.registry,
					observation: outcome.observation,
					error: {
						name: diagnostic.name,
						stage: diagnostic.stage,
						message: diagnostic.cause.message,
						direct: diagnostic.cause === failure,
						nested: diagnostic.cause.cause === failure,
					},
					entries: fixture.manager.getEntries(),
				}).toStrictEqual({
					...pending(fixture, "stale-branch"),
					observation: undefined,
					error: { name: "PiRegistryAttemptError", stage: "validate", message, direct, nested },
					entries,
				});
				expect(diagnostic).toBeInstanceOf(PiRegistryAttemptError);
			});
		},
	);

	it.each(invalidReferences)("does not accept %s references", async (_name, invalid) => {
		await withRegistry((fixture) => {
			fixture.manager.appendCustomEntry(PUBLICATION_REFERENCE_TYPE, invalid(fixture));
			const before = fixture.manager.getEntries();
			const outcome = fixture.record();
			expect(outcome).toStrictEqual({ ...pending(fixture, "stale-branch"), error: outcome.error });
			expect(outcome.error).toBeInstanceOf(PiRegistryAttemptError);
			expect(outcome.error?.cause).toBeInstanceOf(Error);
			expect(fixture.manager.getEntries()).toStrictEqual(before);
		});
	});

	it("checks the logical record ID before calling Pi", async () => {
		await withRegistry((fixture) => {
			expect(() => fixture.append.record(fixture.key, fixture.origin, "unrelated", fixture.result)).toThrow(
				InputValidationError,
			);
		});
	});
});
