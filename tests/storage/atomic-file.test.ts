import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileHandle, AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileData } from "../../src/storage/atomic-file.ts";
import {
	finaliseAtomicText,
	readAtomicBytes,
	readAtomicText,
	replaceAtomicText,
} from "../../src/storage/atomic-file.ts";

function barrier(): {
	readonly entered: Promise<void>;
	readonly enter: () => void;
	readonly wait: Promise<void>;
	readonly release: () => void;
} {
	const entered = Promise.withResolvers<void>();
	const wait = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		enter: () => {
			entered.resolve();
		},
		wait: wait.promise,
		release: () => {
			wait.resolve();
		},
	};
}

function decorateHandle(decorate: (handle: AtomicFileHandle) => AtomicFileHandle): AtomicFileIo {
	return { ...nodeAtomicFileIo, open: async (...args) => decorate(await nodeAtomicFileIo.open(...args)) };
}

function faultIo(stage: "create" | "write" | "close" | "rename", failure: unknown): AtomicFileIo {
	if (!(failure instanceof Error)) {
		throw new TypeError("Expected Error fault");
	}
	let failedClose = false;
	return {
		...nodeAtomicFileIo,
		open: async (...args) => {
			if (stage === "create") {
				throw failure;
			}
			const handle = await nodeAtomicFileIo.open(...args);
			return {
				...handle,
				write: (...writeArgs) => (stage === "write" ? Promise.reject(failure) : handle.write(...writeArgs)),
				close: async () => {
					if (stage === "close" && !failedClose) {
						failedClose = true;
						throw failure;
					}
					await handle.close();
				},
			};
		},
		rename: (...args) => (stage === "rename" ? Promise.reject(failure) : nodeAtomicFileIo.rename(...args)),
	};
}

function nativeErrorWithHostilePrototype(prototype: "throwing" | "revoked"): Error {
	const failure = new Error("original");
	const sentinel = new Error("prototype trap");
	const hostile = Proxy.revocable(Error.prototype, {
		getPrototypeOf: () => {
			throw sentinel;
		},
		has: () => {
			throw sentinel;
		},
	});
	Object.setPrototypeOf(failure, hostile.proxy);
	if (prototype === "revoked") {
		hostile.revoke();
	}
	return failure;
}

function nativeErrorWithCodeGetter(): Error {
	const failure = new Error("original");
	Object.defineProperty(failure, "code", {
		get: () => {
			throw new Error("code trap");
		},
	});
	return failure;
}

function revokedErrorProxy(): Error {
	const revoked = Proxy.revocable(new Error("revoked"), {});
	revoked.revoke();
	return revoked.proxy;
}

function foreignError(): Error {
	const failure: unknown = runInNewContext('new Error("foreign")');
	if (!Error.isError(failure)) {
		throw new TypeError("Expected a foreign Error");
	}
	return failure;
}

function pauseFirst(gate: ReturnType<typeof barrier>): () => Promise<void> {
	let first = true;
	return async () => {
		if (first) {
			first = false;
			gate.enter();
			await gate.wait;
		}
	};
}

async function atomicFailure(operation: Readonly<Promise<unknown>>): Promise<AtomicFileError> {
	try {
		await operation;
	} catch (error) {
		if (error instanceof AtomicFileError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected atomic file failure");
}

function aggregateCause(error: Readonly<AtomicFileError>): AggregateError {
	if (error.cause instanceof AggregateError) {
		return error.cause;
	}
	throw new Error("Expected aggregate cause", { cause: error });
}

function observeSettlement(operation: Readonly<Promise<unknown>>): {
	readonly result: Promise<unknown>;
	readonly settled: () => boolean;
} {
	let complete = false;
	async function run(): Promise<unknown> {
		try {
			return await operation;
		} finally {
			complete = true;
		}
	}
	return { result: run(), settled: () => complete };
}

const newDigest = "11507a0e2f5e69d5dfa40a62a1bd7b6ee57e6bcd85c67c9b8431b36fff21c437";

describe("atomic metadata files", () => {
	const fixture = { root: "" };
	beforeEach(async () => {
		fixture.root = await mkdtemp(join(tmpdir(), "atomic-file-"));
		await writeFile(join(fixture.root, "record"), "old");
	});
	afterEach(async () => {
		await rm(fixture.root, { recursive: true, force: true });
	});

	describe(replaceAtomicText, () => {
		it("returns the installed UTF8 byte count and digest", async () => {
			await expect(replaceAtomicText(fixture.root, "record", "new")).resolves.toStrictEqual({
				path: join(fixture.root, "record"),
				bytes: 3,
				sha256: newDigest,
			});
			await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("new");
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("installs a previously missing record", async () => {
			await replaceAtomicText(fixture.root, "new-record", "new");
			await expect(readFile(join(fixture.root, "new-record"), "utf8")).resolves.toBe("new");
		});

		it("exposes only old/new whole states while a private temp is partially written", async () => {
			const gate = barrier();
			const pauseOnce = pauseFirst(gate);
			const io = decorateHandle((handle) => ({
				...handle,
				write: async (buffer, offset, length, position) => {
					const result = await handle.write(buffer, offset, Math.min(1, length), position);
					await pauseOnce();
					return result;
				},
			}));
			const replacement = replaceAtomicText(fixture.root, "record", "new", {}, io);
			await gate.entered;
			const names = await readdir(fixture.root);
			const temporary = names.find((name) => name !== "record");
			expect(temporary).toBeDefined();
			const stat = await lstat(join(fixture.root, String(temporary)));
			expect(stat.mode & 0o777).toBe(0o600);
			expect(stat.size).toBe(1);
			const old = await readAtomicText(fixture.root, "record", 3);
			expect(old).toMatchObject({ status: "found", text: "old", bytes: 3 });
			gate.release();
			await replacement;
			await expect(readAtomicText(fixture.root, "record", 3)).resolves.toStrictEqual({
				status: "found",
				path: join(fixture.root, "record"),
				text: "new",
				bytes: 3,
				sha256: newDigest,
			});
		});

		it.each(["create", "write", "close", "rename"] as const)(
			"preserves target and cause on failed %s",
			async (stage) => {
				const failure = new Error(stage);
				const error = await atomicFailure(
					replaceAtomicText(fixture.root, "record", "new", {}, faultIo(stage, failure)),
				);
				expect(error.kind).toBe("io");
				expect(error.cause).toBe(failure);
				await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
				await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
			},
		);

		it.each(["throwing", "revoked"] as const)(
			"closes and removes the temp after a native write error with a %s prototype",
			async (prototype) => {
				const failure = nativeErrorWithHostilePrototype(prototype);
				const events: string[] = [];
				const io: AtomicFileIo = {
					...decorateHandle((handle) => ({
						...handle,
						write: () => Promise.reject(failure),
						close: async () => {
							await handle.close();
							events.push("close");
						},
					})),
					unlink: async (path) => {
						await nodeAtomicFileIo.unlink(path);
						events.push("unlink");
					},
				};
				const error = await atomicFailure(replaceAtomicText(fixture.root, "record", "new", {}, io));
				expect({ kind: error.kind, path: error.path, message: error.message }).toStrictEqual({
					kind: "io",
					path: join(fixture.root, "record"),
					message: `Atomic metadata file io: ${join(fixture.root, "record")}`,
				});
				expect(error.cause).toBe(failure);
				expect(events).toStrictEqual(["close", "unlink"]);
				await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
				await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
			},
		);

		it("preserves a typed failure's identity, kind, path and message", async () => {
			const failure = new AtomicFileError("limit", "/original/path");
			const error = await atomicFailure(
				replaceAtomicText(fixture.root, "record", "new", {}, faultIo("write", failure)),
			);
			expect(error).toBe(failure);
			expect([error.kind, error.path, error.message]).toStrictEqual([
				"limit",
				"/original/path",
				"Atomic metadata file limit: /original/path",
			]);
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("does not inspect a proxy impersonating a typed error", async () => {
			const traps: string[] = [];
			const failure = new Proxy(new AtomicFileError("limit", "/counterfeit/path"), {
				getPrototypeOf: (target) => {
					traps.push("getPrototypeOf");
					return Reflect.getPrototypeOf(target);
				},
				get: (target, key, receiver) => {
					traps.push("get");
					const value: unknown = Reflect.get(target, key, receiver);
					return value;
				},
			});
			const io = decorateHandle((handle) => ({ ...handle, write: () => Promise.reject(failure) }));
			const error = await atomicFailure(replaceAtomicText(fixture.root, "record", "new", {}, io));
			expect(traps).toStrictEqual([]);
			expect(error).not.toBe(failure);
			expect(error.kind).toBe("io");
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("wraps a non-Error with a counterfeit typed prototype", async () => {
			const failure = { kind: "limit", path: "/counterfeit/path" };
			Object.setPrototypeOf(failure, AtomicFileError.prototype);
			const io = decorateHandle((handle) => ({
				...handle,
				write: () => {
					const write = Promise.withResolvers<never>();
					write.reject(failure);
					return write.promise;
				},
			}));
			const error = await atomicFailure(replaceAtomicText(fixture.root, "record", "new", {}, io));
			expect(error).not.toBe(failure);
			expect(error.kind).toBe("io");
			expect(error.cause).toBe(failure);
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it.each([
			{ fault: "hostile-prototype", create: () => nativeErrorWithHostilePrototype("throwing") },
			{ fault: "revoked-prototype", create: () => nativeErrorWithHostilePrototype("revoked") },
			{ fault: "code-getter", create: nativeErrorWithCodeGetter },
			{ fault: "revoked-proxy", create: revokedErrorProxy },
		])("retains a $fault unlink failure in the cleanup aggregate", async ({ create }) => {
			const writeFailure = new Error("write");
			const closeFailure = new Error("close");
			const unlinkFailure = create();
			const events: string[] = [];
			const io: AtomicFileIo = {
				...decorateHandle((handle) => ({
					...handle,
					write: () => Promise.reject(writeFailure),
					close: async () => {
						await handle.close();
						events.push("close");
						throw closeFailure;
					},
				})),
				unlink: async (path) => {
					await nodeAtomicFileIo.unlink(path);
					events.push("unlink");
					throw unlinkFailure;
				},
			};
			const error = await atomicFailure(replaceAtomicText(fixture.root, "record", "new", {}, io));
			const aggregate = aggregateCause(error);
			const [primary, close, unlink] = aggregate.errors as unknown[];
			expect(primary).toMatchObject({ cause: writeFailure });
			expect(close).toBe(closeFailure);
			expect(unlink).toBe(unlinkFailure);
			expect({
				message: aggregate.message,
				count: aggregate.errors.length,
				events,
				names: await readdir(fixture.root),
			}).toStrictEqual({
				message: "Atomic file cleanup failed",
				count: 3,
				events: ["close", "unlink"],
				names: ["record"],
			});
		});

		it.each([
			{ realm: "native", create: () => new Error("missing") },
			{ realm: "foreign", create: foreignError },
		])("ignores a genuine $realm ENOENT after unlink", async ({ create }) => {
			const failure = Object.assign(create(), { code: "ENOENT" });
			const writeFailure = new Error("write");
			const io: AtomicFileIo = {
				...decorateHandle((handle) => ({ ...handle, write: () => Promise.reject(writeFailure) })),
				unlink: async (path) => {
					await nodeAtomicFileIo.unlink(path);
					throw failure;
				},
			};
			const error = await atomicFailure(replaceAtomicText(fixture.root, "record", "new", {}, io));
			expect(error.cause).toBe(writeFailure);
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("aggregates the primary error and every cleanup error without rendering them", async () => {
			const writeFailure = new TypeError("write");
			const closeFailure = new RangeError("close");
			const unlinkFailure = new Error("unlink");
			const io: AtomicFileIo = {
				...decorateHandle((handle) => ({
					...handle,
					write: () => Promise.reject(writeFailure),
					close: async () => {
						await handle.close();
						throw closeFailure;
					},
				})),
				unlink: () => Promise.reject(unlinkFailure),
			};
			const error = await atomicFailure(replaceAtomicText(fixture.root, "record", "new", {}, io));
			expect(error.kind).toBe("io");
			const aggregate = aggregateCause(error);
			const [primary, ...cleanup] = aggregate.errors as unknown[];
			expect(primary).toMatchObject({ cause: writeFailure });
			expect(cleanup).toStrictEqual([closeFailure, unlinkFailure]);
			await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
		});

		it("does not remove a temp it failed to create exclusively", async () => {
			let collision = "";
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: async (...args) => {
					[collision] = args;
					await writeFile(collision, "owned elsewhere");
					return nodeAtomicFileIo.open(...args);
				},
			};
			const error = await atomicFailure(replaceAtomicText(fixture.root, "record", "new", {}, io));
			expect(error.cause).toMatchObject({ code: "EEXIST" });
			await expect(readFile(collision, "utf8")).resolves.toBe("owned elsewhere");
		});

		it("drains an outstanding write on abort before closing or unlinking", async () => {
			const gate = barrier();
			const controller = new AbortController();
			const reason = new Error("cancel");
			const events: string[] = [];
			const io: AtomicFileIo = {
				...decorateHandle((handle) => ({
					...handle,
					write: async (...args) => {
						gate.enter();
						await gate.wait;
						const result = await handle.write(...args);
						events.push("write");
						return result;
					},
					close: async () => {
						events.push("close");
						await handle.close();
					},
				})),
				unlink: async (path) => {
					events.push("unlink");
					await nodeAtomicFileIo.unlink(path);
				},
			};
			const observed = atomicFailure(
				replaceAtomicText(fixture.root, "record", "new", { signal: controller.signal }, io),
			);
			await gate.entered;
			controller.abort(reason);
			expect(events).toStrictEqual([]);
			await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
			gate.release();
			await expect(observed).resolves.toMatchObject({ kind: "cancelled", cause: reason });
			expect(events).toStrictEqual(["write", "close", "unlink"]);
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("drains an outstanding create before cleaning up cancellation", async () => {
			const gate = barrier();
			const controller = new AbortController();
			const events: string[] = [];
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: async (...args) => {
					const handle = await nodeAtomicFileIo.open(...args);
					gate.enter();
					await gate.wait;
					return {
						...handle,
						close: async () => {
							await handle.close();
							events.push("close");
						},
					};
				},
				unlink: async (path) => {
					await nodeAtomicFileIo.unlink(path);
					events.push("unlink");
				},
			};
			const observed = atomicFailure(
				replaceAtomicText(fixture.root, "record", "new", { signal: controller.signal }, io),
			);
			await gate.entered;
			controller.abort();
			expect(events).toStrictEqual([]);
			gate.release();
			await expect(observed).resolves.toMatchObject({ kind: "cancelled" });
			expect(events).toStrictEqual(["close", "unlink"]);
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("rechecks cancellation after close and before rename", async () => {
			const controller = new AbortController();
			const io = decorateHandle((handle) => ({
				...handle,
				close: async () => {
					await handle.close();
					controller.abort();
				},
			}));
			await expect(
				replaceAtomicText(fixture.root, "record", "new", { signal: controller.signal }, io),
			).rejects.toMatchObject({
				kind: "cancelled",
			});
			await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("rejects a zero-progress write without touching the target", async () => {
			const io = decorateHandle((handle) => ({ ...handle, write: () => Promise.resolve({ bytesWritten: 0 }) }));
			await expect(replaceAtomicText(fixture.root, "record", "new", {}, io)).rejects.toMatchObject({ kind: "io" });
			await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("drains pending rename and returns committed data despite cancellation", async () => {
			const gate = barrier();
			const controller = new AbortController();
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				rename: async (...args) => {
					await nodeAtomicFileIo.rename(...args);
					gate.enter();
					await gate.wait;
				},
			};
			const observed = observeSettlement(
				replaceAtomicText(fixture.root, "record", "new", { signal: controller.signal }, io),
			);
			await gate.entered;
			controller.abort();
			await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("new");
			expect(observed.settled()).toBe(false);
			gate.release();
			await expect(observed.result).resolves.toStrictEqual({
				path: join(fixture.root, "record"),
				bytes: 3,
				sha256: newDigest,
			});
		});
	});

	describe(finaliseAtomicText, () => {
		it("writes each part before requesting the next and verifies the staged bytes across short writes and reads", async () => {
			const io = decorateHandle((handle) => ({
				...handle,
				write: (buffer, offset, length, position) => handle.write(buffer, offset, Math.min(1, length), position),
				read: (buffer, offset, length, position) => handle.read(buffer, offset, Math.min(1, length), position),
			}));
			const path = join(fixture.root, "record");
			const stage = join(fixture.root, "stage");
			const text = "\uFEFFé文";
			const expected = { path, bytes: 8, sha256: createHash("sha256").update(text).digest("hex") };
			async function* parts(): AsyncIterable<string> {
				yield "\uFEFF";
				yield "";
				yield "é";
				await expect(readFile(stage, "utf8")).resolves.toBe("\uFEFFé");
				yield "文";
			}
			const commits: AtomicFileData[] = [];
			const result = await finaliseAtomicText(
				fixture.root,
				"record",
				parts(),
				(temporary, destination, data) => {
					commits.push(data);
					nodeAtomicMetadataIo.rename(temporary, destination);
				},
				{ stagingName: "stage", verifyStagedText: true },
				io,
			);
			expect({ result, commits, text: await readFile(path, "utf8") }).toStrictEqual({
				result: expected,
				commits: [expected],
				text,
			});
		});

		it.each(["bad", "ne", "news"])("rejects a staged stream changed to %s before finalisation", async (replacement) => {
			const stage = join(fixture.root, "stage");
			async function* parts(): AsyncIterable<string> {
				yield "new";
				await writeFile(stage, replacement);
			}
			await expect(
				finaliseAtomicText(fixture.root, "record", parts(), nodeAtomicMetadataIo.rename, {
					stagingName: "stage",
				}),
			).rejects.toBeInstanceOf(AtomicFileError);
			await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("honours cancellation by the staged descriptor check before committing a stream", async () => {
			const controller = new AbortController();
			const reason = new Error("cancel");
			async function* parts(): AsyncIterable<string> {
				yield await readFile(join(fixture.root, "record"), "utf8");
			}

			const error = await atomicFailure(
				finaliseAtomicText(fixture.root, "record", parts(), nodeAtomicMetadataIo.rename, {
					signal: controller.signal,
					verifyStagedText: async (handle) => {
						await handle.stat();
						controller.abort(reason);
					},
				}),
			);
			expect({ kind: error.kind, cause: error.cause }).toStrictEqual({ kind: "cancelled", cause: reason });
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
		});

		it("preserves a source failure and discards the partially written stream", async () => {
			const failure = new Error("source");
			async function* parts(): AsyncIterable<string> {
				yield "new";
				await expect(readFile(join(fixture.root, "stage"), "utf8")).resolves.toBe("new");
				throw failure;
			}
			const error = await atomicFailure(
				finaliseAtomicText(fixture.root, "record", parts(), nodeAtomicMetadataIo.rename, { stagingName: "stage" }),
			);
			expect(error.cause).toBe(failure);
			await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
			await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
		});
	});

	describe(readAtomicBytes, () => {
		it("reads bounded chunks in order through EOF even when a file grows after opening", async () => {
			const path = join(fixture.root, "record");
			const extra = new Uint8Array(65_536).fill(0xff);
			const chunks: Uint8Array[] = [];
			const result = await readAtomicBytes(
				fixture.root,
				"record",
				(chunk) => {
					chunks.push(chunk);
				},
				{ checkOpened: () => appendFile(path, extra) },
			);
			expect(result).toStrictEqual({
				status: "found",
				path,
				bytes: 65_539,
				sha256: createHash("sha256").update("old").update(extra).digest("hex"),
			});
			expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThanOrEqual(65_536);
			expect(Buffer.concat(chunks)).toStrictEqual(await readFile(path));
		});

		it("closes the descriptor when the consumer fails and retains the cause", async () => {
			const failure = new Error("consumer");
			const events: string[] = [];
			const io = decorateHandle((handle) => ({
				...handle,
				close: async () => {
					await handle.close();
					events.push("close");
				},
			}));
			const error = await atomicFailure(
				readAtomicBytes(
					fixture.root,
					"record",
					() => {
						throw failure;
					},
					{},
					io,
				),
			);
			expect(error.cause).toBe(failure);
			expect(events).toStrictEqual(["close"]);
		});
	});

	describe(readAtomicText, () => {
		it("represents missing records deliberately", async () => {
			await expect(readAtomicText(fixture.root, "missing", 3)).resolves.toStrictEqual({ status: "missing" });
		});

		it.each([
			{ fault: "native", create: () => new Error("preflight") },
			{ fault: "foreign", create: foreignError },
			{ fault: "revoked-proxy", create: revokedErrorProxy },
			{ fault: "non-Error", create: () => ({ code: "ENOENT" }) },
			{ fault: "hostile-prototype", create: () => nativeErrorWithHostilePrototype("throwing") },
			{ fault: "revoked-prototype", create: () => nativeErrorWithHostilePrototype("revoked") },
			{ fault: "code-getter", create: nativeErrorWithCodeGetter },
		])("retains the original $fault preflight failure rather than treating it as missing", async ({ create }) => {
			const failure = create();
			const preflight = Promise.withResolvers<never>();
			preflight.reject(failure);
			const io: AtomicFileIo = { ...nodeAtomicFileIo, lstat: () => preflight.promise };
			const error = await atomicFailure(readAtomicText(fixture.root, "record", 3, {}, io));
			expect(error.kind).toBe("io");
			expect(error.cause).toBe(failure);
		});

		it("recognises a foreign ENOENT during preflight", async () => {
			const failure = Object.assign(foreignError(), { code: "ENOENT" });
			const io: AtomicFileIo = { ...nodeAtomicFileIo, lstat: () => Promise.reject(failure) };
			await expect(readAtomicText(fixture.root, "record", 3, {}, io)).resolves.toStrictEqual({ status: "missing" });
		});

		it("keeps an opened old record whole across a concurrent replacement", async () => {
			const gate = barrier();
			const pauseOnce = pauseFirst(gate);
			const io = decorateHandle((handle) => ({
				...handle,
				read: async (...args) => {
					await pauseOnce();
					return handle.read(...args);
				},
			}));
			const reading = readAtomicText(fixture.root, "record", 3, {}, io);
			await gate.entered;
			await replaceAtomicText(fixture.root, "record", "new");
			gate.release();
			await expect(reading).resolves.toStrictEqual({
				status: "found",
				path: join(fixture.root, "record"),
				text: "old",
				bytes: 3,
				sha256: "cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4",
			});
		});

		it("returns immutable UTF8 text with byte count and digest", async () => {
			await writeFile(join(fixture.root, "record"), "new");
			const result = await readAtomicText(fixture.root, "record", 3);
			await writeFile(join(fixture.root, "record"), "changed");
			expect(result).toStrictEqual({
				status: "found",
				path: join(fixture.root, "record"),
				text: "new",
				bytes: 3,
				sha256: newDigest,
			});
		});

		it("rejects oversized records before reading", async () => {
			const calls: string[] = [];
			const io = decorateHandle((handle) => ({
				...handle,
				read: (...args) => {
					calls.push("read");
					return handle.read(...args);
				},
			}));
			await expect(readAtomicText(fixture.root, "record", 2, {}, io)).rejects.toMatchObject({ kind: "limit" });
			expect(calls).toStrictEqual([]);
		});

		it("bounds allocation and detects growth while reading", async () => {
			const allocations: number[] = [];
			const io = decorateHandle((handle) => ({
				...handle,
				read: async (...args) => {
					allocations.push(args[0].byteLength);
					await appendFile(join(fixture.root, "record"), "more");
					return handle.read(...args);
				},
			}));
			await expect(readAtomicText(fixture.root, "record", 3, {}, io)).rejects.toMatchObject({ kind: "limit" });
			expect(allocations).toStrictEqual([4]);
		});

		it("accepts a zero-byte record with a zero-byte budget", async () => {
			await writeFile(join(fixture.root, "record"), "");
			await expect(readAtomicText(fixture.root, "record", 0)).resolves.toStrictEqual({
				status: "found",
				path: join(fixture.root, "record"),
				text: "",
				bytes: 0,
				sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
			});
		});

		it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER])(
			"rejects an invalid budget %s",
			async (budget) => {
				await expect(readAtomicText(fixture.root, "record", budget)).rejects.toMatchObject({ kind: "limit" });
			},
		);

		it("drains outstanding reads before closing on cancellation", async () => {
			const gate = barrier();
			const controller = new AbortController();
			const events: string[] = [];
			const io = decorateHandle((handle) => ({
				...handle,
				read: async (...args) => {
					gate.enter();
					await gate.wait;
					const result = await handle.read(...args);
					events.push("read");
					return result;
				},
				close: async () => {
					events.push("close");
					await handle.close();
				},
			}));
			const observed = atomicFailure(readAtomicText(fixture.root, "record", 3, { signal: controller.signal }, io));
			await gate.entered;
			controller.abort();
			expect(events).toStrictEqual([]);
			gate.release();
			await expect(observed).resolves.toMatchObject({ kind: "cancelled" });
			expect(events).toStrictEqual(["read", "close"]);
		});

		it("preserves read errors and closes the descriptor", async () => {
			const failure = new RangeError("read");
			const events: string[] = [];
			const io = decorateHandle((handle) => ({
				...handle,
				read: () => Promise.reject(failure),
				close: async () => {
					await handle.close();
					events.push("close");
				},
			}));
			const error = await atomicFailure(readAtomicText(fixture.root, "record", 3, {}, io));
			expect(error.cause).toBe(failure);
			expect(events).toStrictEqual(["close"]);
		});

		it("represents disappearance between lstat and open as missing", async () => {
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: async (...args) => {
					await rm(join(fixture.root, "record"));
					return nodeAtomicFileIo.open(...args);
				},
			};
			await expect(readAtomicText(fixture.root, "record", 3, {}, io)).resolves.toStrictEqual({ status: "missing" });
		});

		it("does not follow a symlink substituted after lstat", async () => {
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: async (...args) => {
					await rm(join(fixture.root, "record"));
					await symlink(join(fixture.root, "secret"), join(fixture.root, "record"));
					return nodeAtomicFileIo.open(...args);
				},
			};
			await writeFile(join(fixture.root, "secret"), "private");
			const error = await atomicFailure(readAtomicText(fixture.root, "record", 100, {}, io));
			expect(error.kind).toBe("io");
			expect(error.cause).toMatchObject({ code: "ELOOP" });
		});

		it("checks the opened descriptor's type and closes nonregular replacements", async () => {
			const events: string[] = [];
			const io: AtomicFileIo = {
				...nodeAtomicFileIo,
				open: async (...args) => {
					await rm(join(fixture.root, "record"));
					await mkdir(join(fixture.root, "record"));
					const handle = await nodeAtomicFileIo.open(...args);
					return {
						...handle,
						close: async () => {
							await handle.close();
							events.push("close");
						},
					};
				},
			};
			await expect(readAtomicText(fixture.root, "record", 3, {}, io)).rejects.toMatchObject({ kind: "unsafe-source" });
			expect(events).toStrictEqual(["close"]);
		});

		it("reconstructs multiple chunks and retains returned text after subsequent replacement", async () => {
			const text = "é".repeat(40_000);
			const receipt = await replaceAtomicText(fixture.root, "record", text);
			const result = await readAtomicText(fixture.root, "record", 80_000);
			await replaceAtomicText(fixture.root, "record", "new");
			expect(result).toStrictEqual({ status: "found", ...receipt, text });
			expect(receipt.bytes).toBe(80_000);
		});

		it("handles short reads without truncation or reordering", async () => {
			const io = decorateHandle((handle) => ({
				...handle,
				read: (buffer, offset, length, position) => handle.read(buffer, offset, Math.min(1, length), position),
			}));
			await replaceAtomicText(fixture.root, "record", "new");
			await expect(readAtomicText(fixture.root, "record", 3, {}, io)).resolves.toStrictEqual({
				status: "found",
				path: join(fixture.root, "record"),
				text: "new",
				bytes: 3,
				sha256: newDigest,
			});
		});

		it("preserves a UTF8 byte-order mark in the returned text", async () => {
			const text = "\uFEFFnew";
			const receipt = await replaceAtomicText(fixture.root, "record", text);
			await expect(readAtomicText(fixture.root, "record", 6)).resolves.toStrictEqual({
				status: "found",
				...receipt,
				text,
			});
		});

		it("preserves the UTF8 decoder's typed cause", async () => {
			await writeFile(join(fixture.root, "record"), new Uint8Array([0xff]));
			const error = await atomicFailure(readAtomicText(fixture.root, "record", 1));
			expect(error.kind).toBe("invalid-utf8");
			expect(error.cause).toBeInstanceOf(TypeError);
		});
	});

	it("rejects pre-cancelled operations without opening or changing files", async () => {
		const controller = new AbortController();
		const reason = new Error("cancel");
		controller.abort(reason);
		const calls: string[] = [];
		const io: AtomicFileIo = {
			...nodeAtomicFileIo,
			lstat: (path) => {
				calls.push("lstat");
				return nodeAtomicFileIo.lstat(path);
			},
		};
		const options = { signal: controller.signal };
		await expect(replaceAtomicText(fixture.root, "record", "new", options, io)).rejects.toMatchObject({
			kind: "cancelled",
			cause: reason,
		});
		await expect(readAtomicText(fixture.root, "record", 3, options, io)).rejects.toMatchObject({
			kind: "cancelled",
			cause: reason,
		});
		expect(calls).toStrictEqual([]);
		await expect(readdir(fixture.root)).resolves.toStrictEqual(["record"]);
	});

	it.each(["", ".", "..", "../escape", "nested/record", String.raw`nested\record`, "bad\0name"])(
		"rejects non-child name %s",
		async (name) => {
			await expect(readAtomicText(fixture.root, name, 3)).rejects.toMatchObject({ kind: "invalid-name" });
			await expect(replaceAtomicText(fixture.root, name, "new")).rejects.toMatchObject({ kind: "invalid-name" });
		},
	);

	it.each(["directory", "symlink", "dangling-symlink"] as const)("rejects a %s without following it", async (kind) => {
		const setups = {
			directory: () => mkdir(join(fixture.root, "unsafe")),
			symlink: () => symlink(join(fixture.root, "record"), join(fixture.root, "unsafe")),
			"dangling-symlink": () => symlink(join(fixture.root, "missing"), join(fixture.root, "unsafe")),
		};
		await setups[kind]();
		await expect(readAtomicText(fixture.root, "unsafe", 100)).rejects.toMatchObject({ kind: "unsafe-source" });
		await expect(replaceAtomicText(fixture.root, "unsafe", "new")).rejects.toMatchObject({ kind: "unsafe-source" });
		await expect(readFile(join(fixture.root, "record"), "utf8")).resolves.toBe("old");
	});
});
