import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { CopyAttachmentConflictError, decodeCopyAttachmentRecord } from "../../src/domain/copy-attachment.ts";
import {
	decodeReferenceAttachmentRecord,
	ReferenceAttachmentConflictError,
} from "../../src/domain/reference-attachment.ts";
import { BINDING_MUTATION_REFERENCE_TYPE } from "../../src/pi/binding-mutation-registry.ts";
import { AuthoringAdmissionError } from "../../src/service/authoring-service.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { blockedDraftClose } from "../storage/binding-create-fixtures.ts";
import { attachmentSource } from "../storage/reference-attachment-fixtures.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type RefreshFailure =
	| "ordinary-close"
	| "poisoned-close"
	| "revoked-projection"
	| "admission-projection"
	| "spoofed-admission"
	| "cancel"
	| "navigation"
	| "lifetime";
const fixtures: Awaited<ReturnType<typeof authoringRuntimeFixture>>[] = [];
const releases: (() => void)[] = [];

function barrier() {
	const release = Promise.withResolvers<void>();
	releases.push(() => {
		release.resolve();
	});
	return release;
}

function retainsRefreshFailure(
	kind: RefreshFailure,
	actual: unknown,
	deferred: unknown,
	original: unknown,
	cause: Readonly<Error>,
): boolean {
	if (kind === "admission-projection" || kind === "navigation") {
		return actual === deferred;
	}
	if (kind === "cancel" || kind === "lifetime") {
		return actual === original;
	}
	if (kind === "revoked-projection" || kind === "spoofed-admission") {
		return Error.isError(actual) && actual.cause === original;
	}
	return actual === original && Error.isError(actual) && actual.cause === cause;
}

async function seedSource(root: StoreRoot) {
	try {
		return await attachmentSource(root);
	} finally {
		await root.close();
	}
}

async function failedRefresh(kind: RefreshFailure, mode: "reference" | "copy") {
	const cause = new Error("Reference refresh descriptor cause");
	const nativeFailure = new Error("Reference refresh descriptor close failed", { cause });
	if (kind === "poisoned-close") {
		Object.setPrototypeOf(
			nativeFailure,
			new Proxy(
				{},
				{
					getPrototypeOf: () => {
						throw new Error("External prototype cannot be inspected");
					},
				},
			),
		);
	}
	const revoked = Proxy.revocable({}, {});
	revoked.revoke();
	const spoofed: unknown = Object.create(AuthoringAdmissionError.prototype);
	const failures: Partial<Record<RefreshFailure, unknown>> = {
		"revoked-projection": revoked.proxy,
		"admission-projection": new AuthoringAdmissionError("stale_runtime"),
		"spoofed-admission": spoofed,
	};
	const failure: unknown = failures[kind] ?? nativeFailure;
	const reading = kind === "ordinary-close" || kind === "poisoned-close";
	const materialising = Promise.withResolvers<void>();
	const releaseMaterial = barrier();
	const refreshing = Promise.withResolvers<void>();
	const releaseProjection = barrier();
	const childEntered = Promise.withResolvers<void>();
	const releaseChild = barrier();
	const events: string[] = [];
	const native = new KernelLocks();
	let armed = false;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			const failing = armed && path.endsWith("/operations.lock");
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (failing) {
							void scope.track(async () => {
								events.push("refresh-child-entered");
								childEntered.resolve();
								await releaseChild.promise;
								events.push("refresh-child-drained");
							});
						}
						return result;
					}, signal),
				close: async () => {
					await lock.close();
					if (failing) {
						events.push("refresh-namespace-closed");
						throw failure;
					}
				},
			};
		},
	};
	const blocked = blockedDraftClose(() => {
		materialising.resolve();
	}, releaseMaterial.promise);
	const unblocked = blockedDraftClose(() => {}, Promise.resolve());
	let blockDraft = true;
	const host = await authoringRuntimeFixture({
		store: { locks },
		create: {
			drafts: {
				destinationIo: {
					createDirectory: blocked.createDirectory,
					openExclusive: (path) => {
						const selected = blockDraft;
						blockDraft = false;
						return (selected ? blocked : unblocked).openExclusive(path);
					},
				},
			},
		},
	});
	fixtures.push(host);
	const root = host.roots.at(-1);
	assert.ok(root);
	const seed = await StoreRoot.open(root.path);
	const source = await seedSource(seed);
	const request = { mode, ref: source.first.version.ref, feedback: "consumer" };
	const manager = host.runtime.session.sessionManager;
	manager.appendCustomEntry("Reference refresh anchor", {});
	const client = host.active().connect("companion");
	const operationId = newOperationId();
	const operation = {
		storageId: root.identity.storageId,
		sessionId: manager.getSessionId(),
		consumerId: "companion",
		operationId,
	};
	const abort = new AbortController();
	const cancellation = new Error("Cancelled during canonical reference refresh");
	const attaching = Promise.allSettled([client.attach(request, { operationId, signal: abort.signal })]);
	await materialising.promise;
	const raw: unknown = JSON.parse(await readFile(root.operationPaths(operation).record, "utf8"));
	const decode = mode === "copy" ? decodeCopyAttachmentRecord : decodeReferenceAttachmentRecord;
	const reserved = decode(raw, operation);
	await client.create(
		{ format: "html", title: "Independent", description: "Compatible", feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const references = () =>
		manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === BINDING_MUTATION_REFERENCE_TYPE);
	const recorded = references();
	const deferral: { failure?: unknown } = {};
	const namespace = mode === "copy" ? host.copyNamespace() : host.referenceNamespace();
	const realWrite = namespace.write.bind(namespace);
	const write = vi.spyOn(namespace, "write");
	write.mockImplementationOnce(async (...args) => {
		write.mockRestore();
		try {
			await realWrite(...args);
		} catch (error) {
			deferral.failure = error;
			throw error;
		}
	});
	const projector = host.projector();
	const realProject = projector.project.bind(projector);
	const project = vi.spyOn(projector, "project");
	project.mockImplementationOnce(async (branch, scope) => {
		project.mockRestore();
		refreshing.resolve();
		await releaseProjection.promise;
		if (reading) {
			armed = true;
			return realProject(branch, scope);
		}
		if (kind === "cancel" || kind === "navigation" || kind === "lifetime") {
			return realProject(branch, scope);
		}
		throw failure;
	});
	const fences = async () => ({
		operation: await native.probe(root.operationPaths(operation).lock),
		draft: await native.probe(join(root.paths.locks, `draft-${reserved.result.binding.draft.id}.lock`)),
		binding: await native.probe(join(root.paths.locks, `binding-${reserved.result.binding.id}.lock`)),
		namespace: await native.probe(join(root.paths.locks, "operations.lock")),
		lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
	});
	releaseMaterial.resolve();
	await refreshing.promise;
	const before = await fences();
	let closing = Promise.resolve();
	if (kind === "cancel") {
		abort.abort(cancellation);
	}
	if (kind === "navigation") {
		manager.resetLeaf();
	}
	if (kind === "lifetime") {
		closing = host.runtime.dispose();
	}
	const afterNavigation = kind === "navigation" ? await fences() : undefined;
	releaseProjection.resolve();
	if (reading) {
		await childEntered.promise;
	}
	if (kind === "lifetime") {
		await closing;
	}
	const during = afterNavigation ?? (await fences());
	releaseChild.resolve();
	const [outcome] = await attaching;
	assert.ok(outcome?.status === "rejected");
	const actualFailure: unknown = outcome.reason;
	let primary: unknown = failure;
	if (kind === "cancel") {
		primary = cancellation;
	}
	if (kind === "lifetime") {
		primary = client.signal.reason;
	}
	const identityPreserved = retainsRefreshFailure(kind, actualFailure, deferral.failure, primary, cause);
	const finalRaw: unknown = JSON.parse(await readFile(root.operationPaths(operation).record, "utf8"));
	const final = decode(finalRaw, operation);
	await closing;
	await host.runtime.dispose();
	return {
		actual: {
			before,
			during,
			status: outcome.status,
			identityPreserved,
			deferred:
				deferral.failure instanceof AtomicFileError &&
				deferral.failure.cause instanceof
					(mode === "copy" ? CopyAttachmentConflictError : ReferenceAttachmentConflictError) &&
				deferral.failure.cause.kind === "origin",
			final,
			references: references(),
			events,
			after: await fences(),
			errors: host.errors,
			diagnostics: host.diagnostics,
		},
		expected: {
			before: { operation: "free", draft: "free", binding: "free", namespace: "free", lease: "held" },
			during: {
				operation: "free",
				draft: "free",
				binding: "free",
				namespace: reading ? "held" : "free",
				lease: kind === "lifetime" ? "free" : "held",
			},
			status: "rejected",
			identityPreserved: true,
			deferred: true,
			final: reserved,
			references: kind === "navigation" ? [] : recorded,
			events: reading ? ["refresh-child-entered", "refresh-child-drained", "refresh-namespace-closed"] : [],
			after: { operation: "free", draft: "free", binding: "free", namespace: "free", lease: "free" },
			errors: [],
			diagnostics: [],
		},
	};
}

describe.each(["reference", "copy"] as const)("live %s deferred refresh failures", (mode) => {
	afterEach(async () => {
		for (const release of releases.splice(0)) {
			release();
		}
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it.each<RefreshFailure>([
		"ordinary-close",
		"poisoned-close",
		"revoked-projection",
		"admission-projection",
		"spoofed-admission",
		"cancel",
		"navigation",
		"lifetime",
	])("preserves original reference refresh failure and authority: %s", async (kind) => {
		vi.useFakeTimers();
		const { actual, expected } = await failedRefresh(kind, mode);
		expect(actual).toStrictEqual(expected);
	});
});
