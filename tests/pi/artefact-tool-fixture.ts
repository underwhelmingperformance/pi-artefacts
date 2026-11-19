import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionRuntimeFactory, ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { dataFields } from "../../src/domain/input-errors.ts";
import { loadOfflineLibraries } from "../../src/offline-libraries/catalogue.ts";
import type {
	registerPiAuthoringLifecycle,
	PiAuthoringComposition,
	PiAuthoringRuntime,
} from "../../src/pi/authoring-runtime.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import type { BindingCreateOptions } from "../../src/storage/binding-creates.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import type { StoreRootOptions } from "../../src/storage/store-root.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";

/** Resolve only the released public export of a dependency owned by the installed SDK. */
export async function loadSdkPublicExport(packageName: string, subpath = ".", wildcard?: string): Promise<unknown> {
	const packagePath = findPackageJSON(packageName, import.meta.resolve("@earendil-works/pi-coding-agent"));
	assert.ok(packagePath !== undefined);
	const manifest: unknown = JSON.parse(await readFile(packagePath, "utf8"));
	const entry = dataFields(dataFields(dataFields(manifest).get("exports")).get(subpath)).get("import");
	assert.ok(typeof entry === "string");
	return import(
		pathToFileURL(resolve(dirname(packagePath), wildcard === undefined ? entry : entry.replace("*", wildcard))).href
	);
}

export async function artefactToolFixture(
	register: (
		pi: Readonly<ExtensionAPI>,
		options: Parameters<typeof registerPiAuthoringLifecycle>[1],
	) => ReturnType<typeof registerPiAuthoringLifecycle>,
	options: {
		readonly create?: BindingCreateOptions;
		readonly store?: StoreRootOptions;
		readonly projector?: PiAuthoringComposition["createProjector"];
	} = {},
) {
	const directory = await mkdtemp(join(tmpdir(), "artefact-tool-"));
	const cwd = join(directory, "work");
	const agentDir = join(directory, "agent");
	await Promise.all([mkdir(cwd), mkdir(agentDir)]);
	const roots: StoreRoot[] = [];
	const errors: unknown[] = [];
	const state: { current?: () => PiAuthoringRuntime | undefined; service?: AuthoringService } = {};
	const factory: CreateAgentSessionRuntimeFactory = async (input) => {
		const services = await createAgentSessionServices({
			cwd: input.cwd,
			agentDir: input.agentDir,
			settingsManager: SettingsManager.inMemory(
				{ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" },
				{ projectTrusted: false },
			),
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				agentsFilesOverride: () => ({ agentsFiles: [] }),
				extensionFactories: [
					(pi) => {
						pi.registerProvider("artefact-tool-fixture", {
							api: "openai-completions",
							apiKey: "offline",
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
								throw new Error("Only the controlled fixture stream may answer");
							},
						});
						state.current = register(pi, {
							workspaceId: "workspace",
							...(options.create === undefined ? {} : { createOptions: options.create }),
							openStore: async () => {
								const root = await StoreRoot.open(join(directory, "store"), options.store);
								roots.push(root);
								return root;
							},
							composition: {
								...(options.projector === undefined ? {} : { createProjector: options.projector }),
								createService: (root, createOptions) => {
									const namespace = new PublicationNamespace(root, DEFAULT_PUBLICATION_OPERATION_LIMITS);
									const attachmentNamespace = {
										read: namespace.read.bind(namespace),
										admit: namespace.admit.bind(namespace),
										write: namespace.write.bind(namespace),
									};
									state.service = new AuthoringService(
										root,
										{ loadLibraries: loadOfflineLibraries, ...createOptions },
										attachmentNamespace,
										attachmentNamespace,
									);
									return state.service;
								},
							},
						}).current;
					},
				],
			},
		});
		const model = services.modelRuntime.getModel("artefact-tool-fixture", "fixture");
		if (model === undefined) {
			throw new Error("Missing fixture model");
		}
		return {
			...(await createAgentSessionFromServices({
				services,
				model,
				sessionManager: input.sessionManager,
				...(input.sessionStartEvent === undefined ? {} : { sessionStartEvent: input.sessionStartEvent }),
				noTools: "builtin",
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const runtime = await createAgentSessionRuntime(factory, {
		cwd,
		agentDir,
		sessionManager: SessionManager.create(cwd, join(directory, "sessions")),
	});
	async function bind() {
		const { session } = runtime;
		await session.bindExtensions({
			mode: "json",
			onError: (error) => {
				errors.push(error);
			},
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: (input) => runtime.newSession(input),
				switchSession: (path, input) => runtime.switchSession(path, input),
				fork: (id, input) => runtime.fork(id, input),
				navigateTree: (id, input) => session.navigateTree(id, input),
				reload: () => session.reload(),
			},
		});
		session.setActiveToolsByName(["artefact", "nested_authoring", "codemode"]);
	}
	runtime.setRebindSession(bind);
	await bind();
	return {
		directory,
		runtime,
		roots,
		errors,
		service() {
			assert.ok(state.service !== undefined);
			return state.service;
		},
		active() {
			const current = state.current?.();
			if (current === undefined) {
				throw new Error("Missing authoring runtime");
			}
			return current;
		},
		async close() {
			await runtime.dispose();
			await rm(directory, { recursive: true, force: true });
		},
	};
}
