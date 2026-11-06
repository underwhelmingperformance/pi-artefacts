import { readFile, readdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { errorCause } from "../../src/storage/errors.ts";
import { FileTreeIoError } from "../../src/storage/file-tree-errors.ts";
import { versionPreparationInfo } from "../../src/storage/version-envelopes.ts";
import {
	closingHandle,
	envelopeIo,
	envelopeReadIo,
	envelopeWriter,
	installationEvidence,
	withRejectedEnvelope,
} from "./version-envelope-fixtures.ts";

function beforeIntentIo(failure: Readonly<Error>) {
	const native = envelopeIo();
	return {
		...native,
		openExclusive: (path: string) =>
			basename(path) === "intent.json" ? Promise.reject(failure) : native.openExclusive(path),
	};
}

function interruptedEvidenceClose(name: string, failure: Readonly<Error>) {
	const state = { interrupted: false };
	const handles: FileHandle[] = [];
	const io = envelopeIo((path, handle) => {
		handles.push(handle);
		if (basename(path) === name && !state.interrupted) {
			state.interrupted = true;
			return Promise.resolve(
				closingHandle(handle, () => {
					throw errorCause(failure);
				}),
			);
		}
		return Promise.resolve();
	});
	return { io, descriptors: () => handles.map((handle) => handle.fd) };
}

function interruptMove(phase: string, failure: Readonly<Error>) {
	const native = envelopeWriter();
	const state = { interrupted: false };
	return {
		...native,
		movePayload: async (source: string, destination: string) => {
			if (!state.interrupted) {
				state.interrupted = true;
				if (phase === "after") {
					await native.movePayload(source, destination);
				}
				throw errorCause(failure);
			}
			await native.movePayload(source, destination);
		},
	};
}

function interruptFinalVerification(failure: Readonly<Error>) {
	const native = envelopeReadIo();
	const state = { payload: "" };
	const destination = envelopeIo((path, handle) => {
		if (basename(path) === "installed.json") {
			return Promise.resolve(
				closingHandle(handle, () => {
					state.payload = join(path, "..", "files", "index");
				}),
			);
		}
		return Promise.resolve();
	});
	return {
		destination,
		payloadRead: {
			openRead: (path: string) => {
				if (path === state.payload) {
					state.payload = "";
					return Promise.reject(failure);
				}
				return native.openRead(path);
			},
		},
	};
}

describe("version envelope installation interruptions", () => {
	it("keeps an empty ambiguous root when intent creation never starts", async () => {
		const failure = new Error("Intent open interrupted");
		const expected = new FileTreeIoError("intent.json", failure);
		await withRejectedEnvelope(
			async ({ root, envelopes, prepared }, claim, scope) => {
				await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(expected);
				const path = root.versionPath(claim.ref);
				await expect(readdir(path)).resolves.toStrictEqual([]);
				const staging = versionPreparationInfo(prepared);
				await expect(readFile(join(staging.directory, "index"), "utf8")).resolves.toBe("original");
				return expected;
			},
			{ destination: beforeIntentIo(failure) },
		);
	});

	it.each(["intent.json", "installed.json"])(
		"retries exact bytes after %s closes and reports failure",
		async (name) => {
			const failure = new Error("Evidence close interrupted");
			const controlled = interruptedEvidenceClose(name, failure);
			await withRejectedEnvelope(
				async ({ root, envelopes, prepared, capture }, claim, scope) => {
					await expect(envelopes.install(prepared, claim, scope)).rejects.toBe(failure);
					const installed = await envelopes.install(prepared, claim, scope);
					await expect(envelopes.inspect(capture, claim, scope)).resolves.toStrictEqual({
						status: "installed",
						info: installed,
					});
					const path = root.versionPath(claim.ref);
					const expected = JSON.stringify(installationEvidence(capture, claim));
					await expect(readFile(join(path, name), "utf8")).resolves.toStrictEqual(expected);
					expect(controlled.descriptors()).toStrictEqual([-1, -1, -1]);
					return failure;
				},
				{ destination: controlled.io },
			);
		},
	);

	it.each(["before", "after"])("replays an interruption %s the payload move without replacement", async (phase) => {
		const failure = new Error("Payload move interrupted");
		const writer = interruptMove(phase, failure);
		await withRejectedEnvelope(
			async ({ root, envelopes, prepared, capture }, claim, scope) => {
				await expect(envelopes.install(prepared, claim, scope)).rejects.toBe(failure);
				const installed = await envelopes.install(prepared, claim, scope);
				await expect(envelopes.inspect(capture, claim, scope)).resolves.toStrictEqual({
					status: "installed",
					info: installed,
				});
				const path = root.versionPath(claim.ref);
				await expect(readFile(join(path, "files/index"), "utf8")).resolves.toBe("original");
				return failure;
			},
			{ writer },
		);
	});

	it("retains installed bytes and complete evidence when final verification fails", async () => {
		const failure = new Error("Final verification interrupted");
		const io = interruptFinalVerification(failure);
		await withRejectedEnvelope(async ({ root, envelopes, prepared, capture }, claim, scope) => {
			await expect(envelopes.install(prepared, claim, scope)).rejects.toBe(failure);
			const path = root.versionPath(claim.ref);
			await expect(readFile(join(path, "files/index"), "utf8")).resolves.toBe("original");
			const installed = await envelopes.install(prepared, claim, scope);
			await expect(envelopes.inspect(capture, claim, scope)).resolves.toStrictEqual({
				status: "installed",
				info: installed,
			});
			return failure;
		}, io);
	});
});
