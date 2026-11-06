import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { describe, expect, it } from "vitest";

import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import type { CheckedRecordMetadataIo } from "../../src/storage/checked-json-record.ts";
import { FileTreeCollisionError } from "../../src/storage/file-tree-errors.ts";
import { LibraryBundles, libraryBundleInfo } from "../../src/storage/library-bundles.ts";
import type { VerifiedLibraryBundle } from "../../src/storage/library-bundles.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import type { TreeReadIo } from "../../src/storage/sealed-tree.ts";
import { bundleInput, bundleInventory, textFile, withBundleStore } from "./library-bundle-fixtures.ts";

async function nativeAliases(directory: string, first: string, second: string): Promise<boolean> {
	const path = join(directory, "probe");
	await mkdir(path, { mode: 0o700 });
	await mkdir(join(path, first), { mode: 0o700 });
	try {
		const [original, candidate] = await Promise.all([lstat(join(path, first)), lstat(join(path, second))]);
		return original.dev === candidate.dev && original.ino === candidate.ino;
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return false;
		}
		throw error;
	}
}

async function nativeOutcome(
	pending: Promise<VerifiedLibraryBundle>,
): Promise<{ readonly collision: boolean; readonly paths: readonly string[] }> {
	try {
		return { collision: false, paths: libraryBundleInfo(await pending).files.map((file) => file.path) };
	} catch (error) {
		if (error instanceof FileTreeCollisionError) {
			return { collision: true, paths: [] };
		}
		throw error;
	}
}

function firstComponent(path: string): string {
	return path.split("/")[0] ?? path;
}

function replacingPayloadReader() {
	const handles: FileHandle[] = [];
	const io: TreeReadIo = {
		openRead: async (path) => {
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			handles.push(handle);
			if (basename(path) === "index") {
				await rename(path, `${path}.old`);
				await writeFile(path, "original", { mode: 0o600 });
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

function replacementFailures(path: string): readonly Error[] {
	const file = new TreeVerificationError(path);
	const parent = new TreeVerificationError(dirname(path));
	// Native metadata precision can defer detection until final parent and file checks; sibling order is not fixed.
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

async function changedRecordIo(seal: string) {
	const before = await lstat(seal);
	const handles: FileHandle[] = [];
	const recordHandles: FileHandle[] = [];
	const metadataPaths: string[] = [];
	const metadataHandles: Pick<FileHandle, "stat">[] = [];
	let changed = false;
	const read: TreeReadIo = {
		openRead: async (path) => {
			if (basename(path) === "index" && !changed) {
				const bytes = await readFile(seal, "utf8");
				await writeFile(seal, bytes.replace('"schemaVersion": 1', '"schemaVersion":1 '));
				changed = true;
			}
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			handles.push(handle);
			if (path === seal) {
				recordHandles.push(handle);
			}
			return handle;
		},
	};
	const recordMetadata: CheckedRecordMetadataIo = {
		lstat: (path) => {
			metadataPaths.push(path);
			return Promise.resolve(before);
		},
		stat: (handle) => {
			metadataHandles.push(handle);
			return Promise.resolve(before);
		},
	};
	return { read, recordMetadata, handles, recordHandles, metadataPaths, metadataHandles };
}

describe("library bundle actual identity and content verification", () => {
	it.each([
		["Logo", "logo"],
		["café", "cafe\u0301"],
		["résumé/one", "re\u0301sume\u0301/two"],
		["Assets", "assets/child"],
		["café", "cafe\u0301/child"],
	])("uses native collisions for %s and %s without folding logical names", async (first, second) => {
		await withBundleStore(async (root, bundles) => {
			const alias = await nativeAliases(root.paths.temporary, firstComponent(first), firstComponent(second));
			const outcomes = [
				{ collision: false, paths: [first, second].toSorted() },
				{ collision: true, paths: [] },
			];
			await expect(
				nativeOutcome(root.run((scope) => bundles.ensure([textFile(first, "safe"), textFile(second, "safe")], scope))),
			).resolves.toStrictEqual(outcomes[Number(alias)]);
		});
	});

	it("rejects a payload inode replacement even with identical bytes", async () => {
		await withBundleStore(async (root, initial) => {
			await root.run((scope) => initial.ensure(bundleInput, scope));
			const { io, handles } = replacingPayloadReader();
			const bundles = new LibraryBundles(root, undefined, { read: io });
			const path = join(root.paths.libraries, bundleInventory.digest, "files/index");
			const failure = await rejectionOf(root.run((scope) => bundles.open(bundleInventory.digest, scope)));
			const expected = replacementFailures(path).find((candidate) => isDeepStrictEqual(candidate, failure));
			const [original, replacement] = await Promise.all([readFile(`${path}.old`), readFile(path)]);
			const data = new TextEncoder().encode("original");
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
				descriptors: [-1, -1],
				original: data,
				replacement: data,
			});
		});
	});

	it("rechecks record CONTENT after payload reads even when stat and parsed values are unchanged", async () => {
		await withBundleStore(async (root, initial) => {
			await root.run((scope) => initial.ensure(bundleInput, scope));
			const seal = join(root.paths.libraries, bundleInventory.digest, "sealed.json");
			const original = JSON.stringify({ schemaVersion: 1, ...bundleInventory }).replace(
				'"schemaVersion":1',
				'"schemaVersion": 1',
			);
			await writeFile(seal, original);
			const fixture = await changedRecordIo(seal);
			const bundles = new LibraryBundles(root, undefined, fixture);
			await expect(root.run((scope) => bundles.open(bundleInventory.digest, scope))).rejects.toStrictEqual(
				new TreeVerificationError(seal),
			);
			const bytes = await readFile(seal, "utf8");
			const parsed: unknown = JSON.parse(bytes);
			expect({ bytes, parsed }).toStrictEqual({
				bytes: original.replace('"schemaVersion": 1', '"schemaVersion":1 '),
				parsed: { schemaVersion: 1, ...bundleInventory },
			});
			expect({
				byteLengths: [Buffer.byteLength(original), Buffer.byteLength(bytes)],
				metadataPaths: fixture.metadataPaths,
				metadataUsesRecordHandles: fixture.metadataHandles.map((handle) =>
					fixture.recordHandles.some((recordHandle) => recordHandle === handle),
				),
				descriptors: fixture.handles.map((handle) => handle.fd),
			}).toStrictEqual({
				byteLengths: [Buffer.byteLength(original), Buffer.byteLength(original)],
				metadataPaths: [seal, seal, seal],
				metadataUsesRecordHandles: [true, true, true],
				descriptors: [-1, -1, -1],
			});
		});
	});
});
