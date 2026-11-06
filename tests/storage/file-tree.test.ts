import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { FileTreeCollisionError, FileTreeIoError } from "../../src/storage/file-tree-errors.ts";
import { FileTreeDestination } from "../../src/storage/file-tree.ts";
import type { FileTreeIo } from "../../src/storage/file-tree.ts";

interface WriteOutcome {
	readonly status: "created" | "collision";
	readonly path: string;
}

async function write(destination: Readonly<FileTreeDestination>, path: string, text: string): Promise<WriteOutcome> {
	try {
		const handle = await destination.openFile(path);
		try {
			await handle.writeFile(text);
		} finally {
			await handle.close();
		}
		return { status: "created", path };
	} catch (error) {
		if (error instanceof FileTreeCollisionError) {
			return { status: "collision", path: error.path };
		}
		throw error;
	}
}

function expectedOutcome(collision: boolean, path: string): WriteOutcome {
	return { status: collision ? "collision" : "created", path };
}

async function filesystemAliases(
	root: string,
	first: string,
	second: string,
	kind: "file" | "directory",
): Promise<boolean> {
	const probe = await mkdtemp(join(root, "probe-"));
	async function create(path: string): Promise<void> {
		if (kind === "directory") {
			await mkdir(path);
			return;
		}
		const handle = await open(path, "wx");
		await handle.close();
	}
	try {
		await create(join(probe, first));
		try {
			await create(join(probe, second));
			return false;
		} catch (error) {
			if (hasFileErrorCode(error, "EEXIST")) {
				return true;
			}
			throw error;
		}
	} finally {
		await rm(probe, { recursive: true, force: true });
	}
}

describe(FileTreeDestination, () => {
	const fixture = { root: "", directory: "" };
	beforeEach(async () => {
		fixture.root = await mkdtemp(join(tmpdir(), "artefacts-tree-"));
		fixture.directory = join(fixture.root, "tree");
		await mkdir(fixture.directory);
	});
	afterEach(async () => {
		await rm(fixture.root, { recursive: true, force: true });
	});

	it("never overwrites an existing file", async () => {
		const destination = new FileTreeDestination(fixture.directory);
		await expect(write(destination, "index.html", "original")).resolves.toStrictEqual({
			status: "created",
			path: "index.html",
		});
		expect({
			result: await write(destination, "index.html", "replacement"),
			text: await readFile(join(fixture.directory, "index.html"), "utf8"),
		}).toStrictEqual({
			result: { status: "collision", path: "index.html" },
			text: "original",
		});
	});

	it.each([
		["Logo.svg", "logo.svg"],
		["café", "cafe\u0301"],
		["ß", "ẞ"],
		["ab", "a\u200Db"],
		["Ⴀ", "ა"],
	])("uses actual filesystem equality for files %s and %s", async (first, second) => {
		const collision = await filesystemAliases(fixture.root, first, second, "file");
		const destination = new FileTreeDestination(fixture.directory);
		await write(destination, first, "original");
		expect({
			result: await write(destination, second, "second"),
			original: await readFile(join(fixture.directory, first), "utf8"),
		}).toStrictEqual({
			result: expectedOutcome(collision, second),
			original: "original",
		});
	});

	it.each([
		["Assets", "assets"],
		["café", "cafe\u0301"],
		["ab", "a\u200Db"],
		["Ⴀ", "ა"],
	])("does not silently merge directory spellings %s and %s", async (first, second) => {
		const collision = await filesystemAliases(fixture.root, first, second, "directory");
		const destination = new FileTreeDestination(fixture.directory);
		await write(destination, `${first}/one`, "original");
		expect({
			result: await write(destination, `${second}/two`, "second"),
			original: await readFile(join(fixture.directory, first, "one"), "utf8"),
		}).toStrictEqual({
			result: expectedOutcome(collision, collisionPath(collision, second)),
			original: "original",
		});
	});

	it("shares exact directory spellings between concurrent files", async () => {
		const destination = new FileTreeDestination(fixture.directory);
		const paths = ["Assets/nested/one", "Assets/nested/two", "Assets/three"];
		await expect(Promise.all(paths.map((path) => write(destination, path, path)))).resolves.toStrictEqual(
			paths.map((path) => ({ status: "created", path })),
		);
		await expect(
			Promise.all(paths.map((path) => readFile(join(fixture.directory, path), "utf8"))),
		).resolves.toStrictEqual(paths);
	});

	it.each([
		{ first: "Assets", second: "Assets/child" },
		{ first: "Assets/child", second: "Assets" },
	])("rejects file/directory conflicts from $first to $second", async ({ first, second }) => {
		const destination = new FileTreeDestination(fixture.directory);
		await write(destination, first, "original");
		expect({
			result: await write(destination, second, "replacement"),
			original: await readFile(join(fixture.directory, first), "utf8"),
		}).toStrictEqual({ result: { status: "collision", path: "Assets" }, original: "original" });
	});

	describe.each(["openExclusive", "createDirectory"] as const)("%s callback failures", (operation) => {
		const path = "assets/index.html";
		const errorPath = operation === "openExclusive" ? path : "assets";

		it.each([
			{ name: "native Error", create: () => new Error("I/O failed"), direct: true },
			{ name: "foreign Error", create: foreignError, direct: true },
			{ name: "revoked proxy", create: revokedProxy, direct: false },
			{ name: "hostile proxy", create: hostileProxy, direct: false },
			{ name: "Error with revoked prototype", create: errorWithRevokedPrototype, direct: true },
			{ name: "Error with throwing prototype", create: errorWithThrowingPrototype, direct: true },
			{ name: "Error with throwing code getter", create: errorWithThrowingCode, direct: true },
			{ name: "undefined", create: (): undefined => {}, direct: false },
			{ name: "null", create: (): unknown => JSON.parse("null"), direct: false },
			{ name: "number", create: () => 42, direct: false },
			{ name: "string", create: () => "failure", direct: false },
			{ name: "symbol", create: () => Symbol("failure"), direct: false },
			{ name: "bigint", create: () => 42n, direct: false },
		])("preserves the original $name", async ({ create, direct }) => {
			const failure: unknown = create();
			const destination = new FileTreeDestination(fixture.directory, rejectingIo(operation, failure));
			const error: unknown = await destination.openFile(path).catch(caughtFailure);
			expect(fileTreeFailureProjection(error, failure, direct)).toStrictEqual(
				expectedFileTreeFailure(errorPath, direct),
			);
		});

		it.each([
			{ name: "FileTreeIoError", ErrorType: FileTreeIoError },
			{ name: "FileTreeCollisionError", ErrorType: FileTreeCollisionError },
		])("passes through $name unchanged", async ({ ErrorType }) => {
			const failure = new ErrorType("original/path", new Error("original cause"));
			const destination = new FileTreeDestination(fixture.directory, rejectingIo(operation, failure));
			const error: unknown = await destination.openFile(path).catch(caughtFailure);
			expect({ same: error === failure }).toStrictEqual({ same: true });
		});

		it("does not inspect arbitrary exception proxies", async () => {
			const inspections: string[] = [];
			function fail(trap: string): never {
				inspections.push(trap);
				throw new Error("Unexpected exception inspection.");
			}
			const failure = new Proxy(
				{},
				{
					get: () => fail("get"),
					getPrototypeOf: () => fail("getPrototypeOf"),
					has: () => fail("has"),
				},
			);
			const destination = new FileTreeDestination(fixture.directory, rejectingIo(operation, failure));
			await destination.openFile(path).catch(caughtFailure);
			expect(inspections).toStrictEqual([]);
		});

		it("classifies genuine filesystem EEXIST failures from the callback", async () => {
			const { error, original } = await filesystemCollision(fixture.directory, operation, path);
			expect(fileTreeFailureProjection(error, original, true)).toStrictEqual({
				...expectedFileTreeFailure(errorPath, true),
				name: "FileTreeCollisionError",
			});
		});
	});
});

function revokedProxy(): object {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

function failInspection(): never {
	throw new Error("Exception proxies must not be inspected.");
}

function hostileProxy(): object {
	return new Proxy({}, { get: failInspection, getPrototypeOf: failInspection, has: failInspection });
}

function errorWithRevokedPrototype(): Error {
	const error = new Error("Original failure");
	Object.setPrototypeOf(error, revokedProxy());
	return error;
}

function errorWithThrowingPrototype(): Error {
	const error = new Error("Original failure");
	Object.setPrototypeOf(error, hostileProxy());
	return error;
}

function errorWithThrowingCode(): Error {
	return Object.defineProperty(new Error("Original failure"), "code", {
		get(): never {
			throw new Error("Classification failure must not replace the original.");
		},
	});
}

function collisionPath(collision: boolean, directory: string): string {
	return collision ? directory : `${directory}/two`;
}

function foreignError(): unknown {
	return new Script('new Error("foreign")').runInNewContext();
}

function caughtFailure(error: unknown): unknown {
	return error;
}

function rejectingIo(operation: keyof FileTreeIo, failure: unknown): FileTreeIo {
	return {
		createDirectory: async () => {},
		openExclusive: () => Promise.reject(new Error("Unexpected openExclusive call.")),
		[operation]: async () => {
			await Promise.resolve();
			throw failure;
		},
	};
}

interface FileTreeFailureProjection {
	readonly name: string;
	readonly message: string;
	readonly path: string;
	readonly directIdentity: boolean;
	readonly fallback: Readonly<{ message: string; hasCause: boolean; nestedIdentity: boolean }> | undefined;
}

function fileTreeFailureProjection(
	error: unknown,
	failure: unknown,
	direct: boolean,
): FileTreeFailureProjection | undefined {
	if (!(error instanceof FileTreeIoError)) {
		return undefined;
	}
	const { cause } = error;
	return {
		name: error.name,
		message: error.message,
		path: error.path,
		directIdentity: cause === failure,
		fallback:
			!direct && cause instanceof Error
				? {
						message: cause.message,
						hasCause: Object.hasOwn(cause, "cause"),
						nestedIdentity: cause.cause === failure,
					}
				: undefined,
	};
}

function expectedFileTreeFailure(path: string, direct: boolean): FileTreeFailureProjection {
	return {
		name: "FileTreeIoError",
		message: "Unable to create a destination path.",
		path,
		directIdentity: direct,
		fallback: direct
			? undefined
			: { message: "Filesystem operation threw a non-Error value.", hasCause: true, nestedIdentity: true },
	};
}

async function filesystemCollision(
	root: string,
	operation: keyof FileTreeIo,
	path: string,
): Promise<Readonly<{ error: unknown; original: unknown }>> {
	let original: unknown = undefined;
	const io: FileTreeIo = {
		createDirectory: async () => {},
		openExclusive: (destination) => open(destination, "wx"),
		[operation]: async () => {
			try {
				if (operation === "createDirectory") {
					await mkdir(root);
				} else {
					const handle = await open(join(root, path), "wx");
					await handle.close();
				}
			} catch (error) {
				original = error;
				throw error;
			}
			throw new Error("Expected an existing destination.");
		},
	};
	if (operation === "openExclusive") {
		await mkdir(join(root, "assets"));
		const handle = await open(join(root, path), "wx");
		await handle.close();
	}
	const destination = new FileTreeDestination(root, io);
	const error: unknown = await destination.openFile(path).catch(caughtFailure);
	return { error, original };
}
