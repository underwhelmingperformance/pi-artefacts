import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { errorCause, LockCancelledError } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionAllocations } from "../../src/storage/version-allocations.ts";
import { VersionEnvelopes, versionPreparationInfo } from "../../src/storage/version-envelopes.ts";
import { allocation } from "../domain/storage-model-fixtures.ts";
import { closingHandle, envelopeIo, envelopeWriter } from "./version-envelope-fixtures.ts";

async function withStore(use: (root: StoreRoot) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-envelope-lifetime-"));
	const root = await StoreRoot.open(join(directory, "store"));
	try {
		await use(root);
	} finally {
		await root.close();
		await rm(directory, { recursive: true, force: true });
	}
}

async function captureIn(root: StoreRoot) {
	const key = {
		storageId: root.identity.storageId,
		sessionId: "session",
		consumerId: "consumer",
		operationId: newOperationId(),
	};
	const captures = new SealedCaptures(root);
	const capture = await root.run((scope) =>
		captures.create(key, [{ path: "index", content: { kind: "utf8", text: "original" } }], scope),
	);
	return { key, capture, captures };
}

function aggregateRejection(results: readonly Readonly<PromiseSettledResult<unknown>>[]): AggregateError {
	const [result] = results;
	if (result?.status !== "rejected") {
		throw new Error("Expected a rejected preparation");
	}
	const error: unknown = result.reason;
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected an aggregate preparation failure", { cause: error });
	}
	return error;
}

function firstName(names: readonly string[]): string {
	const [name] = names;
	if (name === undefined || name === "") {
		throw new Error("Expected a staging directory");
	}
	return name;
}

function gatedIo(name: string) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const handles: FileHandle[] = [];
	const io = envelopeIo(async (path, handle) => {
		handles.push(handle);
		if (basename(path) === name) {
			entered.resolve();
			await release.promise;
		}
	});
	return {
		io,
		entered: entered.promise,
		release: () => {
			release.resolve();
		},
		descriptors: () => handles.map((handle) => handle.fd),
	};
}

function cancellingIo(controller: Readonly<Pick<AbortController, "abort">>) {
	return envelopeIo((path, handle) => {
		if (basename(path) === "installed.json") {
			return Promise.resolve(
				closingHandle(handle, () => {
					controller.abort();
				}),
			);
		}
		return Promise.resolve();
	});
}

function failingRemoval(failure: Readonly<Error>) {
	const native = envelopeWriter();
	const state = { path: "" };
	return {
		arm: (path: string) => {
			state.path = path;
		},
		writer: {
			...native,
			removePreparation: (path: string) => {
				if (path === state.path) {
					state.path = "";
					return Promise.reject(failure);
				}
				return native.removePreparation(path);
			},
		},
	};
}

function failingCloseIo(primary: Readonly<Error>) {
	const handles: FileHandle[] = [];
	const io = envelopeIo((_path, handle) => {
		handles.push(handle);
		return Promise.resolve(
			closingHandle(handle, () => {
				throw errorCause(primary);
			}),
		);
	});
	return { io, descriptors: () => handles.map((handle) => handle.fd) };
}

describe("version envelope lifetime and failures", () => {
	it("drains detached preparation and closure before releasing the runtime lease", async () => {
		await withStore(async (root) => {
			const { capture } = await captureIn(root);
			const controlled = gatedIo("index");
			const envelopes = new VersionEnvelopes(root, undefined, { destination: controlled.io });
			const pending = root.run((scope) => {
				void envelopes.prepare(capture, scope);
				return Promise.resolve("early");
			});
			await controlled.entered;
			const closing = root.close();
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
			controlled.release();
			await expect(pending).resolves.toBe("early");
			await closing;
			await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
			expect(controlled.descriptors()).toStrictEqual([-1]);
		});
	});

	it("retains the artefact lock and lease through detached install writes and closes", async () => {
		await withStore(async (root) => {
			const { key, capture } = await captureIn(root);
			const controlled = gatedIo("intent.json");
			const envelopes = new VersionEnvelopes(root, undefined, { destination: controlled.io });
			const prepared = await root.run((scope) => envelopes.prepare(capture, scope));
			const pending = root.run((admission) =>
				new VersionAllocations(root).run(allocation.ref.artefactId, key, admission, (claim, _paths, scope) => {
					void envelopes.install(prepared, claim, scope);
					return Promise.resolve("early");
				}),
			);
			await controlled.entered;
			const closing = root.close();
			const { lock } = root.artefactPaths(allocation.ref.artefactId);
			expect({
				lock: await new KernelLocks().probe(lock),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
			}).toStrictEqual({ lock: "held", lease: "held" });
			controlled.release();
			await expect(pending).resolves.toBe("early");
			await closing;
			expect({
				lock: await new KernelLocks().probe(lock),
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId),
				descriptors: controlled.descriptors(),
			}).toStrictEqual({ lock: "free", lease: "free", descriptors: [-1, -1, -1] });
		});
	});

	it("cancels a blocked preparation only after closing and cleaning its private duplicate", async () => {
		await withStore(async (root) => {
			const { key, capture, captures } = await captureIn(root);
			const controlled = gatedIo("index");
			const envelopes = new VersionEnvelopes(root, undefined, { destination: controlled.io });
			const controller = new AbortController();
			const pending = root.run((scope) => envelopes.prepare(capture, scope), controller.signal);
			const outcome = Promise.allSettled([pending]);
			await controlled.entered;
			const names = await readdir(root.paths.temporary);
			expect(names).toHaveLength(1);
			const stage = join(root.paths.temporary, firstName(names));
			controller.abort();
			controlled.release();
			await expect(outcome).resolves.toStrictEqual([{ status: "rejected", reason: new LockCancelledError(stage) }]);
			expect({ names: await readdir(root.paths.temporary), descriptors: controlled.descriptors() }).toStrictEqual({
				names: [],
				descriptors: [-1],
			});
			const reopened = await root.run((scope) => captures.open(key, scope));
			expect(sealedCaptureInfo(reopened)).toStrictEqual(sealedCaptureInfo(capture));
		});
	});

	it("keeps a completed installation recoverable after late cancellation", async () => {
		await withStore(async (root) => {
			const { key, capture } = await captureIn(root);
			const controller = new AbortController();
			const envelopes = new VersionEnvelopes(root, undefined, { destination: cancellingIo(controller) });
			const prepared = await root.run((scope) => envelopes.prepare(capture, scope));
			const allocations = new VersionAllocations(root);
			const claim = await root.run((scope) => allocations.allocate(allocation.ref.artefactId, key, scope));
			const pending = root.run(
				(admission) =>
					allocations.run(allocation.ref.artefactId, key, admission, (current, _paths, scope) =>
						envelopes.install(prepared, current, scope),
					),
				controller.signal,
			);
			await expect(pending).rejects.toStrictEqual(new LockCancelledError(root.versionPath(claim.ref)));
			const installed = await root.run((admission) =>
				allocations.run(allocation.ref.artefactId, key, admission, (current, _paths, scope) =>
					envelopes.install(prepared, current, scope),
				),
			);
			await expect(readFile(join(installed.directory, "files/index"), "utf8")).resolves.toBe("original");
		});
	});

	it("retains installed bytes if duplicate cleanup fails after final verification", async () => {
		await withStore(async (root) => {
			const { key, capture } = await captureIn(root);
			const failure = new Error("Duplicate cleanup failed");
			const controlled = failingRemoval(failure);
			const envelopes = new VersionEnvelopes(root, undefined, { writer: controlled.writer });
			const prepared = await root.run((scope) => envelopes.prepare(capture, scope));
			const duplicate = await root.run((scope) => envelopes.prepare(capture, scope));
			const allocations = new VersionAllocations(root);
			const install = (value: unknown) =>
				root.run((admission) =>
					allocations.run(allocation.ref.artefactId, key, admission, (claim, _paths, scope) =>
						envelopes.install(value, claim, scope),
					),
				);
			const installed = await install(prepared);
			controlled.arm(versionPreparationInfo(duplicate).directory);
			await expect(install(duplicate)).rejects.toBe(failure);
			const stage = versionPreparationInfo(duplicate);
			expect({
				original: await readFile(join(installed.directory, "files/index"), "utf8"),
				duplicate: await readFile(join(stage.directory, "index"), "utf8"),
			}).toStrictEqual({ original: "original", duplicate: "original" });
			await expect(install(duplicate)).resolves.toStrictEqual(installed);
			await expect(readdir(root.paths.temporary)).resolves.toStrictEqual([]);
		});
	});

	it("preserves primary close and secondary cleanup Error identities", async () => {
		await withStore(async (root) => {
			const { capture } = await captureIn(root);
			const primary = new Error("Preparation close failed");
			const secondary = new Error("Preparation cleanup failed");
			const controlled = failingCloseIo(primary);
			const native = envelopeWriter();
			const cleanup = failingRemoval(secondary);
			const envelopes = new VersionEnvelopes(root, undefined, {
				destination: controlled.io,
				writer: {
					...cleanup.writer,
					createPreparation: async (prefix) => {
						const path = await native.createPreparation(prefix);
						cleanup.arm(path);
						return path;
					},
				},
			});
			const expected = new AggregateError([primary, secondary], "Version preparation and cleanup failed", {
				cause: primary,
			});
			const pending = root.run((scope) => envelopes.prepare(capture, scope));
			const results = await Promise.allSettled([pending]);
			expect({ results, descriptors: controlled.descriptors() }).toStrictEqual({
				results: [{ status: "rejected", reason: expected }],
				descriptors: [-1],
			});
			const actual = aggregateRejection(results);
			expect(actual.cause).toBe(primary);
			expect(actual.errors[0]).toBe(primary);
			expect(actual.errors[1]).toBe(secondary);
		});
	});
});
