import { fork } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { fixedDataFields } from "../../src/domain/input-errors.ts";
import { BindingCreates } from "../../src/storage/binding-creates.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { createTestProcess } from "../harness/process.ts";
import { createInput, createRecord, CreateProtocol, draftTree } from "./binding-create-fixtures.ts";
import { withReferenceStore } from "./retained-reference-fixtures.ts";

function materialisingDirectory(message: unknown): string {
	const fields = fixedDataFields(message, [["status", "directory"]]);
	const directory = fields.get("directory");
	if (fields.get("status") !== "materialising" || typeof directory !== "string") {
		throw new Error("Expected the materialising owner barrier");
	}
	return directory;
}

describe("binding create killed-owner recovery", () => {
	it.each([{ format: "html", entryFile: "index.html" }] as const)(
		"retains all reserved IDs after killing the owner during $format materialisation",
		async ({ format, entryFile }) => {
			await withReferenceStore(async (root) => {
				const input = createInput(format);
				const child = createTestProcess(() =>
					fork(new URL("binding-create-owner.ts", import.meta.url), [root.path, JSON.stringify(input)], {
						execArgv: [],
						stdio: ["ignore", "ignore", "inherit", "ipc"],
					}),
				);
				const ready: Promise<readonly unknown[]> = once(child, "message");
				const exited: Promise<readonly unknown[]> = once(child, "exit");
				const [message] = await ready;
				const directory = materialisingDirectory(message);
				const reserved = await createRecord(root, input);
				const partial = await draftTree(directory);
				expect({ state: reserved.state, drafts: await readdir(root.paths.drafts), partial }).toStrictEqual({
					state: "reserved",
					drafts: [],
					partial: [
						{ path: "files", content: undefined },
						{ path: `files/${entryFile}`, content: "" },
					],
				});
				child.kill("SIGKILL");
				const [, signal] = await exited;
				const reopened = await StoreRoot.open(root.path);
				try {
					const gate = new CreateProtocol();
					const replay = await reopened.run((scope) => new BindingCreates(reopened, gate).create(input, scope));
					expect({
						signal,
						replay,
						record: await createRecord(reopened, input),
						consumed: gate.consumed,
						abandoned: await draftTree(directory),
						bytes: await readFile(join(replay.binding.draft.directory, entryFile), "utf8"),
					}).toStrictEqual({
						signal: "SIGKILL",
						replay: reserved.result,
						record: { ...reserved, state: "committed" },
						consumed: [{ origin: input.origin, result: reserved.result }],
						abandoned: partial,
						bytes: "",
					});
				} finally {
					await reopened.close();
				}
			});
		},
	);
});
