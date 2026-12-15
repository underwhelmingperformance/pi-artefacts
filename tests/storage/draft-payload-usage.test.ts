import { Buffer } from "node:buffer";
import { mkdir, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { DraftDirectoryLimitError, DraftSourceChangedError } from "../../src/domain/draft.ts";
import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import type { DraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { StorageIoError } from "../../src/storage/errors.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { draftOwner, withDraft } from "./draft-fixtures.ts";

const includeAll = () => true;

function changeOnSecondPass(entry: string): DraftSourceIo {
	let reads = 0;
	return {
		...nodeDraftSourceIo,
		openDirectory: async (path) => {
			reads += 1;
			if (reads === 2) {
				await writeFile(entry, "external edit");
			}
			return nodeDraftSourceIo.openDirectory(path);
		},
	};
}

function maximumSizeAt(entry: string): DraftSourceIo {
	return {
		...nodeDraftSourceIo,
		lstat: async (path) => {
			const stat = await nodeDraftSourceIo.lstat(path);
			return path === entry ? Object.assign(stat, { size: Number.MAX_SAFE_INTEGER }) : stat;
		},
	};
}

async function oneByteFiles(directory: string, count: number): Promise<DraftSourceIo> {
	const folder = await nodeDraftSourceIo.lstat(directory);
	const file = Object.assign(await nodeDraftSourceIo.lstat(join(directory, "index.html")), { size: 1 });
	const names = Array.from({ length: count }, (_, index) => Buffer.from(index === 0 ? "index.html" : String(index)));
	return {
		...nodeDraftSourceIo,
		lstat: (path) => {
			if (basename(path) === "drafts") {
				return nodeDraftSourceIo.lstat(path);
			}
			return Promise.resolve(basename(path) === "files" ? folder : file);
		},
		openDirectory: () => {
			const entries = names.values();
			return Promise.resolve({ readName: () => Promise.resolve(entries.next().value), close: () => Promise.resolve() });
		},
	};
}

function removeBeforeAcquisition(locks: KernelLockProvider, path: string): KernelLockProvider {
	return {
		probe: (candidate) => locks.probe(candidate),
		acquire: async (candidate, options) => {
			if (candidate === path) {
				await rm(path);
			}
			return locks.acquire(candidate, options);
		},
	};
}

describe("checked draft payload usage", () => {
	it("counts sparse logical bytes beyond the publication budget without opening the payload", async () => {
		await withDraft(async (root, draft) => {
			const bytes = root.fileLimits.versionBytes + 1;
			await truncate(join(draft.directory, "index.html"), bytes);
			const sourceIo = {
				...nodeDraftSourceIo,
				openRead: () => Promise.reject(new Error("Usage must not open editable files")),
			};
			const drafts = new Drafts(root, { sourceIo });
			await expect(root.run((scope) => drafts.payloadUsage(includeAll, scope))).resolves.toStrictEqual({
				draftCount: 1,
				checkedDraftPayloadBytes: bytes,
			});
		});
	});

	it("rejects detected size changes between metadata passes", async () => {
		await withDraft(async (root, draft) => {
			const sourceIo = changeOnSecondPass(join(draft.directory, "index.html"));
			await expect(
				root.run((scope) => new Drafts(root, { sourceIo }).payloadUsage(includeAll, scope)),
			).rejects.toBeInstanceOf(DraftSourceChangedError);
		});
	});

	it("applies the entry budget to each draft independently", async () => {
		await withDraft(async (root, draft) => {
			const drafts = new Drafts(root);
			await root.run((scope) => drafts.create({ owner: draftOwner, format: "html" }, scope));
			await root.run((scope) => drafts.create({ owner: draftOwner, format: "html" }, scope));
			const sourceIo = await oneByteFiles(draft.directory, 3000);
			const measured = new Drafts(root, { sourceIo });
			await expect(root.run((scope) => measured.payloadUsage(includeAll, scope))).resolves.toStrictEqual({
				draftCount: 3,
				checkedDraftPayloadBytes: 9000,
			});
		});
	});

	it("does not present a partial total when an editable tree exceeds its entry bound", async () => {
		await withDraft(async (root, draft) => {
			await mkdir(join(draft.directory, "empty"));
			const drafts = new Drafts(root, { directoryLimits: { entries: 1, depth: 32 } });
			await expect(root.run((scope) => drafts.payloadUsage(includeAll, scope))).rejects.toBeInstanceOf(
				DraftDirectoryLimitError,
			);
		});
	});

	it("rejects an unsafe in-scope payload but does not walk out-of-scope payloads", async () => {
		await withDraft(async (root, draft) => {
			await symlink("index.html", join(draft.directory, "alias.html"));
			const drafts = new Drafts(root);
			await expect(root.run((scope) => drafts.payloadUsage(() => false, scope))).resolves.toStrictEqual({
				draftCount: 0,
				checkedDraftPayloadBytes: 0,
			});
			await expect(root.run((scope) => drafts.payloadUsage(includeAll, scope))).rejects.toBeInstanceOf(
				UnsafeStoreEntryError,
			);
		});
	});

	it("rejects an unsafe integer total rather than rounding", async () => {
		await withDraft(async (root, draft) => {
			const entry = join(draft.directory, "index.html");
			await writeFile(join(draft.directory, "other"), "1");
			const sourceIo = maximumSizeAt(entry);
			await expect(
				root.run((scope) => new Drafts(root, { sourceIo }).payloadUsage(includeAll, scope)),
			).rejects.toBeInstanceOf(StorageRecordError);
		});
	});

	it("does not create or replace a missing draft lock, even after preflight", async () => {
		await withDraft(async (root, draft) => {
			const name = `draft-${draft.id}.lock`;
			const path = join(root.paths.locks, name);
			const locks = removeBeforeAcquisition(root.locks, path);
			const scanner = await StoreRoot.open(root.path, { locks });
			try {
				const drafts = new Drafts(scanner);
				const usage = () => scanner.run((scope) => drafts.payloadUsage(includeAll, scope));
				await expect(usage()).rejects.toBeInstanceOf(StorageIoError);
				await expect(usage()).rejects.toBeInstanceOf(StorageRecordError);
				await expect(readdir(root.paths.locks)).resolves.not.toContain(name);
			} finally {
				await scanner.close();
			}
		});
	});
});
