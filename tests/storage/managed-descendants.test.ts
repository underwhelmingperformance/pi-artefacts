import { strict as assert } from "node:assert";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { StorageRecordError, UnsafeStoreEntryError } from "../../src/domain/storage-errors.ts";
import { errorCause, StorageIoError } from "../../src/storage/errors.ts";
import type { ManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import {
	ManagedDirectory,
	ManagedEntryLimitError,
	nodeManagedDirectoryIo as nodeIo,
} from "../../src/storage/managed-descendants.ts";

async function withManagedPath(test: (path: string) => Promise<void>): Promise<void> {
	const path = await mkdtemp(join(tmpdir(), "artefacts-directory-"));
	const managedPath = join(path, "managed");
	try {
		await mkdir(managedPath, { mode: 0o700 });
		await test(managedPath);
	} finally {
		await rm(path, { recursive: true, force: true });
	}
}

async function withFailingClose(
	test: (directory: ManagedDirectory, closed: () => boolean, closeError: Readonly<Error>) => Promise<void>,
	readError?: Readonly<Error>,
): Promise<void> {
	await withManagedPath(async (managedPath) => {
		await Promise.all([writeFile(join(managedPath, "one"), ""), writeFile(join(managedPath, "two"), "")]);
		const closeError = new Error("directory close sentinel");
		let closed = false;
		const opened: { read: (() => Promise<unknown>) | undefined } = { read: undefined };
		const io: ManagedDirectoryIo = {
			...nodeIo,
			opendir: async (path, options) => {
				const directory = await nodeIo.opendir(path, options);
				opened.read = directory.read.bind(directory);
				return {
					read: () => (readError ? Promise.reject(readError) : directory.read()),
					close: async () => {
						await directory.close();
						closed = true;
						throw closeError;
					},
				};
			},
		};
		await test(await ManagedDirectory.admit(managedPath, io), () => closed, closeError);
		expect(opened.read).toBeDefined();
		await expect(opened.read?.()).rejects.toMatchObject({ code: "ERR_DIR_CLOSED" });
	});
}

function expectFailures(error: unknown, primary: Readonly<Error>, path: string, closeError: Readonly<Error>): void {
	expect(error).toStrictEqual(
		new AggregateError(
			[primary, new StorageIoError(path, closeError)],
			"Managed directory inspection and close failed",
			{ cause: primary },
		),
	);
	if (!(error instanceof AggregateError)) {
		throw new Error("Expected directory failure aggregation");
	}
	expect(error.errors).toStrictEqual([primary, new StorageIoError(path, closeError)]);
	expect(error.errors[0]).toBe(primary);
	const release: unknown = error.errors[1];
	if (!(release instanceof StorageIoError)) {
		throw new Error("Expected typed directory close failure");
	}
	expect(release.cause).toBe(closeError);
	expect(error.cause).toBe(primary);
}

function expectIoCause(failure: unknown, cause: Readonly<Error>): void {
	if (!(failure instanceof StorageIoError)) {
		throw new Error("Expected typed directory IO failure");
	}
	expect(failure.cause).toBe(cause);
}

function expectReadFailures(
	failure: unknown,
	path: string,
	readError: Readonly<Error>,
	closeError: Readonly<Error>,
): void {
	if (!(failure instanceof AggregateError)) {
		throw new Error("Expected read failure aggregation");
	}
	const primary: unknown = failure.errors[0];
	expect(primary).toStrictEqual(new StorageIoError(path, readError));
	if (!(primary instanceof StorageIoError)) {
		throw new Error("Expected typed directory read failure");
	}
	expect(primary.cause).toBe(readError);
	expectFailures(failure, primary, path, closeError);
}

function expectLimitFailures(failure: unknown, path: string, closeError: Readonly<Error>): void {
	expect(failure).toBeInstanceOf(AggregateError);
	if (!(failure instanceof AggregateError)) {
		throw new Error("Expected entry limit failure aggregation");
	}
	const primary: unknown = failure.errors[0];
	expect(primary).toStrictEqual(new ManagedEntryLimitError(path));
	if (!(primary instanceof ManagedEntryLimitError)) {
		throw new Error("Expected entry limit failure");
	}
	expectFailures(failure, primary, path, closeError);
}

function failInspection(failure: Readonly<Error>): never {
	throw errorCause(failure);
}

async function failInspectionAsync(failure: Readonly<Error>): Promise<never> {
	await Promise.resolve();
	throw errorCause(failure);
}

const failureModes = [
	{ kind: "synchronous", fail: failInspection },
	{ kind: "asynchronous", fail: failInspectionAsync },
] as const;

const metadataOperations = [
	"admission",
	"verification",
	"child admission",
	"child verification",
	"child ancestor verification",
	"file admission",
	"file verification",
	"descendant file verification",
	"descendant file ancestor verification",
] as const;

async function expectMetadataIsolation(operation: (typeof metadataOperations)[number]): Promise<void> {
	await withManagedPath(async (path) => {
		const childPath = join(path, "child");
		await mkdir(childPath, { mode: 0o700 });
		await Promise.all([
			writeFile(join(path, "record"), "", { mode: 0o600 }),
			writeFile(join(childPath, "record"), "", { mode: 0o600 }),
		]);
		const sentinel = new Error("metadata sentinel");
		const fault: { path: string | undefined } = { path: undefined };
		const io: ManagedDirectoryIo = {
			...nodeIo,
			lstat: (entryPath) => (entryPath === fault.path ? Promise.reject(sentinel) : nodeIo.lstat(entryPath)),
		};
		const directory = await ManagedDirectory.admit(path, io);
		const child = await directory.child("child");
		const file = await directory.file("record");
		const descendantFile = await child.file("record");
		if (!file || !descendantFile) {
			throw new Error("Expected managed file verifiers");
		}
		const cases = {
			admission: { path, run: () => ManagedDirectory.admit(path, io) },
			verification: { path, run: () => directory.verify() },
			"child admission": { path: childPath, run: () => directory.child("child") },
			"child verification": { path: childPath, run: () => child.verify() },
			"child ancestor verification": { path, run: () => child.verify() },
			"file admission": { path: join(path, "record"), run: () => directory.file("record") },
			"file verification": { path: join(path, "record"), run: file },
			"descendant file verification": { path: join(childPath, "record"), run: descendantFile },
			"descendant file ancestor verification": { path, run: descendantFile },
		};
		const scenario = cases[operation];
		fault.path = scenario.path;
		await expect(scenario.run()).rejects.toStrictEqual(new StorageIoError(scenario.path, sentinel));
		const independent = await ManagedDirectory.admit(path);
		await expect(independent.verify()).resolves.toBeUndefined();
		const independentChild = await independent.child("child");
		const independentFile = await independentChild.file("record");
		if (!independentFile) {
			throw new Error("Expected independent file verifier");
		}
		await expect(independentFile()).resolves.toBeUndefined();
	});
}

async function expectOperationIsolation(operation: "mkdir" | "opendir"): Promise<void> {
	await withManagedPath(async (path) => {
		const sentinel = new Error(`${operation} sentinel`);
		const io: ManagedDirectoryIo = {
			...nodeIo,
			[operation]: () => Promise.reject(sentinel),
		};
		const directory = await ManagedDirectory.admit(path, io);
		const affectedPath = operation === "mkdir" ? join(path, "child") : path;
		const result = operation === "mkdir" ? directory.child("child", true) : directory.names(1);
		await expect(result).rejects.toStrictEqual(new StorageIoError(affectedPath, sentinel));
		const independent = await ManagedDirectory.admit(path);
		await expect(independent.names(1)).resolves.toStrictEqual([]);
		const child = await independent.child("child", true);
		await expect(child.names(1)).resolves.toStrictEqual([]);
		const metadata = await lstat(child.path);
		const existingChild = await independent.child("child", true);
		const missingFile = await child.file("missing");
		expect({ mode: metadata.mode & 0o777, existingPath: existingChild.path, missingFile }).toStrictEqual({
			mode: 0o700,
			existingPath: child.path,
			missingFile: undefined,
		});
	});
}

async function withControlledHandle(
	failures: { readonly read?: () => Promise<never>; readonly close?: () => Promise<never> },
	test: (directory: ManagedDirectory, closes: () => number) => Promise<void>,
): Promise<void> {
	await withManagedPath(async (path) => {
		const entries = [{ name: "controlled entry" }];
		let closes = 0;
		const io: ManagedDirectoryIo = {
			...nodeIo,
			opendir: () =>
				Promise.resolve({
					read: () => failures.read?.() ?? Promise.resolve(entries.shift()),
					close: () => {
						closes += 1;
						return failures.close?.() ?? Promise.resolve();
					},
				}),
		};
		await test(await ManagedDirectory.admit(path, io), () => closes);
	});
}

function withWideInode(file: string, inode: bigint): ManagedDirectoryIo {
	return {
		...nodeIo,
		lstat: async (entry) => {
			const stat = await nodeIo.lstat(entry);
			return entry === file ? Object.assign(stat, { ino: inode }) : stat;
		},
	};
}

describe("managed directory instance IO", () => {
	it("compares descriptor and pathname identities without rounding wide inodes", async () => {
		await withManagedPath(async (path) => {
			const file = join(path, "record");
			await writeFile(file, "", { mode: 0o600 });
			const inode = 9_007_199_254_740_993n;
			const directory = await ManagedDirectory.admit(path, withWideInode(file, inode));
			const verify = await directory.file("record");
			const stat = await nodeIo.lstat(file);
			assert.ok(verify);
			const device = String(stat.dev);
			await expect(verify({ device, inode: String(inode) })).resolves.toBeUndefined();
			await expect(verify({ device, inode: "9007199254740992" })).rejects.toStrictEqual(
				new UnsafeStoreEntryError(file),
			);
		});
	});

	it.each(metadataOperations)("retains isolated metadata IO for %s", expectMetadataIsolation);

	it.each(["mkdir", "opendir"] as const)("isolates a supplied %s failure", expectOperationIsolation);

	it.each(failureModes)("wraps a $kind directory open failure", async ({ fail }) => {
		await withManagedPath(async (path) => {
			const sentinel = new Error("directory open sentinel");
			const io: ManagedDirectoryIo = { ...nodeIo, opendir: () => fail(sentinel) };
			const directory = await ManagedDirectory.admit(path, io);
			const failure: unknown = await directory.names(1).catch((error: unknown) => error);
			expect(failure).toStrictEqual(new StorageIoError(path, sentinel));
			expectIoCause(failure, sentinel);
		});
	});

	it("normalises host directory exhaustion", async () => {
		await withManagedPath(async (path) => {
			const handle = await nodeIo.opendir(path, { bufferSize: 32 });
			try {
				await expect(handle.read()).resolves.toBeUndefined();
			} finally {
				await handle.close();
			}
		});
	});

	it("collects controlled entries and closes the handle once", async () => {
		await withControlledHandle({}, async (directory, closes) => {
			await expect(directory.names(1)).resolves.toStrictEqual(["controlled entry"]);
			expect(closes()).toBe(1);
		});
	});

	it.each(
		failureModes.flatMap(({ kind, fail }) =>
			(["read", "close"] as const).map((operation) => ({ kind, fail, operation })),
		),
	)("closes a controlled handle once after a $kind $operation failure", async ({ operation, fail }) => {
		const sentinel = new Error(`controlled ${operation} sentinel`);
		await withControlledHandle({ [operation]: () => fail(sentinel) }, async (directory, closes) => {
			const failure: unknown = await directory.names(1).catch((error: unknown) => error);
			expect(failure).toStrictEqual(new StorageIoError(directory.path, sentinel));
			expectIoCause(failure, sentinel);
			expect(closes()).toBe(1);
		});
	});

	it.each(failureModes)("preserves a $kind read failure and awaits the failing close once", async ({ fail }) => {
		const readError = new Error("controlled read sentinel");
		const closeError = new Error("controlled close sentinel");
		const closing = Promise.withResolvers<void>();
		const finishClose = Promise.withResolvers<void>();
		const failures = {
			read: () => fail(readError),
			close: async () => {
				closing.resolve();
				await finishClose.promise;
				throw closeError;
			},
		};
		await withControlledHandle(failures, async (directory, closes) => {
			let settled = false;
			const result = directory
				.names(1)
				.catch((error: unknown) => error)
				.finally(() => {
					settled = true;
				});
			await closing.promise;
			const beforeClose = { closes: closes(), settled };
			finishClose.resolve();
			const failure: unknown = await result;
			expect(beforeClose).toStrictEqual({ closes: 1, settled: false });
			expectReadFailures(failure, directory.path, readError, closeError);
			expect({ closes: closes(), settled }).toStrictEqual({ closes: 1, settled: true });
		});
	});
});

function pauseDirectoryEnumeration(phase: string) {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const actions: string[] = [];
	let admitted = false;
	let closed = false;
	const observe = async (at: string) => {
		if (admitted) {
			actions.push(at);
			if (phase === at) {
				paused.resolve();
				await resume.promise;
			}
		}
	};
	const io: ManagedDirectoryIo = {
		...nodeIo,
		lstat: async (entry) => {
			const info = await nodeIo.lstat(entry);
			await observe(closed ? "final verification" : "verification");
			return info;
		},
		opendir: async (entry, options) => {
			const handle = await nodeIo.opendir(entry, options);
			await observe("opendir");
			return {
				read: async () => {
					const result = await handle.read();
					await observe(result ? "read" : "eof");
					return result;
				},
				close: async () => {
					await observe("close");
					await handle.close();
					closed = true;
					actions.push("closed");
				},
			};
		},
	};
	return {
		admit: async (path: string) => {
			const directory = await ManagedDirectory.admit(path, io);
			admitted = true;
			return directory;
		},
		actions,
		paused: paused.promise,
		resume: resume.resolve,
	};
}

describe("managed directory release", () => {
	it.each([
		{ phase: "verification", actions: ["verification"] },
		{ phase: "opendir", actions: ["verification", "opendir", "close", "closed"] },
		{ phase: "read", actions: ["verification", "opendir", "read", "close", "closed"] },
		{ phase: "eof", actions: ["verification", "opendir", "read", "inspect:entry", "eof", "close", "closed"] },
		{ phase: "close", actions: ["verification", "opendir", "read", "inspect:entry", "eof", "close", "closed"] },
		{
			phase: "final verification",
			actions: ["verification", "opendir", "read", "inspect:entry", "eof", "close", "closed", "final verification"],
		},
	])("rejects after draining $phase without starting further I/O except close", async ({ phase, actions }) => {
		await withManagedPath(async (path) => {
			await writeFile(join(path, "entry"), "");
			const controller = new AbortController();
			const cancellation = new Error(`Cancelled during directory ${phase}`);
			const fixture = pauseDirectoryEnumeration(phase);
			const directory = await fixture.admit(path);
			const outcome = Promise.allSettled([
				directory.inspectEntries(
					1,
					(name) => {
						fixture.actions.push(`inspect:${name}`);
					},
					() => {
						controller.signal.throwIfAborted();
					},
				),
			]);
			try {
				await expect(Promise.race([fixture.paused.then(() => "paused"), outcome])).resolves.toBe("paused");
				controller.abort(cancellation);
			} finally {
				fixture.resume();
				await outcome;
			}
			expect({ result: await outcome, actions: fixture.actions }).toStrictEqual({
				result: [{ status: "rejected", reason: cancellation }],
				actions,
			});
		});
	});

	it("rejects instead of returning collected names when only close fails", async () => {
		await withFailingClose(async (directory, closed, closeError) => {
			await expect(directory.names(2)).rejects.toStrictEqual(new StorageIoError(directory.path, closeError));
			expect(closed()).toBe(true);
		});
	});

	it("preserves a native read failure and a failing close", async () => {
		const readError = new Error("directory read sentinel");
		await withFailingClose(async (directory, closed, closeError) => {
			const failure: unknown = await directory.names(2).catch((error: unknown) => error);
			expectReadFailures(failure, directory.path, readError, closeError);
			expect(closed()).toBe(true);
		}, readError);
	});

	it("preserves the entry limit and a failing close after releasing the real directory", async () => {
		await withFailingClose(async (directory, closed, closeError) => {
			const failure: unknown = await directory.names(1).catch((error: unknown) => error);
			expectLimitFailures(failure, directory.path, closeError);
			expect(closed()).toBe(true);
		});
	});

	it.each([
		{ kind: "synchronous", inspect: failInspection },
		{ kind: "asynchronous", inspect: failInspectionAsync },
	])("preserves a $kind record inspection failure and a failing close", async ({ inspect }) => {
		await withFailingClose(async (directory, closed, closeError) => {
			const primary = new StorageRecordError("allocation entry", new Error("invalid record sentinel"));
			const failure: unknown = await directory
				.inspectEntries(2, () => inspect(primary))
				.catch((error: unknown) => error);
			expectFailures(failure, primary, directory.path, closeError);
			expect(closed()).toBe(true);
		});
	});
});
