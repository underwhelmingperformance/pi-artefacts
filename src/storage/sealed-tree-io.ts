import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { finished } from "node:stream/promises";

import pMap from "p-map";

import { errorCause } from "./errors.ts";

export async function mapDrained<Value, Output>(
	values: readonly Value[],
	use: (value: Value) => Promise<Output>,
	concurrency = 8,
): Promise<readonly Output[]> {
	const failures: Error[] = [];
	const results = await pMap(
		values,
		async (value) => {
			if (failures.length > 0) {
				return [];
			}
			try {
				return [await use(value)];
			} catch (error) {
				failures.push(errorCause(error));
				return [];
			}
		},
		{ concurrency },
	);
	throwFailures(failures);
	return results.flat();
}

function throwFailures(failures: readonly Readonly<Error>[]): void {
	if (failures.length > 1) {
		throw new AggregateError(failures, "Sealed tree operations failed", { cause: failures[0] });
	}
	if (failures[0]) {
		throw errorCause(failures[0]);
	}
}

export async function withClosedHandle<Value>(
	handle: Readonly<Pick<FileHandle, "close">>,
	use: () => Promise<Value>,
): Promise<Value> {
	const [result] = await Promise.allSettled([Promise.try(use)]);
	const [closed] = await Promise.allSettled([Promise.try(() => handle.close())]);
	const failures = [result, closed].flatMap((outcome) =>
		outcome.status === "rejected" ? [errorCause(outcome.reason)] : [],
	);
	throwFailures(failures);
	if (result.status === "rejected") {
		throw errorCause(result.reason);
	}
	return result.value;
}

export async function writeComplete(handle: FileHandle, data: Readonly<Uint8Array>): Promise<void> {
	// Node's stream completes partial writes. The caller closes the handle separately so a close failure cannot
	// replace the original write error. A raw descriptor avoids the stream's additional FileHandle reference.
	const stream = createWriteStream("", { fd: handle.fd, autoClose: false, emitClose: false, start: 0 });
	const completion = finished(stream, { cleanup: true });
	stream.end(data);
	await completion;
}

/** The inclusive stream end bounds collection to maximum + 1 bytes, including concurrent growth. */
export function readBounded(handle: FileHandle, maximum: number): Promise<Uint8Array> {
	const stream = handle.createReadStream({ autoClose: false, start: 0, end: maximum });
	return buffer(stream);
}

export function byteDigest(data: Readonly<Uint8Array>): string {
	return createHash("sha256").update(data).digest("hex");
}
