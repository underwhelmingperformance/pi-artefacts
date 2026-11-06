import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { hasFileErrorCode } from "../../src/storage/atomic-errors.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { TreeVerificationError } from "../../src/storage/sealed-tree.ts";
import { VersionEnvelopeError } from "../../src/storage/version-envelopes.ts";
import { envelopeReadIo, withRejectedEnvelope } from "./version-envelope-fixtures.ts";

async function optionalText(path: string) {
	try {
		return { status: "found", text: await readFile(path, "utf8") };
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return { status: "missing" };
		}
		throw errorCause(error);
	}
}

async function payloadNames(path: string): Promise<readonly string[]> {
	try {
		return await readdir(path);
	} catch (error) {
		if (hasFileErrorCode(error, "ENOENT")) {
			return [];
		}
		throw errorCause(error);
	}
}

async function envelopeBytes(path: string) {
	const names = await readdir(path);
	const payload = await payloadNames(join(path, "files"));
	return {
		names: names.toSorted(),
		payload: payload.toSorted(),
		intent: await optionalText(join(path, "intent.json")),
		installed: await readFile(join(path, "installed.json"), "utf8"),
		bytes: await optionalText(join(path, "files/index")),
	};
}

function changeDuringRead() {
	const native = envelopeReadIo();
	const state = { path: "", intent: "", changed: false };
	return {
		arm: (path: string, intent: string) => {
			state.path = path;
			state.intent = intent;
		},
		read: {
			openRead: async (file: string) => {
				const handle = await native.openRead(file);
				if (file === join(state.path, "files/index") && !state.changed) {
					state.changed = true;
					await writeFile(join(state.path, "intent.json"), state.intent, { mode: 0o600 });
				}
				return handle;
			},
		},
	};
}

describe("completed version envelope integrity", () => {
	it.each([
		[
			"missing-files",
			(path: string) => rm(join(path, "files"), { recursive: true }),
			(path: string) => new VersionEnvelopeError("corrupt", path),
		],
		[
			"wrong-files",
			(path: string) => writeFile(join(path, "files/index"), "changed!", { mode: 0o600 }),
			(path: string) => new TreeVerificationError(join(path, "files/index")),
		],
		[
			"unknown",
			(path: string) => writeFile(join(path, "unknown"), "keep", { mode: 0o600 }),
			(path: string) => new VersionEnvelopeError("ambiguous", path),
		],
		[
			"missing-intent",
			(path: string) => rm(join(path, "intent.json")),
			(path: string) => new VersionEnvelopeError("ambiguous", path),
		],
		[
			"bad-installed",
			(path: string) => writeFile(join(path, "installed.json"), "{", { mode: 0o600 }),
			(path: string) => new VersionEnvelopeError("corrupt", join(path, "installed.json")),
		],
	])("rejects %s without repairing or deleting installed bytes", async (_kind, corrupt, failure) => {
		await withRejectedEnvelope(async ({ root, envelopes, prepared }, claim, scope) => {
			const installed = await envelopes.install(prepared, claim, scope);
			const path = root.versionPath(claim.ref);
			await corrupt(path);
			const before = await envelopeBytes(path);
			const expected = failure(path);
			await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(expected);
			await expect(envelopeBytes(installed.directory)).resolves.toStrictEqual(before);
			return expected;
		});
	});

	it("checks metadata identities again after verifying payload bytes", async () => {
		const controlled = changeDuringRead();
		await withRejectedEnvelope(
			async ({ envelopes, prepared }, claim, scope) => {
				const installed = await envelopes.install(prepared, claim, scope);
				const text = await readFile(join(installed.directory, "intent.json"), "utf8");
				const changed = text.replace(claim.operation.operationId, newOperationId());
				controlled.arm(installed.directory, changed);
				const expected = new TreeVerificationError(join(installed.directory, "intent.json"));
				await expect(envelopes.install(prepared, claim, scope)).rejects.toStrictEqual(expected);
				expect({
					intent: await readFile(join(installed.directory, "intent.json"), "utf8"),
					bytes: await readFile(join(installed.directory, "files/index"), "utf8"),
				}).toStrictEqual({ intent: changed, bytes: "original" });
				return expected;
			},
			{ payloadRead: controlled.read },
		);
	});
});
