import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
	AgentSession,
	CreateAgentSessionRuntimeFactory,
	ExtensionFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	InteractiveMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { JsonObject, ReadonlyDeep } from "type-fest";

type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;
interface HostSdk {
	readonly VERSION: string;
	readonly createAgentSessionServices: typeof createAgentSessionServices;
	readonly createAgentSessionFromServices: typeof createAgentSessionFromServices;
	readonly createAgentSessionRuntime: typeof createAgentSessionRuntime;
	readonly getAgentDir: typeof getAgentDir;
	readonly InteractiveMode: typeof InteractiveMode;
	readonly SessionManager: typeof SessionManager;
	readonly SettingsManager: typeof SettingsManager;
}
function isHostSdk(value: unknown): value is HostSdk {
	return (
		typeof value === "object" &&
		value !== null &&
		"VERSION" in value &&
		typeof value.VERSION === "string" &&
		[
			"createAgentSessionServices",
			"createAgentSessionFromServices",
			"createAgentSessionRuntime",
			"getAgentDir",
			"InteractiveMode",
			"SessionManager",
			"SettingsManager",
		].every((name) => typeof Reflect.get(value, name) === "function")
	);
}
function isStreamModule(value: unknown): value is { readonly createAssistantMessageEventStream: () => Stream } {
	return (
		typeof value === "object" &&
		value !== null &&
		"createAssistantMessageEventStream" in value &&
		typeof value.createAssistantMessageEventStream === "function"
	);
}

export function toolValue(outcome: unknown, action: string) {
	assert.ok(typeof outcome === "object" && outcome !== null && "structuredContent" in outcome);
	const result = outcome.structuredContent;
	assert.ok(typeof result === "object" && result !== null && "value" in result);
	assert.ok("ok" in result && result.ok === true && "action" in result && result.action === action);
	return result.value;
}

export function packedHost(sdkUrl: string, directory: string) {
	return scriptedHost(sdkUrl, directory);
}

export async function scriptedHost(sdkUrl: string, directory: string, authoring?: ExtensionFactory | string) {
	const sdk: unknown = await import(sdkUrl);
	assert.ok(isHostSdk(sdk));
	assert.equal(sdk.VERSION, "1.10.0");
	const aiManifestPath = findPackageJSON("@earendil-works/pi-ai", sdkUrl);
	assert.ok(aiManifestPath !== undefined);
	const aiManifest: unknown = JSON.parse(await readFile(aiManifestPath, "utf8"));
	assert.ok(typeof aiManifest === "object" && aiManifest !== null && "exports" in aiManifest);
	const aiExports = aiManifest.exports;
	assert.ok(typeof aiExports === "object" && aiExports !== null && "." in aiExports);
	const aiEntry = aiExports["."];
	assert.ok(
		typeof aiEntry === "object" && aiEntry !== null && "import" in aiEntry && typeof aiEntry.import === "string",
	);
	const ai: unknown = await import(pathToFileURL(resolve(dirname(aiManifestPath), aiEntry.import)).href);
	assert.ok(isStreamModule(ai));
	const packageRoot = dirname(fileURLToPath(import.meta.resolve("pi-artefacts/package.json")));
	const cwd = join(directory, "workspace");
	const agentDir = join(directory, "agent");
	assert.equal(sdk.getAgentDir(), agentDir);
	assert.notEqual(process.cwd(), cwd);
	await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agentDir, { recursive: true })]);
	const factory: CreateAgentSessionRuntimeFactory = async (input) => {
		const services = await sdk.createAgentSessionServices({
			cwd: input.cwd,
			agentDir: input.agentDir,
			settingsManager: sdk.SettingsManager.inMemory(
				{
					compaction: { enabled: false },
					retry: { enabled: false },
					cacheWarming: "off",
					packages: [packageRoot],
				},
				{ projectTrusted: false },
			),
			resourceLoaderOptions: {
				noExtensions: authoring !== undefined,
				additionalExtensionPaths: typeof authoring === "string" ? [authoring] : [],
				noPromptTemplates: true,
				noThemes: true,
				agentsFilesOverride: () => ({ agentsFiles: [] }),
				extensionFactories: [
					...(typeof authoring === "function" ? [authoring] : []),
					(pi) => {
						pi.registerProvider("packed-fixture", {
							api: "openai-completions",
							apiKey: "offline-fixture",
							baseUrl: "http://invalid.local",
							models: [
								{
									id: "scripted",
									name: "Scripted",
									reasoning: false,
									input: ["text"],
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
									contextWindow: 100_000,
									maxTokens: 1000,
								},
							],
							streamSimple() {
								throw new Error("Packed fixture must not request a model response");
							},
						});
					},
				],
			},
		});
		assert.deepEqual(services.diagnostics, []);
		const skills = services.resourceLoader.getSkills();
		assert.deepEqual(skills.diagnostics, []);
		assert.deepEqual(
			skills.skills.map(({ name, filePath, baseDir, disableModelInvocation }) => ({
				name,
				filePath,
				baseDir,
				disableModelInvocation,
			})),
			[
				{
					name: "artefacts-authoring",
					filePath: join(packageRoot, "resources/skills/artefacts-authoring/SKILL.md"),
					baseDir: join(packageRoot, "resources/skills/artefacts-authoring"),
					disableModelInvocation: false,
				},
			],
		);
		const loaded = services.resourceLoader.getExtensions();
		assert.deepEqual(loaded.errors, []);
		assert.deepEqual(
			loaded.extensions
				.filter((extension) => extension.path.startsWith(packageRoot))
				.map((extension) => ({
					path: extension.path,
					origin: extension.sourceInfo.origin,
					baseDir: extension.sourceInfo.baseDir,
					changelogPath: extension.sourceInfo.changelogPath,
					tools: [...extension.tools.keys()],
					commands: [...extension.commands.keys()],
				})),
			authoring === undefined
				? [
						{
							path: join(packageRoot, "src/extension.ts"),
							origin: "package",
							baseDir: packageRoot,
							changelogPath: join(packageRoot, "CHANGELOG.md"),
							tools: ["artefact", "artefact_data"],
							commands: ["artefacts", "artefacts-review"],
						},
					]
				: [],
		);
		const model = services.modelRuntime.getModel("packed-fixture", "scripted");
		assert.ok(model !== undefined);
		return {
			...(await sdk.createAgentSessionFromServices({
				services,
				model,
				sessionManager: input.sessionManager,
				noTools: "builtin",
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};

	const toolStream = (
		id: string,
		args: ReadonlyDeep<JsonObject>,
		name: "artefact" | "artefact_data" = "artefact",
		reply = "Finished",
	): AgentSession["agent"]["streamFunction"] => {
		let called = false;
		return (model) => {
			const stream = ai.createAssistantMessageEventStream();
			const reason = called ? "stop" : "toolUse";
			stream.push({
				type: "done",
				reason,
				message: {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: called ? [{ type: "text", text: reply }] : [{ type: "toolCall", id, name, arguments: args }],
					stopReason: reason,
					timestamp: 1,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			});
			called = true;
			return stream;
		};
	};
	return { sdk, cwd, agentDir, factory, toolStream };
}
