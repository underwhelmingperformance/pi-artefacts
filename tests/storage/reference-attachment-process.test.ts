import { fork } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { fixedDataFields } from "../../src/domain/input-errors.ts";
import { ReferenceAttachments } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";
import { draftTree } from "./binding-create-fixtures.ts";
import { attachmentInput, attachmentRecord, AttachmentProtocol } from "./reference-attachment-fixtures.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

function materialisingDirectory(message: unknown): string {
	const fields = fixedDataFields(message, [["status", "directory"]]);
	const directory = fields.get("directory");
	if (fields.get("status") !== "materialising" || typeof directory !== "string") {
		throw new Error("Expected the materialising owner barrier");
	}
	return directory;
}

function completedResult(message: unknown): unknown {
	const fields = fixedDataFields(message, [["status", "result"]]);
	if (fields.get("status") !== "complete") {
		throw new Error("Expected the completed attachment");
	}
	return fields.get("result");
}

describe("reference attachment process recovery", () => {
	it("retains reserved identities after killing the owner during staged materialisation", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const child = createTestProcess(() =>
				fork(
					new URL("reference-attachment-owner.ts", import.meta.url),
					[root.path, JSON.stringify(input), "materialise"],
					{ execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] },
				),
			);
			const ready: Promise<readonly unknown[]> = once(child, "message");
			const exited: Promise<readonly unknown[]> = once(child, "exit");
			const [message] = await ready;
			const directory = materialisingDirectory(message);
			const reserved = await attachmentRecord(root, input);
			const partial = await draftTree(directory);
			expect({ state: reserved.state, drafts: await readdir(root.paths.drafts), partial }).toStrictEqual({
				state: "reserved",
				drafts: [],
				partial: [
					{ path: "files", content: undefined },
					{ path: "files/index.html", content: "original" },
				],
			});
			child.kill("SIGKILL");
			const [, signal] = await exited;
			const reopened = await StoreRoot.open(root.path);
			try {
				const gate = new AttachmentProtocol();
				const replay = await reopened.run((scope) => new ReferenceAttachments(reopened, gate).attach(input, scope));
				expect({
					signal,
					replay,
					record: await attachmentRecord(reopened, input),
					consumed: gate.consumed,
					abandoned: await draftTree(directory),
					bytes: await readFile(join(replay.binding.draft.directory, "index.html"), "utf8"),
				}).toStrictEqual({
					signal: "SIGKILL",
					replay: reserved.result,
					record: { ...reserved, state: "committed" },
					consumed: [{ origin: input.origin, result: reserved.result }],
					abandoned: partial,
					bytes: "original",
				});
			} finally {
				await reopened.close();
			}
		});
	});

	it("recovers a committed binding after owner death before its result is returned", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const child = createTestProcess(() =>
				fork(
					new URL("reference-attachment-owner.ts", import.meta.url),
					[root.path, JSON.stringify(input), "committed"],
					{ execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] },
				),
			);
			const ready: Promise<readonly unknown[]> = once(child, "message");
			const exited: Promise<readonly unknown[]> = once(child, "exit");
			const [message] = await ready;
			const fields = fixedDataFields(message, [["status"]]);
			expect(fields.get("status")).toBe("committed");
			const record = await attachmentRecord(root, input);
			child.kill("SIGKILL");
			const [, signal] = await exited;
			await writeFile(join(record.result.binding.draft.directory, "index.html"), "edited after commit");
			const gate = new AttachmentProtocol();
			gate.active = false;
			const replay = await root.run((scope) => new ReferenceAttachments(root, gate).attach(input, scope));
			expect({
				signal,
				state: record.state,
				replay,
				consumed: gate.consumed,
				text: await readFile(join(replay.binding.draft.directory, "index.html"), "utf8"),
			}).toStrictEqual({
				signal: "SIGKILL",
				state: "committed",
				replay: record.result,
				consumed: [],
				text: "edited after commit",
			});
		});
	});

	it("deduplicates identical requests across independent native-lock owners", async () => {
		await withReferenceStore(async (root) => {
			const source = await seedReferenceVersion(root);
			const input = attachmentInput(source.version.ref);
			const invoke = async () => {
				const child = createTestProcess(() =>
					fork(
						new URL("reference-attachment-owner.ts", import.meta.url),
						[root.path, JSON.stringify(input), "complete"],
						{ execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] },
					),
				);
				const ready: Promise<readonly unknown[]> = once(child, "message");
				const exited: Promise<readonly unknown[]> = once(child, "exit");
				const [message] = await ready;
				const [code] = await exited;
				return { code, result: completedResult(message) };
			};
			const outputs = await Promise.all([invoke(), invoke()]);
			const record = await attachmentRecord(root, input);
			expect({ outputs, drafts: await readdir(root.paths.drafts) }).toStrictEqual({
				outputs: [
					{ code: 0, result: record.result },
					{ code: 0, result: record.result },
				],
				drafts: [record.result.binding.draft.id],
			});
		});
	});
});
