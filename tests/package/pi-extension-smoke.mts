import assert from "node:assert/strict";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
	AgentSession,
	CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

import type { KernelLocks } from "../../src/storage/kernel-lock.ts";

type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;
interface HostSdk {
	readonly VERSION: string;
	readonly createAgentSessionServices: typeof createAgentSessionServices;
	readonly createAgentSessionFromServices: typeof createAgentSessionFromServices;
	readonly createAgentSessionRuntime: typeof createAgentSessionRuntime;
	readonly getAgentDir: typeof getAgentDir;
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
			"SessionManager",
			"SettingsManager",
		].every((name) => typeof Reflect.get(value, name) === "function")
	);
}
function isLockModule(value: unknown): value is { readonly KernelLocks: typeof KernelLocks } {
	return (
		typeof value === "object" && value !== null && "KernelLocks" in value && typeof value.KernelLocks === "function"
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

// The consumer supplies the released host through its public export, not a package dependency.
const [sdkUrl, directory] = process.argv.slice(2);
assert.ok(sdkUrl !== undefined && directory !== undefined);
const sdk: unknown = await import(sdkUrl);
assert.ok(isHostSdk(sdk));
assert.equal(sdk.VERSION, "1.5.0");
const aiManifestPath = findPackageJSON("@earendil-works/pi-ai", sdkUrl);
assert.ok(aiManifestPath !== undefined);
const aiManifest: unknown = JSON.parse(await readFile(aiManifestPath, "utf8"));
assert.ok(typeof aiManifest === "object" && aiManifest !== null && "exports" in aiManifest);
const aiExports = aiManifest.exports;
assert.ok(typeof aiExports === "object" && aiExports !== null && "." in aiExports);
const aiEntry = aiExports["."];
assert.ok(typeof aiEntry === "object" && aiEntry !== null && "import" in aiEntry && typeof aiEntry.import === "string");
const ai: unknown = await import(pathToFileURL(resolve(dirname(aiManifestPath), aiEntry.import)).href);
assert.ok(isStreamModule(ai));
const packageRoot = dirname(fileURLToPath(import.meta.resolve("pi-artefacts/package.json")));
const cwd = join(directory, "workspace");
const agentDir = join(directory, "agent");
assert.equal(sdk.getAgentDir(), agentDir);
assert.notEqual(process.cwd(), cwd);
await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agentDir, { recursive: true })]);
const errors: unknown[] = [];
const configuration: unknown[] = [];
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
			noPromptTemplates: true,
			noThemes: true,
			agentsFilesOverride: () => ({ agentsFiles: [] }),
			extensionFactories: [
				(pi) => {
					pi.registerProvider("packed-fixture", {
						api: "openai-completions",
						apiKey: "offline-fixture",
						baseUrl: "http://invalid.local",
						models: [
							{
								id: "fixture",
								name: "Fixture",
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
		[
			{
				path: join(packageRoot, "src/extension.ts"),
				origin: "package",
				baseDir: packageRoot,
				changelogPath: join(packageRoot, "CHANGELOG.md"),
				tools: ["artefact"],
				commands: ["artefacts"],
			},
		],
	);
	const model = services.modelRuntime.getModel("packed-fixture", "fixture");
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
const runtime = await sdk.createAgentSessionRuntime(factory, {
	cwd: join(cwd, "child", ".."),
	agentDir,
	sessionManager: sdk.SessionManager.inMemory(cwd),
});
const { session } = runtime;
const storageRoot = join(agentDir, "artefacts");
const runtimeLeases = join(storageRoot, "leases");
const lockSource = new URL("dist/node/storage/kernel-lock.js", import.meta.resolve("pi-artefacts/package.json"));
const locks: unknown = await import(lockSource.href);
assert.ok(isLockModule(locks));
let leaseFile: string | undefined = void 0;
try {
	session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "custom") {
			configuration.push(event.message.details);
		}
	});
	await session.bindExtensions({
		mode: "json",
		onError: (error) => {
			errors.push(error);
		},
	});
	assert.deepEqual(session.getActiveToolNames(), ["artefact"]);
	const outcomes: unknown[] = [];
	session.subscribe((event) => {
		if (event.type === "tool_execution_end") {
			assert.equal(event.isError, false, JSON.stringify(event.result));
			outcomes.push(event.result);
		}
	});
	const invoke = async (id: string, args: Readonly<Record<string, string>>): Promise<void> => {
		let called = false;
		session.agent.streamFunction = (model) => {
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
					content: called
						? [{ type: "text", text: "Finished" }]
						: [{ type: "toolCall", id, name: "artefact", arguments: args }],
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
		await session.prompt("Exercise the packed artefact tool");
	};
	await invoke("packed-create", {
		action: "create",
		format: "html",
		title: "Packed artefact",
		description: "Benign HTML fixture",
	});
	await invoke("packed-list", { action: "list", scope: "workspace" });
	assert.equal(outcomes.length, 2);
	const [, listed] = outcomes;
	assert.ok(typeof listed === "object" && listed !== null && "structuredContent" in listed);
	const structured = listed.structuredContent;
	assert.ok(typeof structured === "object" && structured !== null && "value" in structured);
	const { value } = structured;
	assert.ok(typeof value === "object" && value !== null && "items" in value && Array.isArray(value.items));
	assert.equal(value.items.length, 1);
	const item: unknown = value.items[0];
	assert.ok(typeof item === "object" && item !== null && "workspaceId" in item && "title" in item);
	assert.deepEqual(
		{ workspaceId: item.workspaceId, title: item.title },
		{
			workspaceId: resolve(cwd),
			title: "Packed artefact",
		},
	);
	await session.prompt("/artefacts config");
	assert.deepEqual(configuration, [
		{
			schemaVersion: 1,
			ok: true,
			action: "view",
			configuration: {
				agentFile: join(agentDir, "artefacts.json"),
				agent: { schemaVersion: 1 },
				effective: { storageRoot, source: "default" },
				activeStorageRoot: storageRoot,
				reloadRequired: false,
			},
		},
	]);
	const leases = await readdir(runtimeLeases);
	assert.equal(leases.length, 1);
	[leaseFile] = leases;
	assert.ok(leaseFile !== undefined);
	assert.equal(await new locks.KernelLocks().probe(join(runtimeLeases, leaseFile)), "held");
} finally {
	await runtime.dispose();
}
assert.ok(leaseFile !== undefined);
assert.equal(await new locks.KernelLocks().probe(join(runtimeLeases, leaseFile)), "free");
assert.deepEqual(errors, []);
console.log(
	JSON.stringify({
		packageEntry: true,
		skill: true,
		authoring: true,
		configuration: true,
		workspace: true,
		leaseReleased: true,
	}),
);
