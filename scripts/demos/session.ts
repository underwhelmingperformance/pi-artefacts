import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { JsonObject, ReadonlyDeep } from "type-fest";

import { scriptedHost, toolValue } from "../../tests/package/pi-host.mts";
import { captureTerminal } from "../../tests/pi/interactive-terminal-fixture.ts";

export const revisePrompt = "Add that explanation to the diagram and let me save my favourite phase.";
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

async function saveDraft(target: Readonly<ReturnType<typeof binding>>, html: string, versionDescription: string) {
	const { directory, draftId, ...selection } = target;
	await writeFile(join(directory, "index.html"), html);
	return {
		action: "publish",
		...selection,
		source: { kind: "draft", draftId },
		versionDescription,
	};
}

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

	async function invoke(
		question: string | (() => Promise<void>),
		reply: string,
		...steps: readonly ((result: unknown, messages: string) => Request | Promise<Request>)[]
	) {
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
			const request = await makeRequest(
				last ? toolValue(results.at(-1), last.action) : undefined,
				JSON.stringify(args[1].messages),
			);
			const stream = toolStream(`demo-${++serial}`, request, "artefact", reply);
			calls.push({ action: request.action, stream });
			return stream(...args);
		};
		try {
			if (typeof question === "string") {
				await session.prompt(question);
			} else {
				await question();
				await session.waitForIdle();
			}
			assert.equal(results.length, steps.length);
			const last = calls.at(-1);
			assert.ok(last);
			return toolValue(results.at(-1), last.action);
		} finally {
			unsubscribe();
		}
	}

	async function ask(submit: () => Promise<void>, question: string, privateNote: string, answer: string) {
		await invoke(submit, answer, (_result, messages) => {
			assert.ok(messages.includes(question));
			assert.ok(!messages.includes(privateNote));
			const batchId = /\bbatch_[a-f0-9-]+/u.exec(messages)?.[0];
			const annotationId = /\bannotation_[a-f0-9-]+/u.exec(messages)?.[0];
			assert.ok(batchId !== undefined && annotationId !== undefined);
			return { action: "answer", batchId, annotationId, text: answer };
		});
	}

	async function publish(html: string, image: Readonly<Buffer>, previous?: Readonly<ReturnType<typeof binding>>) {
		const save = async (result: unknown) => {
			const target = previous ?? binding(result);
			await writeFile(join(target.directory, "eclipse.png"), image);
			const description = previous ? "Explain the corona" : "Three phases of a solar eclipse";
			const request = await saveDraft(target, html, description);
			return previous ? { ...request, base_version: 1, app_data: true } : request;
		};
		return binding(
			await (previous
				? invoke(revisePrompt, "I added the corona and a button to remember your favourite phase.", save)
				: invoke(prompt, firstReply, create, save)),
		);
	}

	async function publishPage(title: string, description: string, html: string) {
		await invoke(
			`Publish “${title}” with the description “${description}”.`,
			`I published “${title}”.`,
			() => ({ action: "create", format: "html", title, description }),
			(result) => saveDraft(binding(result), html, description),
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
		publishPage,
		ask,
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
