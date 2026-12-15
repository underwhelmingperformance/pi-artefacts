import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, DraftSnapshot, OperationId, OperationOrigin } from "../../src/api/types.ts";
import { BindingCheckoutConflictError } from "../../src/domain/binding-checkout.ts";
import type { CommittedCheckout } from "../../src/domain/binding-checkout.ts";
import { decodePublicationRecord, PublicationConflictError } from "../../src/domain/publication.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { operationKeyDigest } from "../../src/domain/storage-model.ts";
import type { OperationKey } from "../../src/domain/storage-model.ts";
import { BindingCheckouts } from "../../src/storage/binding-checkouts.ts";
import type { BindingCheckoutGate } from "../../src/storage/binding-checkouts.ts";
import { errorCause } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { PublicationGate } from "../../src/storage/publications.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { checkoutInput, checkoutSource, observeCheckouts } from "./binding-checkout-fixtures.ts";
import { CatalogueReceipt } from "./catalogue-receipt-fixture.ts";
import { observePublications } from "./publication-evidence.ts";
import { publicationInput } from "./publication-fixtures.ts";
import { attachmentInput, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

type MutationKind = "checkout" | "publish";
type Notification = "noop" | "throw";

class StationaryProtocol implements BindingCheckoutGate, PublicationGate {
	readonly binding: BindingSnapshot;
	readonly origin: OperationOrigin;
	readonly notification: Notification;
	readonly inactiveOperations = new Set<string>();

	constructor(binding: BindingSnapshot, origin: OperationOrigin, notification: Notification) {
		this.binding = structuredClone(binding);
		this.origin = structuredClone(origin);
		this.notification = notification;
	}

	validate(origin: OperationOrigin): BindingSnapshot | undefined {
		return origin.sessionId === this.origin.sessionId &&
			origin.consumerId === this.origin.consumerId &&
			origin.anchorEntryId === this.origin.anchorEntryId &&
			origin.bindingId === this.binding.id &&
			origin.bindingGeneration === this.binding.generation
			? structuredClone(this.binding)
			: undefined;
	}

	eligible(candidate: { readonly operation: OperationKey; readonly origin: OperationOrigin }): boolean {
		return (
			candidate.origin.sessionId === this.origin.sessionId &&
			candidate.origin.anchorEntryId === this.origin.anchorEntryId &&
			!this.inactiveOperations.has(operationKeyDigest(candidate.operation))
		);
	}

	consume(): void {
		if (this.notification === "throw") {
			throw new Error("Controlled notification failure");
		}
	}
}

interface AttemptInput {
	readonly kind: MutationKind;
	readonly consumerId: string;
	readonly operationId?: OperationId;
	readonly head: number;
	readonly notification: Notification;
	readonly source?: "files" | "draft";
	readonly appData?: boolean;
}

function mutationAttempt(
	root: StoreRoot,
	source: Readonly<{
		binding: BindingSnapshot & { readonly draft: DraftSnapshot };
		input: ReturnType<typeof checkoutInput>;
	}>,
	request: AttemptInput,
) {
	const origin = { ...source.input.origin, consumerId: request.consumerId };
	const gate = new StationaryProtocol(source.binding, origin, request.notification);
	const operationId = request.operationId ?? newOperationId();
	const operation: OperationKey = {
		storageId: root.identity.storageId,
		sessionId: origin.sessionId,
		consumerId: origin.consumerId,
		operationId,
	};
	const run = (): Promise<CommittedCheckout | CommittedPublication> => {
		if (request.kind === "checkout") {
			return root.run(async (scope) => {
				const record = await new BindingCheckouts(root, gate).checkout({ ...source.input, operationId, origin }, scope);
				return record.result;
			});
		}
		const { initialArtefact: _initialArtefact, ...input } = publicationInput();
		const publication = {
			...input,
			operationId,
			origin,
			request: {
				...input.request,
				bindingId: source.binding.id,
				expectedBindingGeneration: source.binding.generation,
				base_version: request.head,
				title: "Published title",
				...(request.appData === undefined ? {} : { appData: request.appData }),
			},
		};
		const publisher = new Publications(root, gate);
		if (request.source === "draft") {
			const { draft } = source.binding;
			return root.run((scope) =>
				publisher.publishDraft(
					{
						...publication,
						request: { ...publication.request, source: { kind: "draft", draftId: draft.id } },
					},
					scope,
				),
			);
		}
		return root.run((scope) => publisher.publish(publication, scope));
	};
	return { gate, operation, kind: request.kind, run };
}

async function storedAttempt(
	root: StoreRoot,
	attempt: Readonly<Pick<ReturnType<typeof mutationAttempt>, "operation" | "kind">>,
) {
	const record = await root.run((scope) => root.publications(scope).read(attempt.operation));
	if (!record || record.kind !== attempt.kind) {
		throw new Error("Missing predecessor receipt");
	}
	return record;
}

const orders = [
	{ firstKind: "checkout", secondKind: "checkout", advance: 0, conflict: new BindingCheckoutConflictError("binding") },
	{ firstKind: "checkout", secondKind: "publish", advance: 0, conflict: new PublicationConflictError("generation") },
	{ firstKind: "publish", secondKind: "checkout", advance: 1, conflict: new BindingCheckoutConflictError("binding") },
	{ firstKind: "publish", secondKind: "publish", advance: 1, conflict: new PublicationConflictError("generation") },
] as const;

function beforeCommit(root: StoreRoot, kind: MutationKind, run: () => void | Promise<void>) {
	if (kind === "publish") {
		observePublications(root, { beforeCommit: run });
		return;
	}
	observeCheckouts(root, { beforeCommit: run });
}

function namespaceAttempts(
	root: StoreRoot,
	active: Readonly<{ value: boolean }>,
	notify: () => void,
): KernelLockProvider {
	return {
		probe: (path) => root.locks.probe(path),
		acquire: (path, options) => {
			if (active.value && path === join(root.paths.locks, "operations.lock")) {
				notify();
			}
			return root.locks.acquire(path, options);
		},
	};
}

async function nativeCompetition(
	root: StoreRoot,
	order: Readonly<Pick<(typeof orders)[number], "firstKind" | "secondKind" | "advance">>,
) {
	const source = await checkoutSource(root);
	const staged = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const attempted = Promise.withResolvers<void>();
	const active = { value: false };
	const secondRoot = await StoreRoot.open(root.path, { locks: namespaceAttempts(root, active, attempted.resolve) });
	const head = source.second.version.ref.version;
	const first = mutationAttempt(root, source, {
		kind: order.firstKind,
		consumerId: "first",
		head,
		notification: "noop",
	});
	beforeCommit(root, order.firstKind, () => {
		staged.resolve();
		return release.promise;
	});
	const pending = first.run();
	const settlements: Promise<unknown>[] = [Promise.allSettled([pending])];
	try {
		await Promise.race([staged.promise, pending]);
		active.value = true;
		const second = mutationAttempt(secondRoot, source, {
			kind: order.secondKind,
			consumerId: "second",
			head: head + order.advance,
			notification: "noop",
		});
		const observed = Promise.allSettled([second.run()]);
		settlements.push(observed);
		await Promise.race([
			attempted.promise,
			observed.then(() => {
				throw new Error("Expected a competing namespace attempt");
			}),
		]);
		release.resolve();
		const committed = await pending;
		return { actual: { observed: await observed, replay: await first.run() }, committed };
	} finally {
		release.resolve();
		await Promise.allSettled(settlements);
		await secondRoot.close();
	}
}

async function activatedAtCommit(root: StoreRoot, kind: MutationKind) {
	const source = await checkoutSource(root);
	const head = source.second.version.ref.version;
	const first = mutationAttempt(root, source, { kind: "checkout", consumerId: "first", head, notification: "noop" });
	const committed = await first.run();
	const staged = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const second = mutationAttempt(root, source, {
		kind,
		consumerId: "second",
		head,
		notification: "noop",
	});
	beforeCommit(root, kind, () => {
		staged.resolve();
		return release.promise;
	});
	second.gate.inactiveOperations.add(operationKeyDigest(first.operation));
	const pending = second.run();
	const observed = Promise.allSettled([pending]);
	try {
		await Promise.race([staged.promise, pending]);
		second.gate.inactiveOperations.clear();
		release.resolve();
		return { actual: { observed: await observed, replay: await first.run() }, committed };
	} finally {
		release.resolve();
		await observed;
	}
}

type ExclusionControl = "inactive" | "unrelated" | "reservation" | "generation";

async function allowedSuccessor(
	root: StoreRoot,
	order: Readonly<Pick<(typeof orders)[number], "firstKind" | "secondKind" | "advance">>,
	control: ExclusionControl,
) {
	const source = await checkoutSource(root);
	const head = source.second.version.ref.version;
	const request: AttemptInput = { kind: order.firstKind, consumerId: "first", head, notification: "noop" };
	const first = mutationAttempt(root, source, request);
	const stopped = new Error("Controlled precommit failure");
	if (control === "reservation") {
		beforeCommit(root, order.firstKind, () => {
			throw stopped;
		});
	}
	const outcome = await Promise.allSettled([first.run()]);
	const original = await storedAttempt(root, first);
	const expectedOutcome =
		control === "reservation"
			? [{ status: "rejected", reason: stopped }]
			: [{ status: "fulfilled", value: original.result }];
	let successorSource: Parameters<typeof mutationAttempt>[1] = source;
	if (control === "generation") {
		const binding = "binding" in original.result ? original.result.binding : original.result.successorBinding;
		if (!binding.draft) {
			throw new Error("Expected the committed successor draft");
		}
		successorSource = {
			binding: { ...binding, draft: binding.draft },
			input: checkoutInput(binding, source.first.version.ref),
		};
	}
	if (control === "unrelated") {
		const attached = await root.run((scope) =>
			new ReferenceAttachments(root, new AttachmentProtocol()).attach(
				attachmentInput(source.second.version.ref),
				scope,
			),
		);
		successorSource = {
			...source,
			binding: attached.binding,
			input: checkoutInput(attached.binding, source.first.version.ref),
		};
	}
	const secondRoot = await StoreRoot.open(root.path);
	try {
		const second = mutationAttempt(secondRoot, successorSource, {
			kind: order.secondKind,
			consumerId: "second",
			head: head + (control === "reservation" ? 0 : order.advance),
			notification: "noop",
		});
		if (control === "inactive") {
			second.gate.inactiveOperations.add(operationKeyDigest(first.operation));
		}
		const received = await second.run();
		const successor = await storedAttempt(secondRoot, second);
		return {
			actual: {
				outcome,
				original: await storedAttempt(root, first),
				received,
				originalEligible: second.gate.eligible({ operation: first.operation, origin: first.gate.origin }),
				bindingId: second.gate.binding.id,
				generationChanged: second.gate.binding.generation !== source.binding.generation,
			},
			expected: {
				outcome: expectedOutcome,
				original,
				received: successor.result,
				originalEligible: control !== "inactive",
				bindingId: control === "unrelated" ? successorSource.binding.id : source.binding.id,
				generationChanged: control === "generation" || control === "unrelated",
			},
		};
	} finally {
		await secondRoot.close();
	}
}

function predecessorConflict(
	error: unknown,
	kind: MutationKind,
): error is BindingCheckoutConflictError | PublicationConflictError {
	return kind === "checkout"
		? error instanceof BindingCheckoutConflictError && error.kind === "binding"
		: error instanceof PublicationConflictError && error.kind === "generation";
}

function conflictCleanupLocks(root: StoreRoot, target: string, kind: MutationKind, secondary: Readonly<Error>) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const observed: { primary?: Error; closed: boolean } = { closed: false };
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const lock = await root.locks.acquire(path, options);
			if (path !== target) {
				return lock;
			}
			let conflicted = false;
			return {
				run: (use, signal) =>
					lock.run(async (scope) => {
						try {
							return await use(scope);
						} catch (error) {
							if (predecessorConflict(error, kind)) {
								observed.primary = error;
								conflicted = true;
								void scope.track(async () => {
									entered.resolve();
									await release.promise;
								});
							}
							throw error;
						}
					}, signal),
				close: async () => {
					await lock.close();
					if (conflicted) {
						observed.closed = true;
						throw errorCause(secondary);
					}
				},
			};
		},
	};
	return { locks, observed, entered: entered.promise, release: release.resolve };
}

const successors = [
	{ kind: "checkout", conflict: new BindingCheckoutConflictError("binding") },
	{ kind: "publish", conflict: new PublicationConflictError("generation") },
] as const;

function differentRequestDigest(digest: string): string {
	return digest === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64);
}

async function conflictCleanup(root: StoreRoot, kind: MutationKind, cleanup: string) {
	const source = await checkoutSource(root);
	const head = source.second.version.ref.version;
	const first = mutationAttempt(root, source, { kind: "checkout", consumerId: "first", head, notification: "noop" });
	const committed = await first.run();
	const original = await storedAttempt(root, first);
	const secondary = new Error("Independent cleanup failure after native release");
	const operationId = newOperationId();
	const operation = {
		storageId: root.identity.storageId,
		sessionId: source.input.origin.sessionId,
		consumerId: "second",
		operationId,
	};
	const namespace = join(root.paths.locks, "operations.lock");
	const operationLock = root.operationPaths(operation).lock;
	const target = cleanup === "namespace" ? namespace : operationLock;
	const cleanupLocks = conflictCleanupLocks(root, target, kind, secondary);
	const admitted = await StoreRoot.open(root.path, { locks: cleanupLocks.locks });
	const second = mutationAttempt(admitted, source, {
		kind,
		consumerId: "second",
		head,
		notification: "noop",
		operationId,
	});
	const pending = second.run();
	const settled = Promise.allSettled([pending]);
	try {
		await Promise.race([cleanupLocks.entered, pending]);
		const paths = [namespace, operationLock];
		const draining = await Promise.all(paths.map((path) => root.locks.probe(path)));
		const { closed } = cleanupLocks.observed;
		cleanupLocks.release();
		const [outcome] = await settled;
		const { primary } = cleanupLocks.observed;
		if (!primary || outcome.status !== "rejected" || !(outcome.reason instanceof AggregateError)) {
			throw new Error("Expected the original predecessor conflict and close failure");
		}
		const errors: readonly unknown[] = outcome.reason.errors;
		expect(outcome.reason.cause).toBe(primary);
		expect(errors[0]).toBe(primary);
		expect(errors[1]).toBe(secondary);
		const loser = await storedAttempt(root, second);
		return {
			primary,
			actual: {
				closed,
				draining,
				errors,
				released: await Promise.all(paths.map((path) => root.locks.probe(path))),
				loser: loser.state,
				original: await storedAttempt(root, first),
				replay: await first.run(),
			},
			expected: {
				closed: false,
				draining: [cleanup === "namespace" ? "held" : "free", "held"],
				errors: [primary, secondary],
				released: ["free", "free"],
				loser: kind === "checkout" ? "reserved" : "capturing",
				original,
				replay: committed,
			},
		};
	} finally {
		cleanupLocks.release();
		await settled;
		await admitted.close();
	}
}

type PredecessorDamage = "checksum" | "digest" | "missing inventory" | "version title" | "appData";

function damagePredecessor(root: StoreRoot, operation: OperationKey, damage: PredecessorDamage) {
	const receipt = new CatalogueReceipt(root, operation);
	if (damage === "checksum") {
		receipt.damage();
		return;
	}
	const raw = decodePublicationRecord(receipt.read(), operation, root.modelLimits);
	if (damage === "digest") {
		receipt.replace({ ...raw, requestDigest: differentRequestDigest(raw.requestDigest) });
		return;
	}
	const change = {
		"missing inventory": { files: [] },
		"version title": { title: "Different title" },
		appData: { appData: true },
	}[damage];
	receipt.replace({ ...raw, result: { ...raw.result, version: { ...raw.result.version, ...change } } });
}

describe("committed predecessor checks", () => {
	it.each(
		successors.flatMap(
			({ kind }) =>
				[
					{ kind, source: "files", damage: "checksum" },
					{ kind, source: "files", damage: "digest" },
					{ kind, source: "files", damage: "version title" },
					{ kind, source: "files", damage: "appData" },
					{ kind, source: "draft", damage: "digest" },
					{ kind, source: "draft", damage: "missing inventory" },
				] as const,
		),
	)(
		"rejects a damaged $source predecessor ($damage) before $kind can ignore an inactive branch",
		async ({ kind, source: publicationSource, damage }) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const head = source.second.version.ref.version;
				const first = mutationAttempt(root, source, {
					kind: "publish",
					head,
					consumerId: "first",
					notification: "noop",
					source: publicationSource,
				});
				const committed = await first.run();
				const receipt = new CatalogueReceipt(root, first.operation);
				const original = receipt.read();
				const second = mutationAttempt(root, source, {
					kind,
					head: head + 1,
					consumerId: "second",
					notification: "noop",
				});
				second.gate.inactiveOperations.add(operationKeyDigest(first.operation));
				let damaged = "";
				beforeCommit(root, kind, () => {
					damagePredecessor(root, first.operation, damage);
					damaged = receipt.text();
				});
				await expect(second.run()).rejects.toBeInstanceOf(StorageRecordError);
				const loser = await storedAttempt(root, second);
				expect({ evidence: receipt.text(), state: loser.state }).toStrictEqual({
					evidence: damaged,
					state: { checkout: "reserved", publish: "capturing" }[kind],
				});
				receipt.replace(original);
				await expect(first.run()).resolves.toStrictEqual(committed);
			});
		},
	);
});

describe("omitted application data setting", () => {
	it.each(["files", "draft"] as const)(
		"rejects %s publication with mismatched predecessor evidence before reserving the operation",
		async (publicationSource) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const head = source.second.version.ref.version;
				const first = mutationAttempt(root, source, {
					kind: "publish",
					consumerId: "first",
					head,
					notification: "noop",
					appData: true,
				});
				await first.run();
				const original = await storedAttempt(root, first);
				const receipt = new CatalogueReceipt(root, first.operation);
				receipt.replace({ ...original, requestDigest: differentRequestDigest(original.requestDigest) });
				const damaged = receipt.text();
				const second = mutationAttempt(root, source, {
					kind: "publish",
					consumerId: "second",
					head: head + 1,
					notification: "noop",
					source: publicationSource,
				});
				await expect(second.run()).rejects.toBeInstanceOf(StorageRecordError);
				expect(receipt.text()).toBe(damaged);
				await expect(root.run((scope) => root.publications(scope).read(second.operation))).resolves.toBeUndefined();
			});
		},
	);
});

describe("predecessor conflict cleanup", () => {
	it.each(
		successors.flatMap(({ kind, conflict }) =>
			["namespace", "operation"].map((cleanup) => ({ kind, conflict, cleanup })),
		),
	)(
		"preserves the real $kind conflict with an independent $cleanup lock failure after draining",
		async ({ kind, conflict, cleanup }) => {
			await withReferenceStore(async (root) => {
				const { actual, expected, primary } = await conflictCleanup(root, kind, cleanup);
				expect(actual).toStrictEqual(expected);
				expect(primary).toStrictEqual(conflict);
			});
		},
	);
});

describe("canonical predecessor evidence", () => {
	it.each(
		successors.flatMap(
			({ kind, conflict }) =>
				[
					{ kind, conflict, source: "files" },
					{ kind, conflict, source: "draft" },
				] as const,
		),
	)(
		"excludes $kind after a lost $source publication acknowledgement",
		async ({ kind, conflict, source: publicationSource }) => {
			await withReferenceStore(async (root) => {
				const source = await checkoutSource(root);
				const head = source.second.version.ref.version;
				const first = mutationAttempt(root, source, {
					kind: "publish",
					consumerId: "first",
					head,
					notification: "noop",
					source: publicationSource,
				});
				const restore = observePublications(root, {
					afterCommit: () => {
						throw new Error("Commit acknowledgement lost");
					},
				});
				const committed = await first.run();
				restore();
				const original = await storedAttempt(root, first);
				const second = mutationAttempt(root, source, {
					kind,
					consumerId: "second",
					head: head + 1,
					notification: "noop",
				});
				expect({
					state: original.state,
					observed: await Promise.allSettled([second.run()]),
					replay: await first.run(),
				}).toStrictEqual({
					state: "committed",
					observed: [{ status: "rejected", reason: conflict }],
					replay: committed,
				});
			});
		},
	);

	it.each(successors)("rechecks branch eligibility for $kind after staging", async ({ kind, conflict }) => {
		await withReferenceStore(async (root) => {
			const { actual, committed } = await activatedAtCommit(root, kind);
			expect(actual).toStrictEqual({ observed: [{ status: "rejected", reason: conflict }], replay: committed });
		});
	});

	it.each(orders)("serialises $secondKind against the native $firstKind commit fence", async (order) => {
		await withReferenceStore(async (root) => {
			const { actual, committed } = await nativeCompetition(root, order);
			expect(actual).toStrictEqual({ observed: [{ status: "rejected", reason: order.conflict }], replay: committed });
		});
	});
});

describe.each(["inactive", "unrelated", "reservation", "generation"] as const)(
	"predecessor exclusion %s control",
	(control) => {
		it.each(orders)("allows $secondKind after $firstKind without a competing commit", async (order) => {
			await withReferenceStore(async (root) => {
				const { actual, expected } = await allowedSuccessor(root, order, control);
				expect(actual).toStrictEqual(expected);
			});
		});
	},
);

describe("identical operation IDs across consumers", () => {
	it.each(orders)(
		"excludes $secondKind after $firstKind with the same operation ID and a different consumer",
		async ({ firstKind, secondKind, advance, conflict }) => {
			await withReferenceStore(async (firstRoot) => {
				const source = await checkoutSource(firstRoot);
				const secondRoot = await StoreRoot.open(firstRoot.path);
				try {
					const head = source.second.version.ref.version;
					const operationId = newOperationId();
					const first = mutationAttempt(firstRoot, source, {
						kind: firstKind,
						consumerId: "first",
						operationId,
						head,
						notification: "noop",
					});
					const committed = await first.run();
					const second = mutationAttempt(secondRoot, source, {
						kind: secondKind,
						consumerId: "second",
						operationId,
						head: head + advance,
						notification: "noop",
					});
					expect({
						operationIds: [first.operation.operationId, second.operation.operationId],
						consumerIds: [first.operation.consumerId, second.operation.consumerId],
						result: await Promise.allSettled([second.run()]),
						predecessor: second.gate.validate(second.gate.origin),
						replay: await first.run(),
					}).toStrictEqual({
						operationIds: [operationId, operationId],
						consumerIds: ["first", "second"],
						result: [{ status: "rejected", reason: conflict }],
						predecessor: source.binding,
						replay: committed,
					});
				} finally {
					await secondRoot.close();
				}
			});
		},
	);
});

describe.each(["noop", "throw"] as const)("committed predecessors with %s notification", (notification) => {
	it.each(orders)(
		"excludes $secondKind after $firstKind from an independent consumer",
		async ({ firstKind, secondKind, advance, conflict }) => {
			await withReferenceStore(async (firstRoot) => {
				const source = await checkoutSource(firstRoot);
				const secondRoot = await StoreRoot.open(firstRoot.path);
				try {
					const head = source.second.version.ref.version;
					const first = mutationAttempt(firstRoot, source, {
						kind: firstKind,
						consumerId: "first",
						head,
						notification,
					});
					const committed = await first.run();
					const second = mutationAttempt(secondRoot, source, {
						kind: secondKind,
						consumerId: "second",
						head: head + advance,
						notification,
					});
					const observed = await Promise.allSettled([second.run()]);
					expect({
						result: observed,
						predecessor: second.gate.validate(second.gate.origin),
						replay: await first.run(),
					}).toStrictEqual({
						result: [{ status: "rejected", reason: conflict }],
						predecessor: source.binding,
						replay: committed,
					});
				} finally {
					await secondRoot.close();
				}
			});
		},
	);
});
