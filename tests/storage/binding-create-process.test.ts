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

async function failedCreateOwner(root: StoreRoot, mode: "awaited" | "detached") {
	const child = createTestProcess(() =>
		fork(
			new URL("binding-create-detached-owner.ts", import.meta.url),
			[root.path, JSON.stringify(createInput()), mode],
			{ execArgv: [], env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe", "ipc"] },
		),
	);
	const exited = once(child, "close");
	if (!child.stdout || !child.stderr) {
		throw new Error("Expected captured binding create owner output");
	}
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	await exited;
	return { code: child.exitCode ?? undefined, signal: child.signalCode ?? undefined, stdout, stderr };
}

describe("binding create owned failure observation", () => {
	it.each(["awaited", "detached"] as const)(
		"propagates %s CREATE failure through its enclosing root without an unhandled rejection",
		async (mode) => {
			await withReferenceStore(async (root) => {
				await expect(failedCreateOwner(root, mode)).resolves.toStrictEqual({
					code: 0,
					signal: undefined,
					stdout: "Original CREATE failure retained; native child drained; fences and lease free.\n",
					stderr: "",
				});
			});
		},
	);
});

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
