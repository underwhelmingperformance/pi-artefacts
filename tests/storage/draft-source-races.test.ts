import type { Stats } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { DraftSourceChangedError } from "../../src/domain/draft.ts";
import { nodeDraftSourceIo } from "../../src/storage/draft-source.ts";
import type { DraftSourceIo } from "../../src/storage/draft-source.ts";
import { Drafts } from "../../src/storage/drafts.ts";
import { errorCause, LeaseClosedError, StorageIoError } from "../../src/storage/errors.ts";
import { draftAccess, withDraft } from "./draft-fixtures.ts";

function coarse(stat: Readonly<Stats>): Stats {
	return Object.assign(stat, { mtimeMs: 0, ctimeMs: 0 });
}

async function coarseHandle(path: string): Promise<FileHandle> {
	const handle = await nodeDraftSourceIo.openRead(path);
	const stat = handle.stat.bind(handle);
	vi.spyOn(handle, "stat").mockImplementation(async () => coarse(await stat()));
	return handle;
}

async function aggregateOutcome(
	pending: Promise<unknown>,
): Promise<{ readonly error: AggregateError; readonly primary: unknown; readonly secondary: unknown }> {
	try {
		await pending;
	} catch (error) {
		if (error instanceof AggregateError && error.cause instanceof StorageIoError) {
			return { error, primary: error.cause.cause, secondary: error.errors[1] };
		}
		throw error;
	}
	throw new Error("Expected an aggregate I/O failure");
}

function failingIo(
	kind: "file" | "directory",
	primary: Readonly<Error>,
	secondary: Readonly<Error>,
	closed: () => void,
): DraftSourceIo {
	if (kind === "directory") {
		return {
			...nodeDraftSourceIo,
			openDirectory: () =>
				Promise.resolve({
					readName: () => Promise.reject(primary),
					close: () => {
						closed();
						return Promise.reject(secondary);
					},
				}),
		};
	}
	return {
		...nodeDraftSourceIo,
		openRead: async (path) => {
			const handle = await nodeDraftSourceIo.openRead(path);
			const close = handle.close.bind(handle);
			vi.spyOn(handle, "stat").mockRejectedValue(primary);
			vi.spyOn(handle, "close").mockImplementation(async () => {
				await close();
				closed();
				throw errorCause(secondary);
			});
			return handle;
		},
	};
}

function betweenInventories(action: () => Promise<void>): DraftSourceIo {
	let passes = 0;
	return {
		...nodeDraftSourceIo,
		lstat: async (path) => coarse(await nodeDraftSourceIo.lstat(path)),
		openRead: coarseHandle,
		openDirectory: async (path) => {
			passes += 1;
			if (passes === 2) {
				await action();
			}
			return nodeDraftSourceIo.openDirectory(path);
		},
	};
}

describe("editable draft inventory races and resource settlement", () => {
	it.each(["write", "rename"] as const)(
		"rejects a same-size %s between inventories even with coarse timestamps",
		async (kind) => {
			await withDraft(async (root, draft) => {
				const entry = join(draft.directory, "index.html");
				await writeFile(entry, "AAAA");
				const actions = {
					write: () => writeFile(entry, "BBBB"),
					rename: () => rename(entry, join(draft.directory, "renamed.html")),
				};
				const sourceIo = betweenInventories(actions[kind]);
				await expect(
					root.run((scope) => new Drafts(root, { sourceIo }).collect(draftAccess, scope)),
				).rejects.toBeInstanceOf(DraftSourceChangedError);
			});
		},
	);

	it("rejects a file size change after inventory but before reading, and closes the descriptor", async () => {
		await withDraft(async (root, draft) => {
			const path = join(draft.directory, "index.html");
			await writeFile(path, "AAAA");
			const handles: FileHandle[] = [];
			const sourceIo = {
				...nodeDraftSourceIo,
				openRead: async (entry: string) => {
					const handle = await nodeDraftSourceIo.openRead(entry);
					handles.push(handle);
					await writeFile(entry, "BBBBB");
					return handle;
				},
			};
			await expect(
				root.run((scope) => new Drafts(root, { sourceIo }).collect(draftAccess, scope)),
			).rejects.toBeInstanceOf(DraftSourceChangedError);
			expect(handles.map((handle) => handle.fd)).toStrictEqual([-1]);
		});
	});

	it("rejects an envelope replaced during a read and closes the original descriptor", async () => {
		await withDraft(async (root, draft) => {
			const handles: FileHandle[] = [];
			const sourceIo = {
				...nodeDraftSourceIo,
				openRead: async (path: string) => {
					const handle = await nodeDraftSourceIo.openRead(path);
					handles.push(handle);
					await rename(draft.directory, join(root.paths.temporary, "original"));
					await mkdir(draft.directory, { mode: 0o700 });
					return handle;
				},
			};
			await expect(
				root.run((scope) => new Drafts(root, { sourceIo }).collect(draftAccess, scope)),
			).rejects.toBeInstanceOf(DraftSourceChangedError);
			expect(handles.map((handle) => handle.fd)).toStrictEqual([-1]);
		});
	});

	it.each(["file", "directory"] as const)(
		"preserves primary/secondary Error identities and closes the %s resource",
		async (kind) => {
			await withDraft(async (root, draft) => {
				await writeFile(join(draft.directory, "index.html"), "read me");
				const primary = new Error("Read failed");
				const secondary = new Error("Close failed");
				let closes = 0;
				const sourceIo = failingIo(kind, primary, secondary, () => {
					closes += 1;
				});
				const outcome = await aggregateOutcome(
					root.run((scope) => new Drafts(root, { sourceIo }).collect(draftAccess, scope)),
				);
				expect({ closes, count: outcome.error.errors.length }).toStrictEqual({ closes: 1, count: 2 });
				expect(outcome.primary).toBe(primary);
				expect(outcome.secondary).toBe(secondary);
			});
		},
	);

	it("bounds simultaneous source descriptors independently of the number of directories", async () => {
		await withDraft(async (root, draft) => {
			await Promise.all(Array.from({ length: 20 }, (_value, index) => mkdir(join(draft.directory, `empty-${index}`))));
			let active = 0;
			let maximum = 0;
			let opens = 0;
			const activeHandles = new Set<FileHandle>();
			const entered = () => {
				active += 1;
				opens += 1;
				maximum = Math.max(maximum, active);
			};
			const sourceIo: DraftSourceIo = {
				...nodeDraftSourceIo,
				openDirectory: async (path) => {
					const reader = await nodeDraftSourceIo.openDirectory(path);
					entered();
					return {
						readName: reader.readName,
						close: async () => {
							await reader.close();
							active -= 1;
						},
					};
				},
				openRead: async (path) => {
					const handle = await nodeDraftSourceIo.openRead(path);
					activeHandles.add(handle);
					entered();
					const close = handle.close.bind(handle);
					vi.spyOn(handle, "close").mockImplementation(async () => {
						await close();
						active -= Number(activeHandles.delete(handle));
					});
					return handle;
				},
			};
			await root.run((scope) => new Drafts(root, { sourceIo }).collect(draftAccess, scope));
			expect({ active, maximum, opens }).toStrictEqual({ active: 0, maximum: 1, opens: 44 });
		});
	});

	it("joins collection and native draft locking to runtime closure", async () => {
		await withDraft(async (root) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const sourceIo = {
				...nodeDraftSourceIo,
				openRead: async (path: string) => {
					const handle = await nodeDraftSourceIo.openRead(path);
					entered.resolve();
					await release.promise;
					return handle;
				},
			};
			const pending = root.run((scope) => new Drafts(root, { sourceIo }).collect(draftAccess, scope));
			void Promise.allSettled([pending]);
			await entered.promise;
			let closed = false;
			const closing = root.close().finally(() => {
				closed = true;
			});
			await expect(root.run(() => Promise.resolve())).rejects.toBeInstanceOf(LeaseClosedError);
			expect(closed).toBe(false);
			release.resolve();
			await pending;
			await closing;
			expect(closed).toBe(true);
		});
	});
});
