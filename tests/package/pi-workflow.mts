import assert from "node:assert/strict";
import { on } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import type { JsonObject, ReadonlyDeep } from "type-fest";

import { captureTerminal } from "../pi/interactive-terminal-fixture.ts";
import { scriptedHost, toolValue } from "./pi-host.mts";

const [sdkUrl, directory, phase] = process.argv.slice(2);
assert.ok(sdkUrl !== undefined && directory !== undefined);
assert.ok(phase === "create" || phase === "reopen");
const { sdk, factory, toolStream, cwd, agentDir } = await scriptedHost(
	sdkUrl,
	directory,
	fileURLToPath(new URL("pi-workflow-extension.ts", import.meta.url)),
);
const sessions = join(directory, "sessions");
const original = join(directory, "original");
const header = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Harbour report</title>';
const initial = `${header}<h1>Harbour report</h1><p>The tide turns at ten.</p></html>`;
const revised = `${header}<h1>Revised harbour report</h1><p>The tide turns at noon.</p></html>`;
const screen = captureTerminal(160, 50);

type Invoke = (id: string, args: ReadonlyDeep<JsonObject> & { readonly action: string }) => Promise<unknown>;

async function startSession(open: () => SessionManager | Promise<SessionManager>) {
	const sessionManager = await open();
	const runtime = await sdk.createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager });
	const { session } = runtime;
	const invoke: Invoke = async (id, args) => {
		const results: unknown[] = [];
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "tool_execution_end") {
				assert.equal(event.toolCallId, id);
				assert.equal(event.isError, false);
				results.push(event.result);
			}
		});
		try {
			session.agent.streamFunction = toolStream(id, args);
			await session.prompt("Exercise the installed artefact tool");
			assert.equal(results.length, 1);
			return toolValue(results[0], args.action);
		} finally {
			unsubscribe();
		}
	};
	return { runtime, invoke, sessionManager };
}

function draftBinding(binding: unknown) {
	assert.ok(
		typeof binding === "object" && binding !== null && "id" in binding && "generation" in binding && "draft" in binding,
	);
	const { id, generation, draft } = binding;
	assert.ok(typeof id === "string" && typeof generation === "string" && typeof draft === "object" && draft !== null);
	assert.ok(
		"directory" in draft && typeof draft.directory === "string" && "id" in draft && typeof draft.id === "string",
	);
	assert.ok(resolve(draft.directory).startsWith(join(agentDir, "artefacts") + sep));
	return {
		bindingId: id,
		expectedBindingGeneration: generation,
		source: { kind: "draft", draftId: draft.id },
		entry: join(draft.directory, "index.html"),
	};
}

async function forkDraft() {
	const { runtime, invoke, sessionManager } = await startSession(() => sdk.SessionManager.create(cwd, original));
	try {
		await runtime.session.bindExtensions({ mode: "json" });
		const create = await invoke("author", {
			action: "create",
			format: "html",
			title: "Harbour report",
			description: "Tide times",
		});
		assert.ok(typeof create === "object" && create !== null && "binding" in create);
		const draft = draftBinding(create.binding);
		await writeFile(draft.entry, initial);
	} finally {
		await runtime.dispose();
	}
	const file = sessionManager.getSessionFile();
	assert.ok(file !== undefined);
	return sdk.SessionManager.forkFrom(file, cwd, sessions);
}

async function reopenSession() {
	const files = await readdir(sessions);
	const [file] = files;
	assert.ok(file !== undefined && files.length === 1 && file.endsWith(".jsonl"));
	return sdk.SessionManager.open(join(sessions, file), sessions);
}

async function publish(
	invoke: Invoke,
	draft: ReadonlyDeep<ReturnType<typeof draftBinding>>,
	version: 1 | 2,
	artefactId: string,
) {
	const { entry, ...request } = draft;
	const content = version === 1 ? initial : revised;
	assert.equal(await readFile(entry, "utf8"), content);
	const result = await invoke(`publish-${version}`, {
		action: "publish",
		...request,
		versionDescription: version === 1 ? "First edition" : "Correct the tide time",
		...(version === 1 ? {} : { base_version: 1 }),
	});
	assert.ok(typeof result === "object" && result !== null && "binding" in result);
	const { binding } = result;
	assert.ok(typeof binding === "object" && binding !== null && "selectedVersion" in binding);
	assert.ok("artefactId" in binding && binding.artefactId === artefactId);
	assert.deepEqual(binding.selectedVersion, { artefactId: binding.artefactId, version });
	const published = draftBinding(binding);
	assert.equal(published.bindingId, draft.bindingId);
	assert.notEqual(published.expectedBindingGeneration, draft.expectedBindingGeneration);
	return published;
}

type CleanupSession = Readonly<Pick<AgentSession, "prompt">>;

function waitFor(label: string) {
	return screen.frame((frame) => frame.includes(label));
}

async function removeCopy(session: CleanupSession, source: "draft" | "publication", titles: readonly string[]) {
	const publication = source === "publication";
	const first = waitFor(publication ? "Review publication staging files" : "Review temporary draft copies");
	const command = session.prompt(publication ? "/artefacts cleanup publications" : "/artefacts cleanup");
	const expectFrame = async (shown: Promise<string>) => {
		const result = await Promise.race([shown, command]);
		assert.ok(typeof result === "string", "Pi closed the cleanup picker before confirmation");
		return result;
	};
	await expectFrame(first);
	const choose = (input: string, label: string) => {
		const shown = waitFor(label);
		screen.input(input);
		return expectFrame(shown);
	};
	const review = await choose("\r", "> Keep capture");
	const evidence = publication ? "Staging files for" : "Temporary copy of";
	const title = titles.find((candidate) => review.includes(`${evidence} ${candidate}`));
	assert.ok(title !== undefined, `Expected ${evidence} followed by one of ${titles.join(", ")}`);
	await choose("\u001B[B", "> Delete capture");
	await choose("\r", "> Confirm deletion");
	const removed = waitFor(
		publication ? `Removed staging files for ${title}` : `Removed the temporary copy of ${title}`,
	);
	screen.input("\r");
	screen.input("d");
	await Promise.all([command, removed]);
	return title;
}

async function cleanup(session: CleanupSession, entry: string, artefactId: string) {
	const title = `Harbour report · ${artefactId.slice(-8)}`;
	await removeCopy(session, "draft", [title]);
	const drafts = waitFor("No temporary draft copies to remove in this session.");
	await Promise.all([session.prompt("/artefacts cleanup"), drafts]);
	const versions = [`${title} · published v1`, `${title} · published v2`];
	const removePublication = () => removeCopy(session, "publication", versions);
	const removed = [await removePublication(), await removePublication()];
	assert.deepEqual(removed.toSorted(), versions);
	const publications = waitFor("No publication staging files to remove in this session.");
	await Promise.all([session.prompt("/artefacts cleanup publications"), publications]);
	assert.equal(await readFile(entry, "utf8"), revised);
}

async function pairingInput(input: string, kind: "pairing-entry" | "paired") {
	const label =
		kind === "pairing-entry" ? "Pairing code: 1 of 8 characters entered" : "Browser paired. Continue in the browser.";
	const painted = screen.frame((frame) => frame.includes(label));
	screen.input(input);
	await painted;
	process.send?.({ kind, value: true });
}

const { runtime, invoke, sessionManager } = await startSession(phase === "create" ? forkDraft : reopenSession);
const mode = new sdk.InteractiveMode(runtime, {
	terminal: screen.terminal,
	tuiMode: "fullscreen",
	initialThemeSetting: "dark",
});
try {
	await mode.init();
	const bindings = await invoke(`bindings-${phase}`, { action: "bindings" });
	assert.ok(typeof bindings === "object" && bindings !== null && "items" in bindings && Array.isArray(bindings.items));
	assert.equal(bindings.items.length, 1);
	const binding: unknown = bindings.items[0];
	assert.ok(
		typeof binding === "object" &&
			binding !== null &&
			"artefactId" in binding &&
			typeof binding.artefactId === "string",
	);
	const draft = draftBinding(binding);
	if (phase === "create") {
		const published = await publish(invoke, draft, 1, binding.artefactId);
		await writeFile(published.entry, revised);
		await publish(invoke, published, 2, binding.artefactId);
	}
	assert.equal(await readFile(draft.entry, "utf8"), revised);
	const opened = await invoke(`open-${phase}`, {
		action: "open",
		viewer: "static",
		target: { kind: "binding", bindingId: draft.bindingId },
		launch: true,
	});
	assert.ok(typeof opened === "object" && opened !== null && !("url" in opened) && !("viewerId" in opened));
	assert.ok("launch" in opened && opened.launch === "opened");
	assert.ok("access" in opened && opened.access === "comment-controls");
	const sessionFile = sessionManager.getSessionFile();
	assert.ok(sessionFile !== undefined);
	const messages: AsyncIterable<readonly unknown[]> = on(process, "message", { close: ["disconnect"] });
	process.send?.({ kind: "ready", value: { sessionFile, artefactId: binding.artefactId } });
	let firstCharacter = false;
	for await (const [message] of messages) {
		if (typeof message === "string") {
			if (firstCharacter || message === "\r") {
				await pairingInput(message, firstCharacter ? "pairing-entry" : "paired");
				firstCharacter = false;
				continue;
			}
			screen.input(message);
			continue;
		}
		assert.ok(typeof message === "object" && message !== null);
		if ("stop" in message) {
			break;
		}
		if ("watchPairingEntry" in message) {
			firstCharacter = true;
			continue;
		}
		assert.ok("cleanup" in message && phase === "reopen");
		await cleanup(runtime.session, draft.entry, binding.artefactId);
		process.send?.({ kind: "cleaned", value: true });
	}
} finally {
	mode.stop();
	await runtime.dispose();
}
