import { constants } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CheckedJsonRecordReader } from "../../src/storage/checked-json-record.ts";
import type { CheckedRecordMetadataIo } from "../../src/storage/checked-json-record.ts";
import { ManagedDirectory } from "../../src/storage/managed-descendants.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import type { TreeReadIo } from "../../src/storage/sealed-tree.ts";
import { withBundleStore } from "./library-bundle-fixtures.ts";

const policy = {
	maximumBytes: 1024,
	failure: (_kind: "missing" | "corrupt", path: string) => new TreeVerificationError(path),
};

function recordReaderFixture() {
	const handles: FileHandle[] = [];
	const failure = new TreeVerificationError("injected record metadata");
	let rejectedOperation: "lstat" | "stat" | "none" = "none";
	const read: TreeReadIo = {
		openRead: async (path) => {
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			handles.push(handle);
			return handle;
		},
	};
	const metadata: CheckedRecordMetadataIo = {
		lstat: (path) => {
			if (rejectedOperation === "lstat") {
				return Promise.reject(failure);
			}
			return lstat(path);
		},
		stat: (handle) => {
			if (rejectedOperation === "stat") {
				return Promise.reject(failure);
			}
			return handle.stat();
		},
	};
	return {
		reader: new CheckedJsonRecordReader(policy, read, metadata),
		handles,
		failure,
		reject: (operation: "lstat" | "stat") => {
			rejectedOperation = operation;
		},
	};
}

describe("checked JSON record metadata collaborators", () => {
	it.each<{ operation: "lstat" | "stat"; descriptors: readonly number[] }>([
		{ operation: "lstat", descriptors: [] },
		{ operation: "stat", descriptors: [-1] },
	])("consumes injected $operation metadata during the actual read", async ({ operation, descriptors }) => {
		await withBundleStore(async (root) => {
			await writeFile(join(root.paths.temporary, "record.json"), '{"value":1}', { mode: 0o600 });
			const directory = await ManagedDirectory.admit(root.paths.temporary);
			const fixture = recordReaderFixture();
			fixture.reject(operation);
			await root.run(async (scope) => {
				await expect(fixture.reader.read(directory, "record.json", scope)).rejects.toBe(fixture.failure);
			});
			expect(fixture.handles.map((handle) => handle.fd)).toStrictEqual(descriptors);
		});
	});

	it.each<{ operation: "lstat" | "stat"; descriptors: readonly number[] }>([
		{ operation: "lstat", descriptors: [-1] },
		{ operation: "stat", descriptors: [-1, -1] },
	])(
		"retains injected $operation metadata in verification without affecting another reader or host defaults",
		async ({ operation, descriptors }) => {
			await withBundleStore(async (root) => {
				await writeFile(join(root.paths.temporary, "record.json"), '{"value":1}', { mode: 0o600 });
				const directory = await ManagedDirectory.admit(root.paths.temporary);
				const first = recordReaderFixture();
				const second = recordReaderFixture();
				await root.run(async (scope) => {
					const original = await first.reader.read(directory, "record.json", scope);
					const isolated = await second.reader.read(directory, "record.json", scope);
					first.reject(operation);
					await expect(original.verify()).rejects.toBe(first.failure);
					await isolated.verify();
					const native = await new CheckedJsonRecordReader(policy).read(directory, "record.json", scope);
					await native.verify();
					expect([original.value, isolated.value, native.value]).toStrictEqual([
						{ value: 1 },
						{ value: 1 },
						{ value: 1 },
					]);
				});
				expect({
					firstDescriptors: first.handles.map((handle) => handle.fd),
					secondDescriptors: second.handles.map((handle) => handle.fd),
				}).toStrictEqual({
					firstDescriptors: descriptors,
					secondDescriptors: [-1, -1],
				});
			});
		},
	);
});
