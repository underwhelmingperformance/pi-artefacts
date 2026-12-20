import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFile,
	copyFile,
	link,
	lstat,
	mkdtemp,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import type { ReviewAncestryPoint } from "../../src/domain/exact-review-draft.ts";
import { LinuxSavedPointStatx } from "../../src/pi/linux-saved-point-stat.ts";
import { nodePiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import type { PiSavedPointDescriptor, PiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import { observePiSavedPoint, PiSavedPointCache, pinPiSavedPointFile } from "../../src/pi/saved-point.ts";
import type { PiSavedPointError, PiSavedPointEvidence, PiSavedPointManager } from "../../src/pi/saved-point.ts";
import { NativeSyscallError } from "../../src/storage/native-integer.ts";

const directories: string[] = [];
const nativeHost = process.platform === "darwin" || process.platform === "linux";

async function fixture() {
	const directory = await mkdtemp(join(import.meta.dirname, ".saved-point-"));
	directories.push(directory);
	const canonical = await realpath(directory);
	const manager = SessionManager.create(canonical, canonical);
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);
	return {
		directory: canonical,
		manager,
		path,
		flush: () => manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 }),
	};
}

async function observed(manager: PiSavedPointManager) {
	const result = await observePiSavedPoint(() => manager, nodePiSavedPointIo);
	assert.equal(result.status, "observed");
	return result;
}

function failure(kind: PiSavedPointError["kind"]) {
	return { name: "PiSavedPointError", kind };
}

function withDescriptorClose(
	close: (closeDescriptor: PiSavedPointDescriptor["close"]) => Promise<void>,
): PiSavedPointIo {
	return {
		...nodePiSavedPointIo,
		open: async (name) => {
			const descriptor = await nodePiSavedPointIo.open(name);
			return { ...descriptor, close: () => close(descriptor.close) };
		},
	};
}

describe("saved Pi point evidence", () => {
	afterEach(async () => {
		await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
	});

	describe.runIf(nativeHost)("native local files and the released SDK", () => {
		it("hands off only after descriptor close and the final fence, without leaving authority to retain", async () => {
			const { manager, path, flush } = await fixture();
			const leafId = flush();
			const events: string[] = [];
			const retained: PiSavedPointEvidence[] = [];
			const result = await observePiSavedPoint(
				() => manager,
				{
					...withDescriptorClose(async (close) => {
						await close();
						events.push("closed");
					}),
					inspectAtFence: (name) => {
						const named = nodePiSavedPointIo.inspectAtFence(name);
						events.push("checked");
						queueMicrotask(() => {
							events.push("yielded");
						});
						return named;
					},
				},
				{
					atFence: (evidence) => {
						retained.push(evidence);
						events.push("consumed");
					},
				},
			);
			expect(events).toStrictEqual(["closed", "checked", "consumed", "yielded"]);
			await setImmediate();
			const bytes = await readFile(path);
			const { dev, ino, birthtimeNs } = nodePiSavedPointIo.inspectAtFence(path).stat;
			const evidence = {
				status: "observed",
				file: { path, dev: dev.toString(), ino: ino.toString(), birthtimeNs: birthtimeNs.toString() },
				point: {
					sessionId: manager.getSessionId(),
					leafId,
					ancestryDigest: createHash("sha256").update(bytes).digest("hex"),
				},
			};
			expect(retained).toStrictEqual([evidence]);
			expect(structuredClone(result)).toStrictEqual(evidence);
			const serialised = JSON.stringify(retained[0]);
			const decoded: unknown = JSON.parse(serialised);
			expect(decoded).toStrictEqual(evidence);
		});

		it("propagates a synchronous final-use error without reclassifying it as observer I/O", async () => {
			const { manager, flush } = await fixture();
			flush();
			const error = new Error("final use refused");
			await expect(
				observePiSavedPoint(() => manager, nodePiSavedPointIo, {
					atFence: () => {
						throw error;
					},
				}),
			).rejects.toBe(error);
		});

		it("denies refresh after away and back under the original lifecycle admission", async () => {
			const { manager, flush } = await fixture();
			const root = flush();
			const leaf = manager.appendCustomEntry("fixture");
			let epoch = new AbortController();
			const admitted = epoch.signal;
			const enter = (id: string) => {
				epoch.abort();
				epoch = new AbortController();
				manager.branch(id);
			};
			const saved = await observed(manager);
			const closing = Promise.withResolvers<void>();
			const finishClose = Promise.withResolvers<void>();
			const uses: PiSavedPointEvidence[] = [];
			const atFence = (evidence: PiSavedPointEvidence): undefined => {
				uses.push(evidence);
			};
			const pending = observePiSavedPoint(
				() => manager,
				withDescriptorClose(async (close) => {
					closing.resolve();
					await finishClose.promise;
					await close();
				}),
				{ expectedFile: saved.file, signal: admitted, atFence },
			);
			try {
				await Promise.race([closing.promise, pending]);
				enter(root);
				enter(leaf);
			} finally {
				finishClose.resolve();
			}
			await expect(pending).rejects.toMatchObject(failure("cancelled"));
			expect(uses).toStrictEqual([]);
			await expect(
				observePiSavedPoint(() => manager, nodePiSavedPointIo, {
					expectedFile: saved.file,
					signal: admitted,
					atFence,
				}),
			).rejects.toMatchObject(failure("cancelled"));
			await expect(
				observePiSavedPoint(() => manager, nodePiSavedPointIo, {
					expectedFile: saved.file,
					signal: epoch.signal,
					atFence,
				}),
			).resolves.toStrictEqual(saved);
			expect(uses).toStrictEqual([saved]);
		});

		it("does not create buffered custom-only state and proves the exact earlier custom leaf after the first turn", async () => {
			const manifest = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
			assert.ok(manifest !== undefined);
			const sdk: unknown = JSON.parse(await readFile(manifest, "utf8"));
			expect(sdk).toHaveProperty("version", "1.10.0");
			const { manager, path, flush } = await fixture();
			await expect(observePiSavedPoint(() => manager, nodePiSavedPointIo)).resolves.toStrictEqual({
				status: "missing",
				reason: "no-leaf",
			});
			const leafId = manager.appendCustomEntry("fixture", { text: "é 💡" });
			await expect(observePiSavedPoint(() => manager, nodePiSavedPointIo)).resolves.toStrictEqual({
				status: "missing",
				reason: "no-file",
			});
			await expect(lstat(path)).rejects.toHaveProperty("code", "ENOENT");
			flush();
			const bytes = await readFile(path, "utf8");
			const ancestry = `${bytes.split("\n").slice(0, 2).join("\n")}\n`;
			manager.branch(leafId);
			const saved = await observed(manager);
			const { dev, ino, birthtimeNs } = nodePiSavedPointIo.inspectAtFence(path).stat;
			expect({
				file: saved.file,
				point: saved.point,
				bytes: await readFile(path, "utf8"),
			}).toStrictEqual({
				file: { path, dev: dev.toString(), ino: ino.toString(), birthtimeNs: birthtimeNs.toString() },
				point: {
					sessionId: manager.getSessionId(),
					leafId,
					ancestryDigest: createHash("sha256").update(ancestry).digest("hex"),
				},
				bytes,
			});
		});

		it("distinguishes label leaves, ordinary appends, siblings and the exact earlier point without persisting a cursor", async () => {
			const { manager, path, flush } = await fixture();
			const root = flush();
			const label = manager.appendLabelChange(root, "review");
			const saved = await observed(manager);
			expect(saved.point.leafId).toBe(label);
			const descendant = manager.appendCustomEntry("fixture", { draft: false });
			const later = await observed(manager);
			expect({ file: later.file, leaf: later.point.leafId }).toStrictEqual({ file: saved.file, leaf: descendant });
			manager.branch(root);
			// The required SDK argument explicitly clears the label, which serialises without a label value.
			const clearLabel: string | undefined = manager.getLabel(descendant);
			const sibling = manager.appendLabelChange(root, clearLabel);
			const other = await observed(manager);
			expect({ file: other.file, leaf: other.point.leafId }).toStrictEqual({ file: saved.file, leaf: sibling });
			manager.branch(label);
			const freshManager = SessionManager.open(path);
			const fresh = await observed(freshManager);
			expect(fresh.point).toStrictEqual(other.point);
			freshManager.branch(label);
			const returned = await observed(freshManager);
			expect(returned).toStrictEqual(saved);
		});

		it("reproduces only the earlier saved points on the active branch, in root order", async () => {
			const { manager, flush } = await fixture();
			const root = flush();
			const original = await observed(manager);
			manager.appendCustomEntry("sibling");
			manager.branch(root);
			const parent = manager.appendCustomEntry("fixture", { text: "é 💡", count: 1 });
			const earlier = await observed(manager);
			const leaf = manager.appendLabelChange(parent, "Review");
			manager.appendCustomEntry("descendant");
			manager.branch(leaf);
			const entry = manager.getEntry(parent);
			assert.equal(entry?.type, "custom");
			entry.data = { count: 1, text: "é 💡" };

			const cache = new PiSavedPointCache();
			const current = await observePiSavedPoint(() => manager, nodePiSavedPointIo, { cache });
			assert.equal(current.status, "observed");
			const traversals: ReviewAncestryPoint[][] = [];
			const result = await observePiSavedPoint(() => manager, nodePiSavedPointIo, {
				cache,
				atFence: (_evidence, recheck, ancestors) => {
					traversals.push([...ancestors]);
					recheck();
					traversals.push([...ancestors]);
				},
			});
			const expected = [
				{ leafId: root, ancestryDigest: original.point.ancestryDigest },
				{ leafId: parent, ancestryDigest: earlier.point.ancestryDigest },
			];
			expect({ result, traversals }).toStrictEqual({ result: current, traversals: [expected, expected] });
		});

		it("separates a real SDK fork, byte-identical clone and hard-link alias from the source", async () => {
			const { directory, manager, path, flush } = await fixture();
			flush();
			const leaf = manager.appendCustomEntry("fixture", { n: 3 });
			const saved = await observed(manager);
			const clone = join(directory, "clone.jsonl");
			const hardLink = join(directory, "link.jsonl");
			const symbolicLink = join(directory, "alias.jsonl");
			await copyFile(path, clone);
			await link(path, hardLink);
			await symlink(path, symbolicLink);
			const cloned = await observed(SessionManager.open(clone));
			expect({
				point: cloned.point,
				path: cloned.file.path,
				sameInode: cloned.file.ino === saved.file.ino,
			}).toStrictEqual({ point: saved.point, path: clone, sameInode: false });
			const linked = await observed(SessionManager.open(hardLink));
			expect({ point: linked.point, file: linked.file }).toStrictEqual({
				point: saved.point,
				file: { ...saved.file, path: hardLink },
			});
			const aliased = SessionManager.open(symbolicLink);
			await expect(observePiSavedPoint(() => aliased, nodePiSavedPointIo)).rejects.toMatchObject(
				failure("unsafe-path"),
			);
			const forking = SessionManager.open(path, directory);
			const oldIds = forking.getBranch().map((entry) => entry.id);
			const forkPath = forking.createBranchedSession(leaf);
			assert.ok(forkPath !== undefined);
			expect(dirname(forkPath)).toBe(directory);
			const fork = await observed(forking);
			expect({
				ids: forking.getBranch().map((entry) => entry.id),
				leaf: fork.point.leafId,
				sameSession: fork.point.sessionId === saved.point.sessionId,
				path: fork.file.path,
			}).toStrictEqual({ ids: oldIds, leaf, sameSession: false, path: forkPath });
		});

		it("denies a byte-identical atomic replacement at the original name, even with the same live manager", async () => {
			const { directory, manager, path, flush } = await fixture();
			flush();
			const replacementPath = join(directory, "replacement.jsonl");
			const originalPath = join(directory, "original.jsonl");
			await copyFile(path, replacementPath);
			await link(path, originalPath);
			const original = await observed(manager);
			await rename(replacementPath, path);
			await expect(
				observePiSavedPoint(() => manager, nodePiSavedPointIo, { expectedFile: original.file }),
			).rejects.toMatchObject(failure("file-changed"));
			const replacement = await observed(SessionManager.open(path));
			expect({ point: replacement.point, sameInode: replacement.file.ino === original.file.ino }).toStrictEqual({
				point: original.point,
				sameInode: false,
			});
			await rename(originalPath, path);
			const restored = await observed(manager);
			expect({ file: restored.file, point: restored.point }).toStrictEqual({
				file: original.file,
				point: original.point,
			});
		});

		it.each([
			["payload", (text: string) => text.replace('"n":3', '"n":4')],
			["header", (text: string) => text.replace('"cwd":', '"extra":true,"cwd":')],
			["parent", (text: string) => text.replace(/"parentId":"[a-f0-9]+"/u, '"parentId":null')],
		] as const)("denies a changed on-disk %s even when IDs match", async (_name, change) => {
			const { manager, path, flush } = await fixture();
			flush();
			manager.appendCustomEntry("fixture", { n: 3 });
			await writeFile(path, change(await readFile(path, "utf8")));
			await expect(observePiSavedPoint(() => manager, nodePiSavedPointIo)).rejects.toMatchObject(failure("mismatch"));
		});

		it.each([
			["wrong header version", (text: string) => text.replace('"version":3', '"version":2')],
			["partial row", (text: string) => text.slice(0, -1)],
			["invalid row", (text: string) => `${text}{"type":\n`],
			["duplicate ID", (text: string) => `${text}${text.trimEnd().split("\n").at(-1)}\n`],
			["duplicate JSON key", (text: string) => text.replace('"type":"custom"', '"type":"custom","type":"custom"')],
			[
				"orphan",
				(text: string) =>
					`${text}${JSON.stringify({ type: "custom", id: "orphan", parentId: "missing", timestamp: "date", customType: "fixture" })}\n`,
			],
			["invalid UTF-8", (text: string) => Buffer.concat([Buffer.from(text), Buffer.from([0xff, 0x0a])])],
		] as const)("denies %s, including outside the active ancestry", async (_name, change) => {
			const { manager, path, flush } = await fixture();
			const root = flush();
			manager.appendCustomEntry("fixture", { n: 3 });
			manager.branch(root);
			await writeFile(path, change(await readFile(path, "utf8")));
			await expect(observePiSavedPoint(() => manager, nodePiSavedPointIo)).rejects.toMatchObject(failure("malformed"));
		});

		it("reports a complete file without the active leaf as missing", async () => {
			const { manager, path, flush } = await fixture();
			flush();
			const original = await readFile(path, "utf8");
			manager.appendCustomEntry("fixture");
			await writeFile(path, original);
			await expect(observePiSavedPoint(() => manager, nodePiSavedPointIo)).resolves.toStrictEqual({
				status: "missing",
				reason: "leaf-not-on-disk",
			});
		});

		it("proves a long branch and its original root after the session grows beyond 16 MiB", async () => {
			const { manager, path, flush } = await fixture();
			const root = flush();
			const saved = await observed(manager);
			let parentId = root;
			const rows = Array.from({ length: 32_768 }, (_, index) => {
				const id = `fixture-${index}`;
				const entry = {
					type: "custom",
					id,
					parentId,
					timestamp: "date",
					customType: "fixture",
					data: "💡".repeat(128),
				};
				parentId = id;
				return JSON.stringify(entry);
			});
			await appendFile(path, `${rows.join("\n")}\n`);
			const loaded = SessionManager.open(path);
			const ancestryDigest = createHash("sha256")
				.update(await readFile(path))
				.digest("hex");
			await expect(observed(loaded)).resolves.toStrictEqual({
				...saved,
				point: {
					sessionId: manager.getSessionId(),
					leafId: parentId,
					ancestryDigest,
				},
			});
			loaded.branch(root);
			await expect(observed(loaded)).resolves.toStrictEqual(saved);
		});

		it("rejects a descriptor without reliable birth identity and closes it", async () => {
			const { manager, flush } = await fixture();
			flush();
			let closed = false;
			await expect(
				observePiSavedPoint(() => manager, {
					...nodePiSavedPointIo,
					open: async (name) => {
						const descriptor = await nodePiSavedPointIo.open(name);
						const stat = await descriptor.stat();
						return {
							...descriptor,
							stat: () => Promise.resolve({ ...stat, birthtimeNs: 0n, isFile: () => stat.isFile() }),
							close: async () => {
								await descriptor.close();
								closed = true;
							},
						};
					},
				}),
			).rejects.toMatchObject(failure("unsafe-file"));
			expect(closed).toBe(true);
		});

		it("preserves inspection failure when the Pi run aborts before inspection rejects", async () => {
			const { manager, flush } = await fixture();
			flush();
			const run = new AbortController();
			const inspecting = Promise.withResolvers<void>();
			const inspect = Promise.withResolvers<Awaited<ReturnType<PiSavedPointIo["inspect"]>>>();
			const failed = new Error("Independent saved-point inspection failure");
			const pending = Promise.allSettled([
				observePiSavedPoint(
					() => manager,
					{
						...nodePiSavedPointIo,
						inspect: () => {
							inspecting.resolve();
							return inspect.promise;
						},
					},
					{ signal: run.signal },
				),
			]);
			try {
				await Promise.race([
					inspecting.promise,
					pending.then(() => assert.fail("Saved-point inspection was not reached")),
				]);
				run.abort(new Error("Pi stopped"));
			} finally {
				inspect.reject(failed);
			}
			await expect(pending).resolves.toMatchObject([
				{ status: "rejected", reason: { ...failure("io"), cause: failed } },
			]);
		});

		it("drains a blocked owned read and close before returning cancellation", async () => {
			const { manager, flush } = await fixture();
			flush();
			const signal = new AbortController();
			const reading = Promise.withResolvers<void>();
			const read = Promise.withResolvers<void>();
			const closing = Promise.withResolvers<void>();
			const close = Promise.withResolvers<void>();
			let settled = false;
			const result = (async () => {
				try {
					return await observePiSavedPoint(
						() => manager,
						{
							...nodePiSavedPointIo,
							open: async (name) => {
								const descriptor = await nodePiSavedPointIo.open(name);
								return {
									...descriptor,
									read: async (maximum) => {
										reading.resolve();
										await read.promise;
										return descriptor.read(maximum);
									},
									close: async () => {
										closing.resolve();
										await close.promise;
										await descriptor.close();
									},
								};
							},
						},
						{ signal: signal.signal },
					);
				} catch (error) {
					return error;
				} finally {
					settled = true;
				}
			})();
			try {
				await Promise.race([reading.promise, result]);
				signal.abort(new Error("cancel saved-point fixture"));
				expect(settled).toBe(false);
				read.resolve();
				await Promise.race([closing.promise, result]);
				expect(settled).toBe(false);
			} finally {
				read.resolve();
				close.resolve();
				await result;
			}
			await expect(result).resolves.toMatchObject(failure("cancelled"));
		});

		it.each([
			[
				"manager-changed",
				(branch: () => void, _replace: () => Promise<void>) => {
					branch();
				},
			],
			["file-changed", (_branch: () => void, replace: () => Promise<void>) => replace()],
		] as const)("rejects %s after descriptor close", async (kind, change) => {
			const { directory, manager, path, flush } = await fixture();
			const root = flush();
			manager.appendCustomEntry("fixture");
			const replacement = join(directory, "replacement.jsonl");
			await copyFile(path, replacement);
			const uses: PiSavedPointEvidence[] = [];
			await expect(
				observePiSavedPoint(
					() => manager,
					withDescriptorClose(async (close) => {
						await close();
						await change(
							() => {
								manager.branch(root);
							},
							() => rename(replacement, path),
						);
					}),
					{
						atFence: (evidence) => {
							uses.push(evidence);
						},
					},
				),
			).rejects.toMatchObject(failure(kind));
			expect(uses).toStrictEqual([]);
		});

		it("does not use an opened descriptor for a different file than the initially inspected path", async () => {
			const { directory, manager, path, flush } = await fixture();
			flush();
			const replacement = join(directory, "replacement.jsonl");
			await copyFile(path, replacement);
			await expect(
				observePiSavedPoint(() => manager, {
					...nodePiSavedPointIo,
					open: async (name) => {
						await rename(replacement, path);
						return nodePiSavedPointIo.open(name);
					},
				}),
			).rejects.toMatchObject(failure("file-changed"));
		});

		it("does not hand off to a different active manager even at the same file and leaf", async () => {
			const { manager, path, flush } = await fixture();
			flush();
			let active = manager;
			const uses: PiSavedPointEvidence[] = [];
			await expect(
				observePiSavedPoint(
					() => active,
					withDescriptorClose(async (close) => {
						await close();
						active = SessionManager.open(path);
					}),
					{
						atFence: (evidence) => {
							uses.push(evidence);
						},
					},
				),
			).rejects.toMatchObject(failure("manager-changed"));
			expect(uses).toStrictEqual([]);
		});
	});

	describe.runIf(process.platform === "linux")("real glibc statx", () => {
		it("qualifies the file mount, shares exact named/fd samples, and keeps birth identity across mtime and appends", async () => {
			const { manager, path, flush } = await fixture();
			const leaf = flush();
			const original = await observed(manager);
			const initial = await nodePiSavedPointIo.inspect(path);
			const seconds = 946_684_800;
			await utimes(path, seconds, seconds);
			const changed = await nodePiSavedPointIo.inspect(path);
			expect({
				mountIdType: typeof initial.stat.mountId,
				mtime: changed.stat.mtimeNs,
				changed: changed.stat.mtimeNs !== initial.stat.mtimeNs,
			}).toStrictEqual({
				mountIdType: "bigint",
				mtime: BigInt(seconds) * 1_000_000_000n,
				changed: true,
			});
			const descriptor = await nodePiSavedPointIo.open(path);
			const metadata = ({ isFile, ...stat }: typeof changed.stat) => ({ regular: isFile(), ...stat });
			try {
				const opened = await descriptor.stat();
				expect({ fd: metadata(opened), fence: metadata(nodePiSavedPointIo.inspectAtFence(path).stat) }).toStrictEqual({
					fd: metadata(changed.stat),
					fence: metadata(changed.stat),
				});
			} finally {
				await descriptor.close();
			}
			manager.appendCustomEntry("real statx fixture");
			const appended = await nodePiSavedPointIo.inspect(path);
			expect(appended.stat.size).toBeGreaterThan(changed.stat.size);
			manager.branch(leaf);
			expect(pinPiSavedPointFile(path, nodePiSavedPointIo)).toStrictEqual(original.file);
			await expect(observed(manager)).resolves.toStrictEqual(original);
		});

		it("preserves typed native errno in both paths and rejects unqualified procfs evidence", async () => {
			const { path, flush } = await fixture();
			flush();
			const native = LinuxSavedPointStatx.forPath(path);
			// A closed descriptor number can already have been reused.
			const badDescriptor = new NativeSyscallError("statx", 9);
			expect(() => native.statAtFence(path, -1)).toThrow(badDescriptor);
			await expect(native.stat(path, -1)).rejects.toStrictEqual(badDescriptor);
			const proc = await realpath("/proc/self/status");
			expect(() => pinPiSavedPointFile(proc, nodePiSavedPointIo)).toThrow(
				expect.objectContaining(failure("unsupported-filesystem")),
			);
		});
	});

	it.runIf(!nativeHost)("refuses native file identity on an unqualified platform", async () => {
		const { manager, path, flush } = await fixture();
		flush();
		expect(() => pinPiSavedPointFile(path, nodePiSavedPointIo)).toThrow(
			expect.objectContaining(failure("unsupported-filesystem")),
		);
		await expect(observePiSavedPoint(() => manager, nodePiSavedPointIo)).rejects.toMatchObject(
			failure("unsupported-filesystem"),
		);
	});
});
