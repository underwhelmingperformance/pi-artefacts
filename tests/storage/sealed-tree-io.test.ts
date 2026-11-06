import fs from "node:fs";
import type { ReadStream } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mapDrained, readBounded, withClosedHandle, writeComplete } from "../../src/storage/sealed-tree-io.ts";

type NativeWrite = (
	descriptor: number,
	data: Readonly<NodeJS.ArrayBufferView>,
	offset: number,
	length: number,
	position: number,
	completion: (
		error: Readonly<NodeJS.ErrnoException> | null,
		bytes: number,
		data: Readonly<NodeJS.ArrayBufferView>,
	) => void,
) => void;
const writes: { write: NativeWrite } = fs;

function failingByteOperation(kind: string, handle: FileHandle, primary: Readonly<Error>): () => Promise<unknown> {
	if (kind === "read") {
		vi.spyOn(handle, "read").mockRejectedValue(primary);
		return () => readBounded(handle, 1);
	}
	vi.spyOn(writes, "write").mockImplementation((_descriptor, data, _offset, _length, _position, completion) => {
		process.nextTick(completion, primary, 0, data);
	});
	return () => writeComplete(handle, new Uint8Array([1]));
}

async function aggregateFailure(pending: Promise<unknown>): Promise<AggregateError> {
	try {
		await pending;
	} catch (error) {
		if (error instanceof AggregateError) {
			return error;
		}
		throw error;
	}
	throw new Error("Expected aggregate failure");
}

function blockedWork() {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const primary = new Error("First failure");
	const secondary = new Error("Later failure");
	const failures = new Map([
		[0, primary],
		[1, secondary],
	]);
	let active = 0;
	let count = 0;
	let maximum = 0;
	return {
		gate,
		started,
		primary,
		secondary,
		snapshot: () => ({ active, maximum, count }),
		use: async (index: number) => {
			active += 1;
			count += 1;
			maximum = Math.max(maximum, active);
			if (count === 8) {
				started.resolve();
			}
			await gate.promise;
			active -= 1;
			const failure = failures.get(index);
			if (failure) {
				throw failure;
			}
			return index;
		},
	};
}

describe("sealed tree byte I/O", () => {
	const fixture = { directory: "" };
	beforeEach(async () => {
		fixture.directory = await mkdtemp(join(tmpdir(), "artefacts-tree-io-"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(fixture.directory, { recursive: true, force: true });
	});

	it.each([0, 1, 4, 100])("bounds stream reads to expected bytes plus one (%i)", async (maximum) => {
		const path = join(fixture.directory, "file");
		await writeFile(path, new Uint8Array(100).fill(7));
		const handle = await open(path, "r");
		const streams: ReadStream[] = [];
		const createStream = handle.createReadStream.bind(handle);
		vi.spyOn(handle, "createReadStream").mockImplementation((options) => {
			const stream = createStream(options);
			streams.push(stream);
			return stream;
		});
		const data = await withClosedHandle(handle, () => readBounded(handle, maximum));
		const [stream] = streams;
		expect({ bytes: data.byteLength, descriptor: handle.fd, destroyed: stream?.destroyed }).toStrictEqual({
			bytes: Math.min(100, maximum + 1),
			descriptor: -1,
			destroyed: true,
		});
	});

	it.each([1, 2])("completes native partial writes of at most %i bytes", async (maximum) => {
		const original = writes.write;
		vi.spyOn(writes, "write").mockImplementation((descriptor, data, offset, length, position, completion) => {
			original(descriptor, data, offset, Math.min(length, maximum), position, completion);
		});
		const path = join(fixture.directory, "file");
		const handle = await open(path, "wx", 0o600);
		const bytes = new Uint8Array([0, 255, 1, 2, 3]);
		await withClosedHandle(handle, () => writeComplete(handle, bytes));
		const actual = await readFile(path);
		expect({ bytes: new Uint8Array(actual), descriptor: handle.fd }).toStrictEqual({ bytes, descriptor: -1 });
	});

	it("fails boundedly on zero-progress native writes and closes the handle", async () => {
		const original = writes.write;
		const writing = vi
			.spyOn(writes, "write")
			.mockImplementation((descriptor, data, offset, _length, position, completion) => {
				original(descriptor, data, offset, 0, position, completion);
			});
		const handle = await open(join(fixture.directory, "file"), "wx", 0o600);
		await expect(withClosedHandle(handle, () => writeComplete(handle, new Uint8Array([1])))).rejects.toThrow(Error);
		expect({ calls: writing.mock.calls.length, descriptor: handle.fd }).toStrictEqual({ calls: 6, descriptor: -1 });
	});

	it.each(["read", "write"])("preserves primary and close Error identities for %s failures", async (kind) => {
		const primary = new Error(`${kind} failed`);
		const secondary = new Error("Close failed");
		const handle = await open(join(fixture.directory, "file"), "wx", 0o600);
		const close = handle.close.bind(handle);
		vi.spyOn(handle, "close").mockImplementation(async () => {
			await close();
			throw secondary;
		});
		const operation = withClosedHandle(handle, failingByteOperation(kind, handle, primary));
		await expect(operation).rejects.toStrictEqual(
			new AggregateError([primary, secondary], "Sealed tree operations failed", { cause: primary }),
		);
		const failure = await aggregateFailure(operation);
		const errors: readonly unknown[] = failure.errors;
		const [first, second] = errors;
		expect({ cause: failure.cause === primary, first: first === primary, second: second === secondary }).toStrictEqual({
			cause: true,
			first: true,
			second: true,
		});
		expect({ descriptor: handle.fd }).toStrictEqual({ descriptor: -1 });
	});

	it("bounds concurrency and drains started siblings before returning primary-first errors", async () => {
		const work = blockedWork();
		const { gate, started, primary, secondary } = work;
		const pending = mapDrained(
			Array.from({ length: 20 }, (_value, index) => index),
			work.use,
		);
		const observed = Promise.allSettled([pending]);
		await started.promise;
		expect(work.snapshot()).toStrictEqual({ active: 8, maximum: 8, count: 8 });
		gate.resolve();
		const failure = await aggregateFailure(pending);
		const errors: readonly unknown[] = failure.errors;
		const [first, second] = errors;
		expect({
			failure,
			cause: failure.cause === primary,
			first: first === primary,
			second: second === secondary,
		}).toStrictEqual({
			failure: new AggregateError([primary, secondary], "Sealed tree operations failed", { cause: primary }),
			cause: true,
			first: true,
			second: true,
		});
		await observed;
		expect(work.snapshot()).toStrictEqual({ active: 0, maximum: 8, count: 8 });
	});
});
