import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionRuntimeFactory, ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { loadOfflineLibraries } from "../../src/offline-libraries/catalogue.ts";
import { PiActiveBranchBindingProjection } from "../../src/pi/active-branch-binding-projection.ts";
import { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import type {
	PiAuthoringComposition,
	PiAuthoringProjector,
	PiAuthoringRuntime,
	PiAuthoringService,
} from "../../src/pi/authoring-runtime.ts";
import type { PiRegistryContext } from "../../src/pi/registry-append.ts";
import { AuthoringService } from "../../src/service/authoring-service.ts";
import type { AuthoringOptions } from "../../src/service/authoring-service.ts";
import { BindingOperationReads } from "../../src/service/binding-operation-reads.ts";
import type { CopyAttachmentNamespace } from "../../src/storage/copy-attachments.ts";
import { errorCause } from "../../src/storage/errors.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { DEFAULT_PUBLICATION_OPERATION_LIMITS, PublicationNamespace } from "../../src/storage/publication-namespace.ts";
import { Publications } from "../../src/storage/publications.ts";
import type { ReferenceAttachmentNamespace } from "../../src/storage/reference-attachments.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import type { StoreRootOptions } from "../../src/storage/store-root.ts";

export function committedCreateDrain(
	entered: () => void,
	release: Promise<void>,
	native: KernelLockProvider = new KernelLocks(),
): KernelLockProvider {
	let held = false;
	return {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			return {
				...(lock.ownedFileIdentity ? { ownedFileIdentity: lock.ownedFileIdentity } : {}),
				run: (use, signal) =>
					lock.run(async (scope) => {
						const result = await use(scope);
						if (!held && path.includes("/operation-")) {
							held = true;
							entered();
							await release;
						}
						return result;
					}, signal),
				close: () => lock.close(),
			};
		},
	};
}

export async function authoringRuntimeFixture(
	options: {
		readonly register?: (
			pi: Readonly<ExtensionAPI>,
			lifecycle: Parameters<typeof registerPiAuthoringLifecycle>[1],
			paths: { readonly directory: string; readonly cwd: string; readonly agentDir: string },
		) => ReturnType<typeof registerPiAuthoringLifecycle>;
		readonly mode?: "print" | "json" | "rpc";
		readonly extensionTools?: true;
		readonly persistent?: boolean;
		readonly workspaceDirectory?: string;
		readonly workspaceId?: string;
		readonly storageRoot?: string;
		readonly initialManager?: (cwd: string, sessionDir: string) => SessionManager | Promise<SessionManager>;
		readonly create?: AuthoringOptions;
		readonly store?: StoreRootOptions;
		readonly composition?: PiAuthoringComposition;
		readonly onDiagnostic?: (error: Readonly<Error>) => void | Promise<void>;
	} = {},
) {
	const temporaryRoot = await realpath(tmpdir());
	const directory = await mkdtemp(join(temporaryRoot, "artefacts-authoring-runtime-"));
	const cwd = options.workspaceDirectory ?? join(directory, "work");
	const agentDir = join(directory, "agent");
	await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agentDir)]);
	const roots: StoreRoot[] = [];
	const errors: unknown[] = [];
	const diagnostics: Readonly<Error>[] = [];
	const appendCalls: Parameters<ExtensionAPI["appendEntry"]>[] = [];
	const state: {
		current?: () => PiAuthoringRuntime | undefined;
		pi?: ExtensionAPI;
		context?: PiRegistryContext;
		service?: PiAuthoringService;
		projector?: PiAuthoringProjector;
		referenceNamespace?: ReferenceAttachmentNamespace;
		copyNamespace?: CopyAttachmentNamespace;
	} = {};
	const controls: {
		cancel: boolean;
		appendFailure?: Readonly<Error>;
		persistentAppendFailure?: Readonly<Error>;
		beforeTree?: () => Promise<void>;
		beforeAgent?: () => Promise<void>;
		tree?: () => Promise<void>;
	} = { cancel: false };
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
						const authoringPi: ExtensionAPI = {
							...pi,
							appendEntry: (customType, data) => {
								appendCalls.push([customType, data]);
								const failure = controls.persistentAppendFailure ?? controls.appendFailure;
								delete controls.appendFailure;
								if (failure) {
									throw errorCause(failure);
								}
								pi.appendEntry(customType, data);
							},
						};
						state.pi = authoringPi;
						pi.registerProvider("authoring-fixture", {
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
								throw new Error("Offline authoring fixture must not request a model response");
							},
						});
						pi.on("agent_start", async () => {
							await controls.beforeAgent?.();
						});
						pi.on("session_before_switch", () => (controls.cancel ? { cancel: true } : undefined));
						pi.on("session_before_fork", () => (controls.cancel ? { cancel: true } : undefined));
						pi.on("session_before_tree", async () => {
							await controls.beforeTree?.();
							return controls.cancel ? { cancel: true } : undefined;
						});
						pi.on("session_tree", async () => {
							await controls.tree?.();
						});
						const lifecycleOptions: Parameters<typeof registerPiAuthoringLifecycle>[1] = {
							workspaceId: options.workspaceId ?? "workspace",
							composition: {
								...(options.composition?.appDataRemoval === undefined
									? {}
									: { appDataRemoval: options.composition.appDataRemoval }),
								createService: (root, createOptions) => {
									const supplied = options.composition?.createService;
									if (supplied) {
										state.service = supplied(root, createOptions);
									} else {
										const namespace = new PublicationNamespace(
											root,
											createOptions.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
											createOptions.recordIo,
										);
										state.referenceNamespace = {
											read: namespace.read.bind(namespace),
											admit: namespace.admit.bind(namespace),
											write: (...args) => namespace.write(...args),
										};
										const copyNamespace = new PublicationNamespace(
											root,
											createOptions.operationLimits ?? DEFAULT_PUBLICATION_OPERATION_LIMITS,
											createOptions.recordIo,
										);
										state.copyNamespace = {
											read: copyNamespace.read.bind(copyNamespace),
											admit: copyNamespace.admit.bind(copyNamespace),
											write: (...args) => copyNamespace.write(...args),
										};
										state.service = new AuthoringService(
											root,
											{ loadLibraries: loadOfflineLibraries, ...createOptions },
											state.referenceNamespace,
											state.copyNamespace,
										);
									}
									return state.service;
								},
								createProjector: (root) => {
									const supplied = options.composition?.createProjector;
									if (supplied) {
										state.projector = supplied(root);
									} else {
										const publications = new Publications(root, {
											eligible: () => false,
											validate: (): undefined => {},
											consume: () => {},
										});
										state.projector = new PiActiveBranchBindingProjection(
											root,
											new BindingOperationReads(root, publications),
										);
									}
									return state.projector;
								},
							},
							onDiagnostic: (error) => {
								diagnostics.push(error);
								return options.onDiagnostic?.(error);
							},
							...(options.create ? { createOptions: options.create } : {}),
							openStore: async (ctx) => {
								state.context = ctx;
								const root = await StoreRoot.open(options.storageRoot ?? join(directory, "store"), options.store);
								roots.push(root);
								return root;
							},
						};
						const register = options.register ?? registerPiAuthoringLifecycle;
						const lifecycle = register(authoringPi, lifecycleOptions, { directory, cwd, agentDir });
						state.current = lifecycle.current;
					},
				],
			},
		});
		const model = services.modelRuntime.getModel("authoring-fixture", "fixture");
		if (model === undefined) {
			throw new Error("Missing offline authoring fixture model");
		}
		return {
			...(await createAgentSessionFromServices({
				services,
				model,
				sessionManager: input.sessionManager,
				...(input.sessionStartEvent ? { sessionStartEvent: input.sessionStartEvent } : {}),
				noTools: options.extensionTools === true ? "builtin" : "all",
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const manager =
		(await options.initialManager?.(cwd, join(directory, "sessions"))) ??
		(options.persistent === true
			? SessionManager.create(cwd, join(directory, "sessions"))
			: SessionManager.inMemory(cwd));
	const runtime = await createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager: manager });
	async function bind() {
		const { session } = runtime;
		await session.bindExtensions({
			mode: options.mode ?? "print",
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
	}
	runtime.setRebindSession(bind);
	await bind();
	return {
		directory,
		runtime,
		controls,
		errors,
		diagnostics,
		appendCalls,
		roots,
		bind,
		pi() {
			const { pi } = state;
			if (!pi) {
				throw new Error("Pi extension API has not started");
			}
			return pi;
		},
		context() {
			const { context } = state;
			if (!context) {
				throw new Error("Pi registry context has not started");
			}
			return context;
		},
		referenceNamespace() {
			const { referenceNamespace } = state;
			if (!referenceNamespace) {
				throw new Error("Reference namespace has not started");
			}
			return referenceNamespace;
		},
		copyNamespace() {
			const { copyNamespace } = state;
			if (!copyNamespace) {
				throw new Error("COPY namespace has not started");
			}
			return copyNamespace;
		},
		service() {
			const { service } = state;
			if (!service) {
				throw new Error("Authoring service has not started");
			}
			return service;
		},
		projector() {
			const { projector } = state;
			if (!projector) {
				throw new Error("Authoring projector has not started");
			}
			return projector;
		},
		active() {
			const active = state.current?.();
			if (!active) {
				throw new Error("Authoring runtime has not started");
			}
			return active;
		},
		async close() {
			await runtime.dispose();
			await rm(directory, { recursive: true, force: true });
		},
	};
}
