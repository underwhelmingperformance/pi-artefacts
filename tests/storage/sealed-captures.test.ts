import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { InputLimitError, InputValidationError } from "../../src/domain/input-errors.ts";
import { OwnedFiles } from "../../src/domain/owned-files.ts";
import type { CapturedFileInfo } from "../../src/domain/owned-files.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { errorCause, LockCancelledError } from "../../src/storage/errors.ts";
import { FileTreeCollisionError } from "../../src/storage/file-tree-errors.ts";
import type { FileTreeIo } from "../../src/storage/file-tree.ts";
import type { LockScope } from "../../src/storage/kernel-lock.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import { CaptureEvidenceError, SealedCaptures, sealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import type { SealedCapture, SealedCaptureInfo } from "../../src/storage/sealed-captures.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

function textFile(path: string, text: string): unknown {
	return { path, content: { kind: "utf8", text } };
}

function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function evidence(info: SealedCaptureInfo): object {
	return {
		schemaVersion: 1,
		operation: info.operation,
		files: info.files,
		totalBytes: info.totalBytes,
		digest: info.digest,
	};
}

async function nativeAliases(directory: string, first: string, second: string): Promise<boolean> {
	const probe = await mkdtemp(join(directory, "probe-"));
	await mkdir(join(probe, first), { mode: 0o700 });
	try {
		const [original, candidate] = await Promise.all([lstat(join(probe, first)), lstat(join(probe, second))]);
		return original.dev === candidate.dev && original.ino === candidate.ino;
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return false;
		}
		throw error;
	}
}

async function nativeCaptureOutcome(
	pending: Promise<SealedCapture>,
): Promise<
	{ readonly status: "collision" } | { readonly status: "captured"; readonly files: readonly CapturedFileInfo[] }
> {
	try {
		const capture = await pending;
		return { status: "captured", files: sealedCaptureInfo(capture).files };
	} catch (error) {
		if (error instanceof FileTreeCollisionError) {
			return { status: "collision" };
		}
		throw error;
	}
}

function firstComponent(path: string): string {
	return path.split("/")[0] ?? path;
}

function cancelIfRequested(cancelled: boolean, controller: Readonly<Pick<AbortController, "abort">>): void {
	if (cancelled) {
		controller.abort();
	}
}

function corruptionText(kind: string, info: SealedCaptureInfo, other: unknown): string {
	const variants = new Map([
		["invalid-json", "{"],
		["digest", JSON.stringify({ ...evidence(info), digest: "0".repeat(64) })],
		["operation", JSON.stringify({ ...evidence(info), operation: other })],
		["inventory", JSON.stringify({ ...evidence(info), files: [...info.files, ...info.files] })],
	]);
	const text = variants.get(kind);
	if (text === undefined) {
		throw new Error("Unknown corruption fixture");
	}
	return text;
}

const proxiedFiles = new Proxy(new OwnedFiles([textFile("a", "")]), {});

function controlledIo(
	gate: Promise<void>,
	started: () => void,
	failure?: { readonly phase: string; readonly error: Readonly<Error> },
) {
	const handles: FileHandle[] = [];
	const io: FileTreeIo = {
		createDirectory: (path) => mkdir(path, { mode: 0o700 }),
		openExclusive: async (path) => {
			started();
			await gate;
			const handle = await open(
				path,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o600,
			);
			handles.push(handle);
			if (failure && (failure.phase === "descriptor") === (basename(path) === "sealed.json")) {
				const close = handle.close.bind(handle);
				vi.spyOn(handle, "close").mockImplementation(async () => {
					await close();
					throw errorCause(failure.error);
				});
			}
			return handle;
		},
	};
	return { io, descriptors: () => handles.map((handle) => handle.fd) };
}

describe(SealedCaptures, () => {
	const fixture: { directory: string; root?: StoreRoot } = { directory: "" };
	beforeEach(async () => {
		fixture.directory = await mkdtemp(join(tmpdir(), "artefacts-captures-"));
		fixture.root = await StoreRoot.open(join(fixture.directory, "store"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await fixture.root?.close();
		await rm(fixture.directory, { recursive: true, force: true });
	});

	function store(): StoreRoot {
		if (!fixture.root) {
			throw new Error("Missing fixture store");
		}
		return fixture.root;
	}

	function operation(): unknown {
		return {
			storageId: store().identity.storageId,
			sessionId: "session",
			consumerId: "consumer",
			operationId: newOperationId(),
		};
	}

	it.each(["café.txt", "cafe\u0301.txt", "résumé/file", "re\u0301sume\u0301/file", "sealed.json"])(
		"seals and reopens logical path %s",
		async (path) => {
			const root = store();
			const key = operation();
			const captures = new SealedCaptures(root);
			const capture = await root.run((scope) => captures.create(key, [textFile(path, "original")], scope));
			const info = sealedCaptureInfo(capture);
			const reopened = await root.run((scope) => captures.open(key, scope));
			expect({
				info: sealedCaptureInfo(reopened),
				text: await readFile(join(info.directory, "files", path), "utf8"),
			}).toStrictEqual({ info, text: "original" });
			expect(info.files).toStrictEqual([{ path, bytes: 8, sha256: digest("original") }]);
		},
	);

	it("copies input before registering asynchronous work", async () => {
		const root = store();
		const captures = new SealedCaptures(root);
		const data = new Uint8Array([0, 255, 1]);
		const key = operation();
		const capture = await root.run((scope) => {
			const pending = captures.create(key, [{ path: "binary", content: { kind: "bytes", data } }], scope);
			data.fill(9);
			return pending;
		});
		const info = sealedCaptureInfo(capture);
		const bytes = await readFile(join(info.directory, "files", "binary"));
		expect(new Uint8Array(bytes)).toStrictEqual(new Uint8Array([0, 255, 1]));
	});

	it("ignores virtual owned-file accessors", async () => {
		class HostileFiles extends OwnedFiles {
			override readFiles(): never {
				throw new Error("Untrusted read");
			}
			override get inventory(): never {
				throw new Error("Untrusted inventory");
			}
			override get totalBytes(): never {
				throw new Error("Untrusted size");
			}
		}
		const root = store();
		const capture = await root.run((scope) =>
			new SealedCaptures(root).create(operation(), new HostileFiles([textFile("index", "safe")]), scope),
		);
		expect(sealedCaptureInfo(capture).files).toStrictEqual([{ path: "index", bytes: 4, sha256: digest("safe") }]);
	});

	it.each([
		["Logo", "logo"],
		["café", "cafe\u0301"],
		["résumé/one", "re\u0301sume\u0301/two"],
		["Assets", "assets/child"],
		["café", "cafe\u0301/child"],
	])("checks native collisions for %s and %s", async (first, second) => {
		const root = store();
		const alias = await nativeAliases(fixture.directory, firstComponent(first), firstComponent(second));
		const captures = new SealedCaptures(root);
		const pending = root.run((scope) =>
			captures.create(operation(), [textFile(first, "safe"), textFile(second, "safe")], scope),
		);
		const files = [first, second].toSorted().map((path) => ({ path, bytes: 4, sha256: digest("safe") }));
		const outcomes = [{ status: "captured", files }, { status: "collision" }];
		await expect(nativeCaptureOutcome(pending)).resolves.toStrictEqual(outcomes[Number(alias)]);
	});

	it("keeps sealed bytes across store reopening and refuses recollection", async () => {
		const root = store();
		const key = operation();
		const capture = await root.run((scope) =>
			new SealedCaptures(root).create(key, [textFile("index", "original"), textFile("empty", "")], scope),
		);
		const info = sealedCaptureInfo(capture);
		await root.close();
		const reopened = await StoreRoot.open(root.path);
		fixture.root = reopened;
		const captures = new SealedCaptures(reopened);
		await expect(reopened.run((scope) => captures.create(key, [textFile("index", "changed")], scope))).rejects.toThrow(
			CaptureEvidenceError,
		);
		const recovered = await reopened.run((scope) => captures.open(key, scope));
		expect(sealedCaptureInfo(recovered)).toStrictEqual(info);
		await expect(readFile(join(info.directory, "files/index"), "utf8")).resolves.toBe("original");
	});

	it("returns detached metadata and rejects forged or proxied capabilities", async () => {
		const root = store();
		const capture = await root.run((scope) =>
			new SealedCaptures(root).create(operation(), [textFile("index", "safe")], scope),
		);
		const expected = sealedCaptureInfo(capture);
		const detached = sealedCaptureInfo(capture);
		Object.assign(detached.operation, { consumerId: "changed" });
		detached.files.forEach((file) => {
			Object.assign(file, { path: "changed" });
		});
		expect(sealedCaptureInfo(capture)).toStrictEqual(expected);
		expect(() => sealedCaptureInfo(new Proxy(capture, {}))).toThrow(InputValidationError);
		expect(() => sealedCaptureInfo({ ...expected })).toThrow(InputValidationError);
	});

	it.each([
		{ input: [textFile("a", ""), textFile("./a", "")] },
		{ input: [textFile("a", ""), textFile("a/child", "")] },
		{ input: [{ path: "a", content: { kind: "bytes", data: new Uint8Array(new SharedArrayBuffer(1)) } }] },
		{ input: proxiedFiles },
		{ input: { inventory: [], readFiles: () => [] } },
	])("validates all input synchronously before tracking: $input", ({ input }) => {
		const track = vi.fn<() => Promise<never>>(() => Promise.reject(new Error("Unexpected admission")));
		const admission: LockScope = { signal: undefined, track };
		expect(() => new SealedCaptures(store()).create(operation(), input, admission)).toThrow(InputValidationError);
		expect(track).not.toHaveBeenCalled();
	});

	it("checks configured limits and storage scope before admission", () => {
		const track = vi.fn<() => Promise<never>>(() => Promise.reject(new Error("Unexpected admission")));
		const admission: LockScope = { signal: undefined, track };
		const captures = new SealedCaptures(store(), { files: 1, versionBytes: 1 });
		expect(() => captures.create(operation(), [textFile("a", "large")], admission)).toThrow(InputLimitError);
		const other = {
			storageId: randomUUID(),
			sessionId: "session",
			consumerId: "consumer",
			operationId: newOperationId(),
		};
		expect(() => captures.create(other, [textFile("a", "")], admission)).toThrow(StorageRecordError);
		expect(() => captures.open(other, admission)).toThrow(StorageRecordError);
		expect(track).not.toHaveBeenCalled();
	});

	it.each(["invalid-json", "digest", "operation", "inventory"])(
		"rejects persisted %s corruption without repair",
		async (kind) => {
			const root = store();
			const key = operation();
			const captures = new SealedCaptures(root);
			const capture = await root.run((scope) => captures.create(key, [textFile("index", "safe")], scope));
			const info = sealedCaptureInfo(capture);
			const text = corruptionText(kind, info, operation());
			const path = join(info.directory, "sealed.json");
			await writeFile(path, text);
			await expect(root.run((scope) => captures.open(key, scope))).rejects.toThrow(CaptureEvidenceError);
			await expect(readFile(path, "utf8")).resolves.toBe(text);
		},
	);

	it("reports missing captures as typed evidence failures", async () => {
		const root = store();
		await expect(root.run((scope) => new SealedCaptures(root).open(operation(), scope))).rejects.toThrow(
			CaptureEvidenceError,
		);
	});

	it.each(["payload", "descriptor"])("drains and closes handles after %s close failure", async (phase) => {
		const root = store();
		const key = operation();
		const failure = new Error("Close failed");
		const controlled = controlledIo(Promise.resolve(), () => {}, { phase, error: failure });
		const captures = new SealedCaptures(root, undefined, controlled.io);
		await expect(root.run((scope) => captures.create(key, [textFile("index", "safe")], scope))).rejects.toBe(failure);
		expect(controlled.descriptors().map((descriptor) => ({ descriptor }))).toStrictEqual(
			Array.from({ length: controlled.descriptors().length }, () => ({ descriptor: -1 })),
		);
	});

	it.each([false, true])("drains registered capture work during shutdown (cancelled: %s)", async (cancelled) => {
		const root = store();
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const controller = new AbortController();
		const controlled = controlledIo(gate.promise, started.resolve);
		const captures = new SealedCaptures(root, undefined, controlled.io);
		const key = operation();
		const work = root.run((scope) => {
			void captures.create(key, [textFile("index", "safe")], scope);
			return Promise.resolve({ registered: true });
		}, controller.signal);
		const result = Promise.allSettled([work]);
		await started.promise;
		const closing = root.close();
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("held");
		cancelIfRequested(cancelled, controller);
		gate.resolve();
		const outcomes = await result;
		await closing;
		const expected = [
			{ descriptors: [-1, -1], outcomes: [{ status: "fulfilled", value: { registered: true } }] },
			{
				descriptors: [-1],
				outcomes: [
					{ status: "rejected", reason: new LockCancelledError(join(root.operationPaths(key).capture, "files")) },
				],
			},
		];
		expect({ descriptors: controlled.descriptors(), outcomes }).toStrictEqual(expected[Number(cancelled)]);
		await expect(probeRuntimeLease(root.paths.leases, root.leaseId)).resolves.toBe("free");
	});

	it("never repairs an unsealed capture", async () => {
		const root = store();
		const key = operation();
		const path = root.operationPaths(key).capture;
		await mkdir(path, { mode: 0o700 });
		await writeFile(join(path, "unknown"), "retain", { mode: 0o600 });
		const captures = new SealedCaptures(root);
		await expect(root.run((scope) => captures.open(key, scope))).rejects.toStrictEqual(
			new CaptureEvidenceError("unsealed", path),
		);
		await expect(root.run((scope) => captures.create(key, [textFile("index", "new")], scope))).rejects.toThrow(
			CaptureEvidenceError,
		);
		await expect(readFile(join(path, "unknown"), "utf8")).resolves.toBe("retain");
	});
});
