import { constants } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CheckedJsonRecordReader } from "../../src/storage/checked-json-record.ts";
import type { CheckedRecordMetadataIo } from "../../src/storage/checked-json-record.ts";
import { LockCancelledError } from "../../src/storage/errors.ts";
import { ManagedDirectory, nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import type { ManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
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

function pausedSnapshot(phase: "open" | "stat" | "read", target: number) {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<number>();
	const finishClose = Promise.withResolvers<void>();
	let opens = 0;
	let stats = 0;
	const handles: FileHandle[] = [];
	const positions: number[] = [];
	const pause = async (at: typeof phase) => {
		if (at === phase) {
			paused.resolve();
			await resume.promise;
		}
	};
	const io: TreeReadIo = {
		openRead: async (path) => {
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			if (++opens !== target) {
				return handle;
			}
			handles.push(handle);
			const read = handle.read.bind(handle);
			const close = handle.close.bind(handle);
			Object.assign(handle, {
				read: async (buffer: Readonly<Uint8Array>, offset: number, length: number, position: number) => {
					positions.push(position);
					const chunk = await read(buffer, offset, length, position);
					await pause("read");
					return chunk;
				},
				close: async () => {
					closing.resolve(handle.fd);
					await finishClose.promise;
					await close();
				},
			});
			await pause("open");
			return handle;
		},
	};
	const metadata: CheckedRecordMetadataIo = {
		lstat,
		stat: async (handle) => {
			const result = await handle.stat();
			if (handle === handles[0]) {
				stats += 1;
				await pause("stat");
			}
			return result;
		},
	};
	return {
		reader: new CheckedJsonRecordReader(policy, io, metadata),
		paused: paused.promise,
		closing: closing.promise,
		resume: resume.resolve,
		finishClose: finishClose.resolve,
		observed: () => ({ positions, stats, descriptor: handles[0]?.fd }),
	};
}

describe("checked JSON record cancellation", () => {
	describe.each([
		{ stage: "snapshot", target: 1 },
		{ stage: "verification", target: 2 },
	])("$stage", ({ target }) => {
		it.each([
			{ phase: "open", stats: 0, positions: [] },
			{ phase: "stat", stats: 1, positions: [] },
			{ phase: "read", stats: 1, positions: [0] },
		] as const)(
			"starts no further native I/O except close when cancelled during $phase",
			async ({ phase, stats, positions }) => {
				await withBundleStore(async (root) => {
					const name = "record.json";
					const path = join(root.paths.temporary, name);
					await writeFile(path, '{"value":1}', { mode: 0o600 });
					const directory = await ManagedDirectory.admit(root.paths.temporary);
					const fixture = pausedSnapshot(phase, target);
					const controller = new AbortController();
					const pending = fixture.reader
						.read(directory, name, { signal: controller.signal })
						.then((record) => record.verify());
					const outcome = Promise.allSettled([pending]);
					try {
						await expect(Promise.race([fixture.paused.then(() => "paused"), outcome])).resolves.toBe("paused");
						controller.abort();
						fixture.resume();
						await expect(Promise.race([fixture.closing, outcome])).resolves.toBeGreaterThanOrEqual(0);
					} finally {
						fixture.resume();
						fixture.finishClose();
						await outcome;
					}
					expect({ result: await outcome, ...fixture.observed() }).toStrictEqual({
						result: [{ status: "rejected", reason: new LockCancelledError(path) }],
						stats,
						positions,
						descriptor: -1,
					});
				});
			},
		);
	});
});

function pausedIdentity(phase: string, target: number, directoryPath: string) {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let closes = 0;
	let admitted = false;
	const handles: FileHandle[] = [];
	const actions: string[] = [];
	const observe = async (at: string) => {
		if (admitted && closes === target) {
			actions.push(at);
			if (at === phase) {
				paused.resolve();
				await resume.promise;
			}
		}
	};
	const io: TreeReadIo = {
		openRead: async (path) => {
			await observe("open");
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			handles.push(handle);
			const close = handle.close.bind(handle);
			Object.assign(handle, {
				close: async () => {
					closes += 1;
					await observe("close");
					await close();
					await observe("closed");
				},
			});
			return handle;
		},
	};
	const directoryIo: ManagedDirectoryIo = {
		...nodeManagedDirectoryIo,
		lstat: async (path) => {
			const info = await nodeManagedDirectoryIo.lstat(path);
			await observe(path === directoryPath ? "directory" : "entry");
			return info;
		},
	};
	const metadata: CheckedRecordMetadataIo = {
		lstat: async (path) => {
			const info = await lstat(path);
			await observe("pathname");
			return info;
		},
		stat: (handle) => handle.stat(),
	};
	return {
		reader: new CheckedJsonRecordReader(policy, io, metadata),
		admit: async () => {
			const directory = await ManagedDirectory.admit(directoryPath, directoryIo);
			admitted = true;
			return directory;
		},
		paused: paused.promise,
		resume: resume.resolve,
		observed: () => ({ actions, descriptors: handles.map((handle) => handle.fd) }),
	};
}

const identityMetadataHandoffs = [
	{ phase: "directory", actions: ["directory"] },
	{ phase: "entry", actions: ["directory", "entry"] },
	{ phase: "pathname", actions: ["directory", "entry", "pathname"] },
];
const postCloseHandoffs = [{ phase: "close", actions: [] }, ...identityMetadataHandoffs];

async function abortAfterVerificationIdentity(directory: ManagedDirectory, name: string) {
	const controller = new AbortController();
	const opened: string[] = [];
	let verifying = false;
	let pathnameChecked = false;
	const reader = new CheckedJsonRecordReader(
		policy,
		{
			openRead: (path) => {
				opened.push(path);
				return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			},
		},
		{
			lstat: async (path) => {
				const info = await lstat(path);
				pathnameChecked = verifying;
				return info;
			},
			stat: (handle) => handle.stat(),
		},
	);
	const record = await reader.read(directory, name, {
		signal: controller.signal,
		requireAdmission: () => {
			if (pathnameChecked) {
				pathnameChecked = false;
				queueMicrotask(() => {
					controller.abort();
				});
			}
		},
	});
	verifying = true;
	return { verify: record.verify, opened };
}

describe("checked JSON record identity cancellation", () => {
	it("does not reopen bytes when cancelled after verification identity checks", async () => {
		await withBundleStore(async (root) => {
			const name = "record.json";
			const path = join(root.paths.temporary, name);
			await writeFile(path, '{"value":1}', { mode: 0o600 });
			const directory = await ManagedDirectory.admit(root.paths.temporary);
			const { verify, opened } = await abortAfterVerificationIdentity(directory, name);
			await expect(verify()).rejects.toStrictEqual(new LockCancelledError(path));
			expect(opened).toStrictEqual([path]);
		});
	});

	describe.each([
		{ stage: "initial admission", target: 0, descriptors: [], prior: [], handoffs: identityMetadataHandoffs },
		{ stage: "snapshot", target: 1, descriptors: [-1], prior: ["close", "closed"], handoffs: postCloseHandoffs },
		{
			stage: "verification",
			target: 2,
			descriptors: [-1, -1],
			prior: ["close", "closed"],
			handoffs: postCloseHandoffs,
		},
	])("at $stage", ({ target, descriptors, prior, handoffs }) => {
		it.each(handoffs)("does not start further I/O after cancellation during $phase", async ({ phase, actions }) => {
			await withBundleStore(async (root) => {
				const name = "record.json";
				const path = join(root.paths.temporary, name);
				await writeFile(path, '{"value":1}', { mode: 0o600 });
				const fixture = pausedIdentity(phase, target, root.paths.temporary);
				const directory = await fixture.admit();
				const controller = new AbortController();
				const outcome = Promise.allSettled([
					fixture.reader.read(directory, name, { signal: controller.signal }).then((record) => record.verify()),
				]);
				try {
					await expect(Promise.race([fixture.paused.then(() => "paused"), outcome])).resolves.toBe("paused");
					controller.abort();
				} finally {
					fixture.resume();
					await outcome;
				}
				expect({ result: await outcome, ...fixture.observed() }).toStrictEqual({
					result: [{ status: "rejected", reason: new LockCancelledError(path) }],
					actions: [...prior, ...actions],
					descriptors,
				});
			});
		});
	});
});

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
