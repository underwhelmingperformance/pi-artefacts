import { chmod, link, lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { errorCause, StorageIoError } from "../../src/storage/errors.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { VersionEnvelopeError, VersionEnvelopes, versionPreparationInfo } from "../../src/storage/version-envelopes.ts";
import { allocateReference } from "./retained-reference-fixtures.ts";
import { installationEvidence, withEnvelopeFixture, withRejectedEnvelope } from "./version-envelope-fixtures.ts";

async function bytesAt(directory: string): Promise<object> {
	const names = await readdir(directory);
	return {
		names: names.toSorted(),
		intent: names.includes("intent.json") ? await readFile(join(directory, "intent.json"), "utf8") : undefined,
	};
}

async function missingError(path: string): Promise<StorageIoError> {
	try {
		await lstat(path);
	} catch (error) {
		return new StorageIoError(path, errorCause(error));
	}
	throw new Error("Expected a missing fixture path");
}

async function noEntries(): Promise<void> {}

async function unknownFile(path: string): Promise<void> {
	await writeFile(join(path, "unknown"), "keep", { mode: 0o600 });
}

async function unknownDirectory(path: string): Promise<void> {
	await mkdir(join(path, "unknown"), { mode: 0o700 });
}

async function originalFile(path: string): Promise<void> {
	await writeFile(join(path, "index"), "original", { mode: 0o600 });
}

async function wrongFile(path: string): Promise<void> {
	await writeFile(join(path, "index"), "changed!", { mode: 0o600 });
}

async function extraFile(path: string): Promise<void> {
	await originalFile(path);
	await unknownFile(path);
}

async function extraDirectory(path: string): Promise<void> {
	await originalFile(path);
	await unknownDirectory(path);
}

describe("version envelope evidence", () => {
	it.each([
		["empty", noEntries],
		["unknown-file", unknownFile],
		["unknown-directory", unknownDirectory],
	])("preserves an existing %s root", async (_kind, seed) => {
		await withRejectedEnvelope(async ({ root, envelopes, prepared }, claim, scope) => {
			const path = root.versionPath(claim.ref);
			await mkdir(path, { mode: 0o700 });
			await seed(path);
			const before = await bytesAt(path);
			const expected = new VersionEnvelopeError("ambiguous", path);
			await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(expected);
			await expect(bytesAt(path)).resolves.toStrictEqual(before);
			return expected;
		});
	});

	it.each([
		["operation", "mismatch", { operationId: newOperationId() }],
		["digest", "corrupt", { digest: "0".repeat(64) }],
		["totalBytes", "corrupt", { totalBytes: 99 }],
		["ref", "corrupt", { ref: { version: 2 } }],
		["extra-field", "corrupt", { extra: true }],
	] satisfies readonly (readonly [string, "mismatch" | "corrupt", object])[])(
		"rejects %s evidence without changing bytes",
		async (kind, expectedKind, changes) => {
			await withRejectedEnvelope(async ({ root, envelopes, prepared, capture }, claim, scope) => {
				const path = root.versionPath(claim.ref);
				await mkdir(path, { mode: 0o700 });
				const evidence = installationEvidence(capture, claim);
				const variants = new Map<string, object>([
					["operation", { ...evidence, operation: { ...claim.operation, ...changes } }],
					["digest", { ...evidence, ...changes }],
					["totalBytes", { ...evidence, ...changes }],
					["ref", { ...evidence, ...changes }],
					["extra-field", { ...evidence, ...changes }],
				]);
				const text = JSON.stringify(variants.get(kind));
				await writeFile(join(path, "intent.json"), text, { mode: 0o600 });
				const expected = new VersionEnvelopeError(expectedKind, path);
				await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(expected);
				await expect(bytesAt(path)).resolves.toStrictEqual({ names: ["intent.json"], intent: text });
				return expected;
			});
		},
	);

	it("preserves a partial intent record", async () => {
		await withRejectedEnvelope(async ({ root, envelopes, prepared }, claim, scope) => {
			const path = root.versionPath(claim.ref);
			await mkdir(path, { mode: 0o700 });
			await writeFile(join(path, "intent.json"), "{", { mode: 0o600 });
			const expected = new VersionEnvelopeError("corrupt", join(path, "intent.json"));
			await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(expected);
			await expect(bytesAt(path)).resolves.toStrictEqual({ names: ["intent.json"], intent: "{" });
			return expected;
		});
	});

	it.each([
		["empty", noEntries, "index", missingError],
		["wrong", wrongFile, "index", (path: string) => new TreeVerificationError(path)],
		["extra-file", extraFile, "unknown", (path: string) => new TreeVerificationError(path)],
		["extra-directory", extraDirectory, "unknown", (path: string) => new TreeVerificationError(path)],
	])("does not replace a %s existing payload", async (_kind, seed, relative, failure) => {
		await withRejectedEnvelope(async ({ root, envelopes, prepared, capture }, claim, scope) => {
			const path = root.versionPath(claim.ref);
			await mkdir(path, { mode: 0o700 });
			const text = JSON.stringify(installationEvidence(capture, claim));
			await writeFile(join(path, "intent.json"), text, { mode: 0o600 });
			const files = join(path, "files");
			await mkdir(files, { mode: 0o700 });
			await seed(files);
			const before = await readdir(files);
			const expected = await failure(join(files, relative));
			await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(expected);
			await expect(readdir(files)).resolves.toStrictEqual(before);
			await expect(bytesAt(path)).resolves.toStrictEqual({ names: ["files", "intent.json"], intent: text });
			return expected;
		});
	});

	it.each([
		["symlink", (target: string, path: string) => symlink(target, path)],
		["hardlink", (target: string, path: string) => link(target, path)],
		[
			"public",
			async (target: string, path: string) => {
				await rename(target, path);
				await chmod(path, 0o644);
			},
		],
	])("rejects unsafe %s metadata", async (_kind, seed) => {
		await withRejectedEnvelope(async ({ root, envelopes, prepared, capture }, claim, scope) => {
			const path = root.versionPath(claim.ref);
			await mkdir(path, { mode: 0o700 });
			const target = join(root.paths.temporary, "evidence");
			const text = JSON.stringify(installationEvidence(capture, claim));
			await writeFile(target, text, { mode: 0o600 });
			await seed(target, join(path, "intent.json"));
			const expected = new UnsafeStoreEntryError(join(path, "intent.json"));
			await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(expected);
			await expect(readFile(join(path, "intent.json"), "utf8")).resolves.toStrictEqual(text);
			return expected;
		});
	});

	it("rejects a claim for a version reserved by another operation", async () => {
		await withRejectedEnvelope(async ({ root, envelopes, prepared }, claim, scope) => {
			const other = await allocateReference(root, { ...claim.operation, operationId: newOperationId() }, scope);
			const expected = new VersionEnvelopeError("mismatch", root.versionPath(other.ref));
			await expect(envelopes.install(prepared, { ...claim, ref: other.ref }, scope)).rejects.toStrictEqual(expected);
			return expected;
		});
	});

	it("rejects captures and preparations from another store before I/O", async () => {
		await withEnvelopeFixture(async ({ root, capture, prepared, admission }) => {
			const other = await StoreRoot.open(join(root.paths.temporary, "other-store"));
			try {
				const envelopes = new VersionEnvelopes(other);
				expect(() => envelopes.prepare(capture, admission)).toThrow(StorageRecordError);
				expect(() => envelopes.install(prepared, {}, admission)).toThrow(InputValidationError);
				expect({
					temporary: await readdir(other.paths.temporary),
					operations: await readdir(other.paths.operations),
				}).toStrictEqual({ temporary: [], operations: [] });
			} finally {
				await other.close();
			}
		});
	});

	it("returns detached preparation and installation snapshots", async () => {
		await withEnvelopeFixture(async ({ envelopes, prepared, run }) => {
			const expected = versionPreparationInfo(prepared);
			const detached = versionPreparationInfo(prepared);
			Object.assign(detached, { directory: "/untrusted" });
			Object.assign(detached.operation, { consumerId: "untrusted" });
			detached.files.forEach((file) => {
				Object.assign(file, { path: "untrusted" });
			});
			expect(versionPreparationInfo(prepared)).toStrictEqual(expected);
			await run(async (claim, scope) => {
				const installed = await envelopes.install(prepared, claim, scope);
				const snapshot = structuredClone(installed);
				Object.assign(installed.ref, { version: 99 });
				Object.assign(installed.operation, { consumerId: "untrusted" });
				installed.files.forEach((file) => {
					Object.assign(file, { path: "untrusted" });
				});
				await expect(envelopes.install(prepared, claim, scope)).resolves.toStrictEqual(snapshot);
			});
		});
	});

	it("rejects fabricated capabilities and malformed claims before tracking I/O", async () => {
		await withEnvelopeFixture(async ({ root, envelopes, prepared, capture, admission, run }) => {
			const info = versionPreparationInfo(prepared);
			for (const value of [{}, info, new Proxy(prepared, {})]) {
				expect(() => envelopes.install(value, {}, admission)).toThrow(InputValidationError);
			}
			for (const value of [{}, info, new Proxy(capture, {})]) {
				expect(() => envelopes.prepare(value, admission)).toThrow(InputValidationError);
			}
			await run((claim, scope) => {
				expect(() =>
					envelopes.install(prepared, { ...claim, ref: { artefactId: "../escape", version: 1 } }, scope),
				).toThrow(InputValidationError);
				expect(() => envelopes.install(prepared, { ...claim, extra: true }, scope)).toThrow(InputValidationError);
				expect(() => new VersionEnvelopes(root, { files: 1, versionBytes: 1 }).install(prepared, claim, scope)).toThrow(
					InputLimitError,
				);
				expect(() =>
					envelopes.install(
						prepared,
						{ ...claim, operation: { ...info.operation, storageId: "00000000-0000-4000-8000-000000000000" } },
						scope,
					),
				).toThrow(StorageRecordError);
				expect(() =>
					envelopes.install(
						prepared,
						{ ...claim, operation: { ...info.operation, operationId: newOperationId() } },
						scope,
					),
				).toThrow(VersionEnvelopeError);
				return Promise.resolve();
			});
		});
	});
});
