import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { JsonObject, ReadonlyDeep } from "type-fest";

import { scriptedHost, toolValue } from "../../tests/package/pi-host.mts";
import { captureTerminal } from "../../tests/pi/interactive-terminal-fixture.ts";

export const firstReply = "Open A solar eclipse with /artefacts to try the three phases.";
export const prompt = "Generate me an artefact to explain how a solar eclipse works.";

function binding(result: unknown) {
	assert.ok(typeof result === "object" && result !== null && "binding" in result);
	const value = result.binding;
	assert.ok(typeof value === "object" && value !== null && "id" in value && "generation" in value && "draft" in value);
	const { id, generation, draft } = value;
	assert.ok(typeof id === "string" && typeof generation === "string" && typeof draft === "object" && draft !== null);
	assert.ok(
		"directory" in draft && typeof draft.directory === "string" && "id" in draft && typeof draft.id === "string",
	);
	return { bindingId: id, expectedBindingGeneration: generation, directory: draft.directory, draftId: draft.id };
}

type Request = ReadonlyDeep<JsonObject> & { readonly action: string };

const create = () => ({
	action: "create",
	format: "html",
	title: "A solar eclipse",
	description: "From first contact to emergence",
});

export async function startPi(home: string) {
	const { registerNativePiAuthoring } = await import("../../src/pi/native-authoring.ts");
	const { nodePiSavedPointIo } = await import("../../src/pi/saved-point-io.ts");
	const opened: string[] = [];
	const { sdk, factory, cwd, agentDir, toolStream } = await scriptedHost(
		import.meta.resolve("@earendil-works/pi-coding-agent"),
		home,
		(pi) => {
			registerNativePiAuthoring(pi, {
				composition: {
					nativeReview: { pointIo: nodePiSavedPointIo },
					staticPreview: {
						prepareLaunch: () => (url) => {
							opened.push(url);
							return { completion: Promise.resolve() };
						},
					},
				},
				viewerCommentTiming: {
					monotonicNow: () => performance.now(),
					scheduleExpiry: (expire, delayMs) => {
						const timer = setTimeout(expire, delayMs);
						return () => {
							clearTimeout(timer);
						};
					},
				},
			});
		},
	);
	const sessionManager = sdk.SessionManager.create(cwd, join(home, "sessions"));
	const runtime = await sdk.createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager });
	const { session } = runtime;
	session.settingsManager.setQuietStartup("header");
	const screen = captureTerminal(90, 25);
	let output = "";
	const mode = new sdk.InteractiveMode(runtime, {
		terminal: {
			...screen.terminal,
			write(data) {
				output += data;
				screen.terminal.write(data);
			},
		},
		tuiMode: "fullscreen",
		initialThemeSetting: "dark",
	});
	let serial = 0;

	async function invoke(question: string, ...steps: readonly ((result: unknown) => Request | Promise<Request>)[]) {
		const results: unknown[] = [];
		const calls: { action: string; stream: AgentSession["agent"]["streamFunction"] }[] = [];
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "tool_execution_end") {
				results.push(event.result);
			}
		});
		session.agent.streamFunction = async (...args) => {
			const makeRequest = steps[calls.length];
			const last = calls.at(-1);
			if (!makeRequest) {
				assert.ok(last);
				return last.stream(...args);
			}
			const request = await makeRequest(last ? toolValue(results.at(-1), last.action) : undefined);
			const stream = toolStream(
				`demo-${++serial}`,
				request,
				"artefact",
				question === prompt ? firstReply : "I added the corona and a button to remember your favourite phase.",
			);
			calls.push({ action: request.action, stream });
			return stream(...args);
		};
		try {
			await session.prompt(question);
			assert.equal(results.length, steps.length);
			const last = calls.at(-1);
			assert.ok(last);
			return toolValue(results.at(-1), last.action);
		} finally {
			unsubscribe();
		}
	}

	async function publish(html: string, image: Readonly<Buffer>, previous?: Readonly<ReturnType<typeof binding>>) {
		const save = async (result: unknown) => {
			const { directory, draftId, ...selection } = previous ?? binding(result);
			await writeFile(join(directory, "index.html"), html);
			await writeFile(join(directory, "eclipse.png"), image);
			return {
				action: "publish",
				...selection,
				source: { kind: "draft", draftId },
				versionDescription: previous ? "Explain the corona" : "Three phases of a solar eclipse",
				...(previous && { base_version: 1, app_data: true }),
			};
		};
		return binding(
			await (previous
				? invoke("Explain the corona and let the page remember my preferred phase locally. Publish a revision.", save)
				: invoke(prompt, create, save)),
		);
	}

	async function openedUrl(command: Promise<void>) {
		await command;
		const url = opened.shift();
		assert.ok(url !== undefined);
		return url;
	}
	return {
		screen,
		picker: () => openedUrl(session.prompt("/artefacts")),
		gallery: () => openedUrl(session.prompt("/artefacts gallery")),
		publish,
		init: () => mode.init(),
		drain() {
			const data = output;
			output = "";
			return data;
		},
		async [Symbol.asyncDispose]() {
			mode.stop();
			await runtime.dispose();
		},
	};
}
