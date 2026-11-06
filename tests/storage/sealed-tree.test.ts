import { constants } from "node:fs";
import {
	chmod,
	link,
	mkdir,
	mkdtemp,
	open,
	readFile,
	rename,
	rm,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OwnedFiles } from "../../src/domain/owned-files.ts";
import { UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import { ManagedDirectory } from "../../src/storage/managed-descendants.ts";
import { TreeVerificationError, verifySealedTree } from "../../src/storage/sealed-tree.ts";
import type { TreeReadIo } from "../../src/storage/sealed-tree.ts";

const data = new Uint8Array([0, 255, 1, 2]);
const inventory = OwnedFiles.inventoryOf(
	new OwnedFiles([
		{ path: "Assets/file", content: { kind: "bytes", data } },
		{ path: "empty", content: { kind: "utf8", text: "" } },
	]),
);

interface Mutation {
	readonly label: string;
	readonly mutate: (directory: string) => Promise<void>;
	readonly error: typeof TreeVerificationError | typeof UnsafeStoreEntryError | typeof StorageIoError;
}

const mutations: readonly Mutation[] = [
	{
		label: "extra file",
		mutate: (directory) => writeFile(join(directory, "extra"), "x", { mode: 0o600 }),
		error: TreeVerificationError,
	},
	{
		label: "extra empty directory",
		mutate: (directory) => mkdir(join(directory, "extra"), { mode: 0o700 }),
		error: TreeVerificationError,
	},
	{ label: "missing file", mutate: (directory) => rm(join(directory, "Assets/file")), error: StorageIoError },
	{
		label: "same-size hash corruption",
		mutate: (directory) => writeFile(join(directory, "Assets/file"), new Uint8Array(4)),
		error: TreeVerificationError,
	},
	{
		label: "truncation",
		mutate: (directory) => truncate(join(directory, "Assets/file"), 1),
		error: TreeVerificationError,
	},
	{
		label: "growth",
		mutate: (directory) => truncate(join(directory, "Assets/file"), 100),
		error: TreeVerificationError,
	},
	{
		label: "public file mode",
		mutate: (directory) => chmod(join(directory, "Assets/file"), 0o644),
		error: UnsafeStoreEntryError,
	},
	{
		label: "public directory mode",
		mutate: (directory) => chmod(join(directory, "Assets"), 0o755),
		error: UnsafeStoreEntryError,
	},
	{
		label: "hard link",
		mutate: (directory) => link(join(directory, "Assets/file"), join(directory, "alias")),
		error: UnsafeStoreEntryError,
	},
	{
		label: "file symlink",
		mutate: async (directory) => {
			await rename(join(directory, "Assets/file"), join(directory, "original"));
			await symlink("../original", join(directory, "Assets/file"));
		},
		error: UnsafeStoreEntryError,
	},
	{
		label: "directory symlink",
		mutate: async (directory) => {
			await rename(join(directory, "Assets"), join(directory, "original"));
			await symlink("original", join(directory, "Assets"));
		},
		error: UnsafeStoreEntryError,
	},
];

type ReplacementTiming = "before-open" | "after-open";

async function replaceFile(path: string): Promise<void> {
	await rename(path, `${path}.old`);
	await writeFile(path, data, { mode: 0o600 });
}

function replacementReader(timing: ReplacementTiming) {
	const handles: FileHandle[] = [];
	const io: TreeReadIo = {
		openRead: async (path) => {
			if (timing === "before-open") {
				await replaceFile(path);
			}
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
			handles.push(handle);
			if (timing === "after-open") {
				await replaceFile(path);
			}
			return handle;
		},
	};
	return { io, handles };
}

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
	try {
		await pending;
	} catch (error) {
		return error;
	}
	throw new Error("Expected replacement rejection");
}

function replacementFailures(path: string, timing: ReplacementTiming): readonly Error[] {
	const file = new TreeVerificationError(path);
	if (timing === "before-open") {
		return [file];
	}
	// Native metadata precision can defer detection until final parent and file checks; sibling order is not fixed.
	const parent = new TreeVerificationError(dirname(path));
	return [
		file,
		new AggregateError([parent, file], "Sealed tree operations failed", { cause: parent }),
		new AggregateError([file, parent], "Sealed tree operations failed", { cause: file }),
	];
}

function primaryCauseIsFirst(error: unknown): boolean {
	if (error instanceof AggregateError) {
		const errors: readonly unknown[] = error.errors;
		return errors.length > 0 && error.cause === errors[0];
	}
	return true;
}

describe(verifySealedTree, () => {
	const fixture = { directory: "" };
	beforeEach(async () => {
		fixture.directory = await mkdtemp(join(tmpdir(), "artefacts-verifier-"));
		await mkdir(join(fixture.directory, "Assets"), { mode: 0o700 });
		await writeFile(join(fixture.directory, "Assets/file"), data, { mode: 0o600 });
		await writeFile(join(fixture.directory, "empty"), "", { mode: 0o600 });
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(fixture.directory, { recursive: true, force: true });
	});

	it("returns a complete detached verified inventory including empty and binary files", async () => {
		const directory = await ManagedDirectory.admit(fixture.directory);
		const verified = await verifySealedTree(directory, inventory);
		expect({ files: verified.files, totalBytes: verified.totalBytes }).toStrictEqual({
			files: inventory,
			totalBytes: 4,
		});
	});

	it.each(mutations)("rejects $label", async ({ mutate, error }) => {
		await mutate(fixture.directory);
		const directory = await ManagedDirectory.admit(fixture.directory);
		await expect(verifySealedTree(directory, inventory)).rejects.toThrow(error);
	});

	it.each(["before-open", "after-open"] as const)(
		"rejects %s replacement even when replacement bytes match",
		async (timing) => {
			await rm(join(fixture.directory, "empty"));
			const directory = await ManagedDirectory.admit(fixture.directory);
			const path = join(fixture.directory, "Assets/file");
			const { io, handles } = replacementReader(timing);
			const failure = await rejectionOf(verifySealedTree(directory, inventory.slice(0, 1), undefined, undefined, io));
			const expected = replacementFailures(path, timing).find((candidate) => isDeepStrictEqual(candidate, failure));
			const [original, replacement] = await Promise.all([readFile(`${path}.old`), readFile(path)]);
			expect({
				failure,
				matchesValidFailure: expected !== undefined,
				primaryCauseIsFirst: primaryCauseIsFirst(failure),
				descriptors: handles.map((handle) => handle.fd),
				original: new Uint8Array(original),
				replacement: new Uint8Array(replacement),
			}).toStrictEqual({
				failure: expected,
				matchesValidFailure: true,
				primaryCauseIsFirst: true,
				descriptors: [-1],
				original: data,
				replacement: data,
			});
		},
	);

	it("rejects a descriptor on a different device and closes every opened handle", async () => {
		const directory = await ManagedDirectory.admit(fixture.directory);
		const descriptors: { readonly descriptor: () => number }[] = [];
		const io: TreeReadIo = {
			openRead: async (path) => {
				const handle = await open(path, "r");
				descriptors.push({ descriptor: () => handle.fd });
				const stat = await handle.stat();
				stat.dev += 1;
				vi.spyOn(handle, "stat").mockResolvedValue(stat);
				return handle;
			},
		};
		await expect(verifySealedTree(directory, inventory, undefined, undefined, io)).rejects.toThrow(Error);
		expect(descriptors.map(({ descriptor }) => descriptor())).toStrictEqual([-1, -1]);
	});
});
