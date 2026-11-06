import { readFile, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { errorCause } from "../../src/storage/errors.ts";
import { ManagedDirectory } from "../../src/storage/managed-descendants.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { readEnvelopeRecord } from "../../src/storage/version-envelope-evidence.ts";
import type { CheckedEnvelopeRecord, EnvelopeRecordDependencies } from "../../src/storage/version-envelope-evidence.ts";
import { closingHandle, envelopeMetadataIo, envelopeReadIo, withEnvelopeFixture } from "./version-envelope-fixtures.ts";

async function withRecord(
	name: string,
	use: (record: CheckedEnvelopeRecord, path: string) => Promise<void>,
	text = '{"version":1}',
	dependencies: EnvelopeRecordDependencies = {},
): Promise<void> {
	await withEnvelopeFixture(async ({ root, admission }) => {
		const directory = await ManagedDirectory.admit(root.paths.temporary);
		const path = join(directory.path, name);
		await writeFile(path, text, { mode: 0o600 });
		const record = await readEnvelopeRecord(directory, name, admission, dependencies);
		await use(record, path);
	});
}

function failVerificationRead(primary: Readonly<Error>, secondary: Readonly<Error>) {
	const native = envelopeReadIo();
	const metadata = envelopeMetadataIo();
	const state = { path: "" };
	const handles: FileHandle[] = [];
	const readers = new Set<Pick<FileHandle, "stat">>();
	return {
		arm: (path: string) => {
			state.path = path;
		},
		descriptors: () => handles.map((handle) => handle.fd),
		dependencies: {
			read: {
				openRead: async (path: string) => {
					const handle = await native.openRead(path);
					if (path !== state.path) {
						return handle;
					}
					handles.push(handle);
					const reader = closingHandle(handle, () => {
						throw errorCause(secondary);
					});
					readers.add(reader);
					return reader;
				},
			},
			metadata: {
				...metadata,
				stat: (handle: Pick<FileHandle, "stat">) =>
					readers.has(handle) ? Promise.reject(primary) : metadata.stat(handle),
			},
		},
	};
}

function failVerificationMetadata(failure: Readonly<Error>) {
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

function aggregateRejection(results: readonly Readonly<PromiseSettledResult<unknown>>[]): AggregateError {
	const [result] = results;
	if (result?.status !== "rejected") {
		throw new Error("Expected a rejected verification");
	}
	const error: unknown = result.reason;
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected aggregate verification failure", { cause: error });
	}
	return error;
}

describe("checked version envelope records", () => {
	it.each(["intent.json", "installed.json", "4096.json"])(
		"rejects a same-length in-place change to %s",
		async (name) => {
			await withRecord(name, async (record, path) => {
				await writeFile(path, '{"version":2}', { mode: 0o600 });
				const results = await Promise.allSettled([record.verify()]);
				expect({ value: record.value, bytes: await readFile(path, "utf8"), results }).toStrictEqual({
					value: { version: 1 },
					bytes: '{"version":2}',
					results: [{ status: "rejected", reason: new TreeVerificationError(path) }],
				});
			});
		},
	);

	it("rejects different bytes even when the JSON value is unchanged", async () => {
		await withRecord(
			"intent.json",
			async (record, path) => {
				await writeFile(path, '{"version":1 }', { mode: 0o600 });
				const results = await Promise.allSettled([record.verify()]);
				expect({ value: record.value, bytes: await readFile(path, "utf8"), results }).toStrictEqual({
					value: { version: 1 },
					bytes: '{"version":1 }',
					results: [{ status: "rejected", reason: new TreeVerificationError(path) }],
				});
			},
			'{"version": 1}',
		);
	});

	it("retains the selected pathname metadata dependency in its verification closure", async () => {
		const failure = new Error("Retained pathname stat failed");
		const controlled = failVerificationMetadata(failure);
		await withRecord(
			"intent.json",
			async (record, path) => {
				controlled.arm(path);
				await expect(record.verify()).rejects.toBe(failure);
			},
			undefined,
			{ metadata: controlled.metadata },
		);
	});

	it.each(["intent.json", "installed.json", "4096.json"])(
		"preserves verification-read and close Error identities for %s",
		async (name) => {
			const primary = new Error("Verification read failed");
			const secondary = new Error("Verification close failed");
			const controlled = failVerificationRead(primary, secondary);
			await withRecord(
				name,
				async (record, path) => {
					controlled.arm(path);
					const results = await Promise.allSettled([record.verify()]);
					const expected = new AggregateError([primary, secondary], "Sealed tree operations failed", {
						cause: primary,
					});
					expect({ results, descriptors: controlled.descriptors() }).toStrictEqual({
						results: [{ status: "rejected", reason: expected }],
						descriptors: [-1],
					});
					const actual = aggregateRejection(results);
					expect(actual.cause).toBe(primary);
					expect(actual.errors[0]).toBe(primary);
					expect(actual.errors[1]).toBe(secondary);
				},
				undefined,
				controlled.dependencies,
			);
		},
	);
});
