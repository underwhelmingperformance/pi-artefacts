import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionRuntimeFactory, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { parseIdentifier } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationOrigin } from "../../src/api/types.ts";
import type { CommittedPublication } from "../../src/domain/publication.ts";
import { publicationRecordId } from "../../src/domain/publication.ts";
import { decodeBindingSnapshot } from "../../src/domain/storage-model.ts";
import { PiPublicationRegistryAppend } from "../../src/pi/publication-registry.ts";
import { binding, operation, publishedManifest } from "../domain/storage-model-fixtures.ts";

export async function registryFixture(persistent = false) {
	const directory = await mkdtemp(join(tmpdir(), "artefacts-pi-registry-"));
	const cwd = join(directory, "work");
	const agentDir = join(directory, "agent");
	await Promise.all([mkdir(cwd), mkdir(agentDir)]);
	const state: { current?: { pi: ExtensionAPI; ctx: ExtensionContext; lifetime: AbortController } } = {};
	const controls: {
		cancel: boolean;
		beforeTree?: () => Promise<void>;
		beforeAgent?: () => Promise<void>;
	} = { cancel: false };
	const errors: unknown[] = [];
	const factory: CreateAgentSessionRuntimeFactory = async (options) => {
		const services = await createAgentSessionServices({
			cwd: options.cwd,
			agentDir: options.agentDir,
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
						const lifetime = new AbortController();
						pi.registerProvider("registry-fixture", {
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
								throw new Error("Offline registry fixture does not request a model response");
							},
						});
						pi.on("session_start", (_event, ctx) => {
							state.current = { pi, ctx, lifetime };
						});
						pi.on("session_shutdown", () => {
							lifetime.abort();
						});
						pi.on("session_before_switch", () => (controls.cancel ? { cancel: true } : undefined));
						pi.on("session_before_tree", async () => {
							await controls.beforeTree?.();
							return controls.cancel ? { cancel: true } : undefined;
						});
						pi.on("agent_start", async () => {
							await controls.beforeAgent?.();
						});
					},
				],
			},
		});
		const model = services.modelRuntime.getModel("registry-fixture", "fixture");
		if (model === undefined) {
			throw new Error("Missing offline fixture model");
		}
		return {
			...(await createAgentSessionFromServices({
				services,
				sessionManager: options.sessionManager,
				...(options.sessionStartEvent ? { sessionStartEvent: options.sessionStartEvent } : {}),
				model,
				noTools: "all",
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const manager = persistent ? SessionManager.create(cwd, join(directory, "sessions")) : SessionManager.inMemory(cwd);
	const runtime = await createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager: manager });
	async function bind() {
		const { session } = runtime;
		await session.bindExtensions({
			mode: "print",
			onError: (error) => {
				errors.push(error);
			},
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: (options) => runtime.newSession(options),
				switchSession: (path, options) => runtime.switchSession(path, options),
				fork: (id, options) => runtime.fork(id, options),
				navigateTree: (id, options) => session.navigateTree(id, options),
				reload: () => session.reload(),
			},
		});
	}
	runtime.setRebindSession(bind);
	await bind();
	function active() {
		if (!state.current) {
			throw new Error("The real extension has not started");
		}
		return state.current;
	}
	const original = active();
	const anchor = manager.appendCustomEntry("fixture-anchor", {});
	const key = { ...operation, sessionId: manager.getSessionId() };
	const recordId = publicationRecordId(key);
	const origin: OperationOrigin = {
		sessionId: key.sessionId,
		consumerId: key.consumerId,
		anchorEntryId: anchor,
		bindingId: binding.id,
		bindingGeneration: binding.generation,
	};
	const generation = parseIdentifier("generation", "generation_22222222-2222-4222-8222-222222222222");
	if (!generation.ok) {
		throw new Error("Invalid successor generation");
	}
	const [versionInfo] = publishedManifest().versions;
	const result: CommittedPublication = {
		version: versionInfo,
		successorBinding: {
			...binding,
			generation: generation.value,
			selectedVersion: versionInfo.ref,
			feedback: { ...binding.feedback, sessionId: key.sessionId },
		},
	};
	const authority: { binding: BindingSnapshot; anchor: string } = {
		binding: structuredClone(result.successorBinding),
		anchor,
	};
	const append = new PiPublicationRegistryAppend(
		original.pi,
		original.ctx,
		original.lifetime.signal,
		(source, expected, branch) =>
			source.sessionId === key.sessionId &&
			source.consumerId === key.consumerId &&
			source.bindingId === binding.id &&
			source.bindingGeneration === binding.generation &&
			branch.entries.some((entry) => entry.id === authority.anchor) &&
			isDeepStrictEqual(expected, result) &&
			isDeepStrictEqual(authority.binding, expected.successorBinding),
	);
	return {
		runtime,
		manager,
		errors,
		original,
		active,
		anchor,
		key,
		recordId,
		origin,
		result,
		append,
		setCancel(value: boolean) {
			controls.cancel = value;
		},
		setBeforeTree(run: () => Promise<void>) {
			controls.beforeTree = run;
		},
		setBeforeAgent(run: () => Promise<void>) {
			controls.beforeAgent = run;
		},
		changeAuthority(change: string) {
			if (change === "generation") {
				authority.binding = { ...authority.binding, generation: binding.generation };
			} else if (change === "routing") {
				authority.binding = {
					...authority.binding,
					feedback: { ...authority.binding.feedback, sessionId: "other" },
				};
			} else if (change === "selectedVersion") {
				authority.binding = {
					...authority.binding,
					selectedVersion: { ...result.version.ref, version: 2 },
				};
			} else if (change === "draft") {
				authority.binding = decodeBindingSnapshot({
					...authority.binding,
					draft: {
						id: "draft_11111111-1111-4111-8111-111111111111",
						directory: "/fixture/draft",
						entryFile: "index.html",
					},
				});
			} else if (change === "origin") {
				authority.anchor = "missing";
			} else {
				manager.resetLeaf();
			}
		},
		record: () => append.record(key, origin, recordId, result),
		async close() {
			await runtime.session.abort();
			await runtime.dispose();
			await rm(directory, { recursive: true, force: true });
		},
	};
}
