import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { decodePublicationRecord, ownDraftPublication, ownPublication } from "../../src/domain/publication.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { Publications } from "../../src/storage/publications.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { publicationInput, PublicationProtocol } from "./publication-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

async function nativeDrainEvidence(
	root: StoreRoot,
	mode: string,
	detached: boolean,
	sourceKind: "files" | "draft" = "files",
): Promise<{ readonly actual: unknown; readonly expected: unknown }> {
	const files = publicationInput();
	const protocol = new PublicationProtocol();
	const draft =
		sourceKind === "draft"
			? await root.run((scope) =>
					new Drafts(root).create(
						{
							owner: {
								artefactId: protocol.binding.artefactId,
								bindingId: protocol.binding.id,
								generation: protocol.binding.generation,
								sessionId: "session",
								workspaceId: "workspace",
							},
							format: "html",
						},
						scope,
					),
				)
			: undefined;
	if (draft) {
		protocol.binding = { ...protocol.binding, draft };
		await writeFile(join(draft.directory, draft.entryFile), "Original draft");
	}
	const input = draft
		? { ...files, request: { ...files.request, source: { kind: "draft" as const, draftId: draft.id } } }
		: files;
	const target = root.artefactPaths(protocol.binding.artefactId).lock;
	const childFailure = new Error("Native child failed after the publication callback settled");
	const independent = new Error("Unrelated parent or sibling failure");
	const precommit = new Error("Manifest was not renamed");
	const notification = new Error("Post-commit eligibility notification failed");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	const events: string[] = [];
	const acquired: string[] = [];
	const closed: string[] = [];
	let armed = false;
	let attempted = false;
	let committed = false;
	let injected = false;
	let leasePath: string | undefined = undefined;
	const locks: KernelLockProvider = {
		probe: (path) => root.locks.probe(path),
		acquire: async (path, options) => {
			const observed = armed;
			const lock = await root.locks.acquire(path, options);
			if (observed) {
				acquired.push(path);
			}
			return {
				...lock,
				run: (use, signal) =>
					lock.run(async (scope) => {
						const [outcome] = await Promise.allSettled([Promise.try(() => use(scope))]);
						if (armed && path === target && attempted && !injected) {
							injected = true;
							void scope.track(async () => {
								events.push("child-entered");
								entered.resolve();
								await release.promise;
								events.push("child-drained");
								throw childFailure;
							});
							events.push("callback-settled");
						}
						if (outcome.status === "rejected") {
							throw outcome.reason;
						}
						return outcome.value;
					}, signal),
				close: async () => {
					await lock.close();
					if (observed) {
						closed.push(path);
					}
					if (path === leasePath) {
						events.push("lease-closed");
					}
				},
			};
		},
	};
	const admitted = await StoreRoot.open(root.path, { locks });
	leasePath = join(admitted.paths.leases, `runtime-${admitted.leaseId}.lock`);
	const publisher = new Publications(
		admitted,
		{
			eligible: (candidate) => protocol.eligible(candidate),
			validate: (origin) => {
				if (committed && mode.startsWith("notification")) {
					throw notification;
				}
				return protocol.validate(origin);
			},
			consume: (origin, result) => {
				protocol.consume(origin, result);
			},
		},
		{
			rename: (source, destination) => {
				attempted = true;
				if (mode === "precommit") {
					throw precommit;
				}
				nodeAtomicMetadataIo.rename(source, destination);
				committed = true;
				events.push("manifest-renamed");
				if (mode === "notification-after-reported-rename") {
					throw new Error("Successful rename reported failure");
				}
			},
		},
	);
	const replay: { pending?: Promise<CommittedPublication>; closedAtReceipt?: readonly string[] } = {};
	const drained = admitted.run<CommittedPublication | void>((scope) => {
		armed = true;
		const pending = draft ? publisher.publishDraft(input, scope) : publisher.publish(input, scope);
		replay.pending = Promise.try(async () => {
			const result = await pending;
			events.push("receipt");
			replay.closedAtReceipt = [...closed].toSorted();
			return result;
		});
		void Promise.allSettled([replay.pending]);
		if (mode === "sibling") {
			void scope.track(() => Promise.reject(independent));
		}
		if (mode === "parent") {
			return Promise.try(async () => {
				await replay.pending;
				throw independent;
			});
		}
		return detached ? Promise.resolve() : replay.pending;
	}, abort.signal);
	const observed = Promise.allSettled([drained]);
	try {
		await entered.promise;
		if (mode === "cancelled") {
			abort.abort();
		}
		const closing = admitted.close();
		const before = await probeRuntimeLease(admitted.paths.leases, admitted.leaseId);
		release.resolve();
		const [outcome] = await observed;
		if (!replay.pending) {
			throw new Error("Expected actual publication admission");
		}
		const [publication] = await Promise.allSettled([replay.pending]);
		await closing;
		const owned = draft
			? ownDraftPublication(input, root.identity.storageId, root.modelLimits)
			: ownPublication(input, root.identity.storageId, root.modelLimits);
		const raw: unknown = JSON.parse(await readFile(root.operationPaths(owned.operation).record, "utf8"));
		const record = decodePublicationRecord(raw, owned.operation, root.modelLimits);
		const failure: unknown = publication.status === "rejected" ? publication.reason : undefined;
		const members: readonly unknown[] = failure instanceof AggregateError ? failure.errors : [];
		const primary: unknown = members[0];
		const successful = mode !== "precommit";
		const unrelated = mode === "parent" || mode === "sibling";
		const atomicError: unknown = expect.any(AtomicFileError);
		return {
			actual: {
				before,
				after: await probeRuntimeLease(admitted.paths.leases, admitted.leaseId),
				publication: successful ? publication : publication.status,
				drained: successful && !unrelated ? outcome : outcome.status,
				independentRetained: outcome.status === "rejected" && outcome.reason === independent,
				precommitPrimary: primary instanceof AtomicFileError && primary.cause === precommit,
				precommitMembers: successful ? [] : members,
				callbackBeforeDrain: events.indexOf("callback-settled") < events.indexOf("child-drained"),
				closedAtReceipt: successful ? replay.closedAtReceipt : closed.toSorted(),
				receiptAfterDrain: successful && events.indexOf("receipt") > events.indexOf("child-drained"),
				leaseAfterReceipt: successful && events.indexOf("lease-closed") > events.indexOf("receipt"),
			},
			expected: {
				before: "held",
				after: "free",
				publication: successful ? { status: "fulfilled", value: record.result } : "rejected",
				drained:
					successful && !unrelated ? { status: "fulfilled", value: detached ? undefined : record.result } : "rejected",
				independentRetained: unrelated,
				precommitPrimary: !successful,
				precommitMembers: successful ? [] : [atomicError, childFailure],
				callbackBeforeDrain: true,
				closedAtReceipt: acquired.toSorted(),
				receiptAfterDrain: successful,
				leaseAfterReceipt: successful,
			},
		};
	} finally {
		release.resolve();
		await Promise.allSettled([drained]);
		await admitted.close();
	}
}

describe("publication post-drain terminal recovery", () => {
	it.each([
		{ mode: "committed", detached: false },
		{ mode: "committed", detached: true },
		{ mode: "cancelled", detached: false },
		{ mode: "cancelled", detached: true },
		{ mode: "notification-after-returned-rename", detached: false },
		{ mode: "notification-after-returned-rename", detached: true },
		{ mode: "notification-after-reported-rename", detached: false },
		{ mode: "notification-after-reported-rename", detached: true },
		{ mode: "precommit", detached: false },
		{ mode: "precommit", detached: true },
		{ mode: "parent", detached: false },
		{ mode: "sibling", detached: false },
		{ mode: "sibling", detached: true },
	])("drains native $mode work before terminal settlement (detached: $detached)", async ({ mode, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await nativeDrainEvidence(root, mode, detached);
			expect(actual).toStrictEqual(expected);
		});
	});

	it.each([
		{ mode: "committed", detached: false },
		{ mode: "committed", detached: true },
		{ mode: "cancelled", detached: false },
		{ mode: "cancelled", detached: true },
		{ mode: "notification-after-returned-rename", detached: false },
		{ mode: "notification-after-returned-rename", detached: true },
		{ mode: "notification-after-reported-rename", detached: false },
		{ mode: "notification-after-reported-rename", detached: true },
		{ mode: "precommit", detached: false },
		{ mode: "precommit", detached: true },
		{ mode: "parent", detached: false },
		{ mode: "sibling", detached: false },
		{ mode: "sibling", detached: true },
	])("drains native draft $mode work before settlement (detached: $detached)", async ({ mode, detached }) => {
		await withReferenceStore(async (root) => {
			const { actual, expected } = await nativeDrainEvidence(root, mode, detached, "draft");
			expect(actual).toStrictEqual(expected);
		});
	});
});
