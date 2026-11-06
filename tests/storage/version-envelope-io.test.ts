import { readFile, readdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { AllocationClaim } from "../../src/domain/storage-model.ts";
import { errorCause, StorageIoError } from "../../src/storage/errors.ts";
import { sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopeError, VersionEnvelopes, versionPreparationInfo } from "../../src/storage/version-envelopes.ts";
import {
	closingHandle,
	envelopeMetadataIo,
	envelopeReadIo,
	envelopeWriter,
	withEnvelopeFixture,
	withRejectedEnvelope,
} from "./version-envelope-fixtures.ts";

const failureModes = [
	{
		mode: "synchronous throw",
		fail: (failure: Readonly<Error>): Promise<never> => {
			throw errorCause(failure);
		},
	},
	{
		mode: "asynchronous rejection",
		fail: (failure: Readonly<Error>): Promise<never> => Promise.reject(failure),
	},
];

function missingMovedSource(failure: Readonly<Error>) {
	const nativeWriter = envelopeWriter();
	const nativeMetadata = envelopeMetadataIo();
	const state = { source: "", phase: "preparing" };
	const missingSources: string[] = [];
	return {
		missingSources,
		dependencies: {
			writer: {
				...nativeWriter,
				movePayload: async (source: string, destination: string) => {
					await nativeWriter.movePayload(source, destination);
					state.source = source;
					state.phase = "moved";
				},
			},
			sourceMetadata: {
				...nativeMetadata,
				lstat: (path: string) => {
					if (state.phase === "moved" && path === state.source) {
						missingSources.push(path);
						throw errorCause(failure);
					}
					return nativeMetadata.lstat(path);
				},
			},
		},
	};
}

function preparationCreationFailure(failure: Readonly<Error>) {
	return { ...envelopeWriter(), createPreparation: () => Promise.reject(failure) };
}

function sourceFailure(primary: Readonly<Error>, secondary: Readonly<Error>) {
	const read = envelopeReadIo();
	const metadata = envelopeMetadataIo();
	const handles: FileHandle[] = [];
	return {
		descriptors: () => handles.map((handle) => handle.fd),
		dependencies: {
			payloadRead: {
				openRead: async (path: string) => {
					const handle = await read.openRead(path);
					handles.push(handle);
					return closingHandle(handle, () => {
						throw errorCause(secondary);
					});
				},
			},
			sourceMetadata: { ...metadata, stat: () => Promise.reject(primary) },
		},
	};
}

function metadataFailure(failure: Readonly<Error>) {
	const native = envelopeMetadataIo();
	const state = { path: "" };
	return {
		arm: (path: string) => {
			state.path = path;
		},
		metadata: {
			...native,
			lstat: (path: string) => (path === state.path ? Promise.reject(failure) : native.lstat(path)),
		},
	};
}

function recordReadFailure(failure: Readonly<Error>) {
	const native = envelopeReadIo();
	const state = { path: "" };
	return {
		arm: (path: string) => {
			state.path = path;
		},
		read: { openRead: (path: string) => (path === state.path ? Promise.reject(failure) : native.openRead(path)) },
	};
}

describe("version envelope instance IO", () => {
	it("keeps preparation creation failures local to the selected instance, not another instance or defaults", async () => {
		const failure = new Error("Private preparation creation failed");
		await withRejectedEnvelope(async ({ root, envelopes, capture, prepared }, claim, scope) => {
			const faulty = new VersionEnvelopes(root, undefined, { writer: preparationCreationFailure(failure) });
			const independent = new VersionEnvelopes(root, undefined, { writer: envelopeWriter() });
			const duplicate = await independent.prepare(capture, scope);
			const installed = await envelopes.install(prepared, claim, scope);
			await expect(independent.install(duplicate, claim, scope)).resolves.toStrictEqual(installed);
			await expect(faulty.prepare(capture, scope)).rejects.toBe(failure);
			await expect(readdir(root.paths.temporary)).resolves.toStrictEqual([]);
			return failure;
		});
	});

	it.each(failureModes)(
		"preserves exclusive creation failure shape, cause and preparation bytes after $mode",
		async ({ fail }) => {
			const primary = new Error("Exclusive root creation failed");
			const writer = { ...envelopeWriter(), createEnvelope: () => fail(primary) };
			await withRejectedEnvelope(
				async ({ root, envelopes, prepared }, claim, scope) => {
					const expected = new StorageIoError(root.versionPath(claim.ref), primary);
					const [result] = await Promise.allSettled([envelopes.install(prepared, claim, scope)]);
					const staging = versionPreparationInfo(prepared);
					expect({ result, bytes: await readFile(join(staging.directory, "index"), "utf8") }).toStrictEqual({
						result: { status: "rejected", reason: expected },
						bytes: "original",
					});
					const actual = storageRejection(result);
					expect(actual.cause).toBe(primary);
					return actual;
				},
				{ writer },
			);
		},
	);

	it.each(failureModes)("keeps exclusive creation EEXIST ambiguous after $mode", async ({ fail }) => {
		const primary = Object.assign(new Error("Exclusive root already exists"), { code: "EEXIST" });
		const writer = { ...envelopeWriter(), createEnvelope: () => fail(primary) };
		await withRejectedEnvelope(
			async ({ root, envelopes, prepared }, claim, scope) => {
				const expected = new VersionEnvelopeError("ambiguous", root.versionPath(claim.ref), primary);
				const [result] = await Promise.allSettled([envelopes.install(prepared, claim, scope)]);
				const staging = versionPreparationInfo(prepared);
				expect({ result, bytes: await readFile(join(staging.directory, "index"), "utf8") }).toStrictEqual({
					result: { status: "rejected", reason: expected },
					bytes: "original",
				});
				const actual = ambiguousRejection(result);
				expect(actual.cause).toBe(primary);
				return actual;
			},
			{ writer },
		);
	});

	it("returns the complete installation when residual-source metadata throws ENOENT after native movement", async () => {
		const failure = Object.assign(new Error("Moved preparation is absent"), { code: "ENOENT" });
		const controlled = missingMovedSource(failure);
		await withEnvelopeFixture(async ({ root, envelopes, prepared, capture, run }) => {
			await run(async (claim, scope) => {
				const directory = root.versionPath(claim.ref);
				const { files, totalBytes, digest } = sealedCaptureInfo(capture);
				const expected = { directory, ref: claim.ref, operation: claim.operation, files, totalBytes, digest };
				const installed = await envelopes.install(prepared, claim, scope);
				const staging = versionPreparationInfo(prepared);
				expect({
					installed,
					inspection: await envelopes.inspect(capture, claim, scope),
					bytes: await readFile(join(directory, "files", "index"), "utf8"),
					missingSources: controlled.missingSources,
					preparations: await readdir(root.paths.temporary),
				}).toStrictEqual({
					installed: expected,
					inspection: { status: "installed", info: expected },
					bytes: "original",
					missingSources: [staging.directory],
					preparations: [],
				});
			});
		}, controlled.dependencies);
	});

	it("preserves source stat and actual descriptor-close failures before verified preparation cleanup", async () => {
		const primary = new Error("Source descriptor stat failed");
		const secondary = new Error("Source descriptor close failed");
		const controlled = sourceFailure(primary, secondary);
		await withRejectedEnvelope(async ({ root, capture, prepared }, _claim, scope) => {
			const envelopes = new VersionEnvelopes(root, undefined, controlled.dependencies);
			const [result] = await Promise.allSettled([envelopes.prepare(capture, scope)]);
			const expected = new AggregateError([primary, secondary], "Sealed tree operations failed", { cause: primary });
			const staging = versionPreparationInfo(prepared);
			expect({
				result,
				descriptors: controlled.descriptors(),
				names: await readdir(root.paths.temporary),
			}).toStrictEqual({
				result: { status: "rejected", reason: expected },
				descriptors: [-1],
				names: [basename(staging.directory)],
			});
			const actual = rejectionError(result);
			expect(actual.cause).toBe(primary);
			expect(actual.errors[0]).toBe(primary);
			expect(actual.errors[1]).toBe(secondary);
			return actual;
		});
	});

	it("uses source pathname metadata only for the selected envelope's preparation", async () => {
		const failure = new Error("Source pathname stat failed");
		const controlled = metadataFailure(failure);
		await withRejectedEnvelope(async ({ root, capture, key }, _claim, scope) => {
			controlled.arm(join(root.operationPaths(key).capture, "files", "index"));
			const envelopes = new VersionEnvelopes(root, undefined, { sourceMetadata: controlled.metadata });
			await expect(envelopes.prepare(capture, scope)).rejects.toBe(failure);
			return failure;
		});
	});

	it("retains pathname metadata through later envelope inspections", async () => {
		const failure = new Error("Envelope pathname stat failed");
		const controlled = metadataFailure(failure);
		await withRejectedEnvelope(
			async ({ root, envelopes, prepared, capture }, claim, scope) => {
				await envelopes.install(prepared, claim, scope);
				controlled.arm(root.versionPath(claim.ref));
				await expect(envelopes.inspect(capture, claim, scope)).rejects.toBe(failure);
				return failure;
			},
			{ sourceMetadata: controlled.metadata },
		);
	});

	it.each([
		{ name: "allocation", path: (root: StoreRoot, claim: AllocationClaim) => root.allocationPath(claim.ref) },
		{
			name: "intent.json",
			path: (root: StoreRoot, claim: AllocationClaim) => join(root.versionPath(claim.ref), "intent.json"),
		},
		{
			name: "installed.json",
			path: (root: StoreRoot, claim: AllocationClaim) => join(root.versionPath(claim.ref), "installed.json"),
		},
	])("reads $name evidence through its retained instance", async ({ path }) => {
		const failure = new Error("Evidence read failed");
		const controlled = recordReadFailure(failure);
		await withRejectedEnvelope(
			async ({ root, envelopes, prepared, capture }, claim, scope) => {
				await envelopes.install(prepared, claim, scope);
				controlled.arm(path(root, claim));
				await expect(envelopes.inspect(capture, claim, scope)).rejects.toBe(failure);
				return failure;
			},
			{ records: { read: controlled.read } },
		);
	});
});

function storageRejection(result: Readonly<PromiseSettledResult<unknown>> | undefined): StorageIoError {
	if (result?.status !== "rejected" || !(result.reason instanceof StorageIoError)) {
		throw new Error("Expected an exclusive-root creation failure");
	}
	return result.reason;
}

function ambiguousRejection(result: Readonly<PromiseSettledResult<unknown>> | undefined): VersionEnvelopeError {
	if (result?.status !== "rejected" || !(result.reason instanceof VersionEnvelopeError)) {
		throw new Error("Expected an ambiguous exclusive-root failure");
	}
	return result.reason;
}

function rejectionError(result: Readonly<PromiseSettledResult<unknown>> | undefined): AggregateError {
	if (result?.status !== "rejected" || !(result.reason instanceof AggregateError)) {
		throw new Error("Expected an aggregate source-read failure");
	}
	return result.reason;
}
