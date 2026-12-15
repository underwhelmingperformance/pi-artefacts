import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath, pathToFileURL } from "node:url";
import { debuglog } from "node:util";

import type {
	AgentSession,
	CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	InteractiveMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { JsonObject, ReadonlyDeep } from "type-fest";

import type { startNodeGallery } from "../../src/server/node-inert-preview.ts";
import type { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { exercisePackedPrivateReview } from "./pi-private-review-smoke.mts";
import type { WithGioHandoff } from "./pi-private-review-smoke.mts";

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
function isLockModule(value: unknown): value is { readonly KernelLocks: typeof KernelLocks } {
	return (
		typeof value === "object" && value !== null && "KernelLocks" in value && typeof value.KernelLocks === "function"
	);
}
function isGalleryModule(value: unknown): value is { readonly startNodeGallery: typeof startNodeGallery } {
	return (
		typeof value === "object" &&
		value !== null &&
		"startNodeGallery" in value &&
		typeof value.startNodeGallery === "function"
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

function fetchGalleryLoopback(value: string): Promise<Response> {
	const url = new URL(value);
	assert.equal(url.protocol, "http:");
	assert.equal(url.hostname, "127.0.0.1");
	return fetch(url, { redirect: "error" });
}

async function exercisePackedGalleryStylesheet(): Promise<void> {
	const source = new URL("dist/node/server/node-inert-preview.js", import.meta.resolve("pi-artefacts/package.json"));
	const server: unknown = await import(source.href);
	assert.ok(isGalleryModule(server));
	const gallery = await server.startNodeGallery("workspace", () =>
		Promise.resolve({ kind: "listing", catalogue: { items: [] } }),
	);
	try {
		const response = await fetchGalleryLoopback(gallery.url);
		const html = await response.text();
		assert.equal(response.status, 200);
		assert.equal(html.includes("No matching artefacts."), true);
		const styles = [...html.matchAll(/<style>(?<css>[\s\S]*?)<\/style>/gu)];
		assert.equal(styles.length, 1);
		const css = styles[0]?.groups?.["css"];
		assert.ok(css !== undefined && css.includes(":focus-visible"));
		const hash = createHash("sha256").update(css).digest("base64");
		assert.equal(
			response.headers.get("content-security-policy"),
			`default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none';`,
		);
	} finally {
		await gallery.close();
	}
}

// The consumer supplies the released host through its public export, not a package dependency.
const [sdkUrl, directory, mode, spacedNodeExecutable] = process.argv.slice(2);
assert.ok(sdkUrl !== undefined && directory !== undefined);
if (spacedNodeExecutable !== undefined) {
	assert.match(process.execPath, / /u);
	assert.equal(process.execPath, spacedNodeExecutable);
}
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
assert.ok(typeof aiEntry === "object" && aiEntry !== null && "import" in aiEntry && typeof aiEntry.import === "string");
const ai: unknown = await import(pathToFileURL(resolve(dirname(aiManifestPath), aiEntry.import)).href);
assert.ok(isStreamModule(ai));
const packageRoot = dirname(fileURLToPath(import.meta.resolve("pi-artefacts/package.json")));
const cwd = join(directory, "workspace");
const agentDir = join(directory, "agent");
assert.equal(sdk.getAgentDir(), agentDir);
assert.notEqual(process.cwd(), cwd);
await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agentDir, { recursive: true })]);
type Invoke = (id: string, args: ReadonlyDeep<JsonObject>) => Promise<void>;
const sessionTitle = "Packed artefact";
const otherSessionTitle = "Packed artefact from another session";
const galleryCapability = /\/p\/(?<token>[0-9a-f]{64})\/gallery/u;

function assertGalleryOutcome(
	outcome: unknown,
	launch: "not-requested" | "failed" | "opened",
	scope: "session" | "workspace",
): void {
	assert.ok(typeof outcome === "object" && outcome !== null);
	const expected = {
		schemaVersion: 1,
		ok: true,
		action: "open",
		value: {
			kind: "gallery",
			launch,
			...(launch === "opened"
				? {}
				: { instruction: `In the Pi TUI, type /artefacts gallery ${scope}. A browser opener must be available.` }),
		},
	};
	assert.equal(galleryCapability.test(JSON.stringify(outcome)), false);
	assert.deepEqual(Reflect.get(outcome, "structuredContent"), expected);
	assert.deepEqual(Reflect.get(outcome, "content"), [{ type: "text", text: JSON.stringify(expected, undefined, 2) }]);
	const details: unknown = Reflect.get(outcome, "details");
	assert.ok(typeof details === "object" && details !== null && "result" in details);
	assert.deepEqual(details.result, expected);
}

type DesktopHandoff =
	| { readonly status: "dispatched"; readonly urls: readonly string[]; readonly reviewPrivateValues: readonly string[] }
	| { readonly status: "debug-refused" | "linux-only" };

function authoringReceipt(outcome: unknown, action: "create" | "publish") {
	assert.ok(typeof outcome === "object" && outcome !== null && "structuredContent" in outcome);
	const result = outcome.structuredContent;
	assert.ok(typeof result === "object" && result !== null && "value" in result);
	assert.ok("ok" in result && result.ok === true && "action" in result && result.action === action);
	const { value } = result;
	assert.ok(typeof value === "object" && value !== null && "binding" in value);
	const { binding } = value;
	assert.ok(typeof binding === "object" && binding !== null && "id" in binding && "generation" in binding);
	assert.ok(typeof binding.id === "string" && typeof binding.generation === "string");
	return { bindingId: binding.id, expectedBindingGeneration: binding.generation, value };
}

type ReceiveDesktopUrl = () => Promise<string>;

async function exerciseDesktopHandoff(
	invoke: Invoke,
	outcomes: readonly unknown[],
	session: ReadonlyDeep<Pick<AgentSession, "prompt" | "sessionManager">>,
	notices: readonly string[],
	checkOmittedLaunch: () => Promise<void>,
	checkPrivateReview: (withGioHandoff: WithGioHandoff) => Promise<readonly string[]>,
): Promise<DesktopHandoff> {
	if (process.platform !== "linux") {
		await checkOmittedLaunch();
		return { status: "linux-only" };
	}
	const debug = mode === "debug";
	assert.equal(debuglog("child_process").enabled, debug);
	const runtimeDir = dirname(cwd);
	const socketPath = join(runtimeDir, "gio.sock");
	const trustedBin = join(runtimeDir, "host-bin");
	const helperBins = [process.cwd(), join(process.cwd(), "relative-bin"), join(cwd, "bin"), trustedBin];
	const fixture = await readFile(new URL("desktop-gio-fixture.mjs", import.meta.url), "utf8");
	// Linux splits a shebang at whitespace; the pinned Node installation path need not be space-free.
	await using interpreterDirectory = await mkdtempDisposable("/tmp/artefacts-gio-");
	const interpreter = join(interpreterDirectory.path, "node");
	await symlink(process.execPath, interpreter);
	const helper = `#!${interpreter}\n${fixture}`;
	await Promise.all(
		helperBins.map(async (bin) => {
			await mkdir(bin, { recursive: true });
			await writeFile(join(bin, "gio"), helper, { mode: 0o700 });
		}),
	);

	const withGioHandoff = async <Result,>(use: (receive: ReceiveDesktopUrl) => Promise<Result>): Promise<Result> => {
		const message = Promise.withResolvers<PromiseSettledResult<string>>();
		await using listener = createServer((socket) => {
			const receive = async (): Promise<void> => {
				try {
					message.resolve({ status: "fulfilled", value: await text(socket) });
				} catch (error) {
					message.resolve({ status: "rejected", reason: error });
				}
			};
			void receive();
		});
		const ready = once(listener, "listening");
		listener.listen(socketPath);
		await ready;
		return await use(async () => {
			const received = await message.promise;
			assert.ok(received.status === "fulfilled", "Could not read the helper's socket evidence");
			const evidence: unknown = JSON.parse(received.value);
			assert.ok(typeof evidence === "object" && evidence !== null && "argv" in evidence);
			const { argv, ...metadata } = evidence;
			assert.ok(Array.isArray(argv));
			const url: unknown = argv[2];
			assert.ok(typeof url === "string");
			assert.equal(argv.length === 3 && argv[0] === join(trustedBin, "gio") && argv[1] === "open", true);
			assert.deepEqual(metadata, { cwd: "/", path: trustedBin, runtimeDir });
			return url;
		});
	};

	const exercise = async (
		scope: "session" | "workspace",
		request: () => Promise<void>,
	): Promise<string | undefined> => {
		if (debug) {
			await request();
			return void 0;
		}
		return withGioHandoff(async (receive) => {
			// Assert the host reports a successful handoff before waiting for helper evidence.
			await request();
			const url = await receive();
			assert.equal(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/p\/[0-9a-f]{64}\/gallery$/u.test(url), true);
			const response = await fetchGalleryLoopback(url);
			const html = await response.text();
			assert.equal(response.status, 200);
			assert.equal(html.includes(`<option value="${scope}" selected>`), true);
			const titles = [...html.matchAll(/<h3><a href="[^"]+">(?<title>[^<]+)<\/a><\/h3>/gu)]
				.map((match) => match.groups?.["title"] ?? "")
				.toSorted((left, right) => left.localeCompare(right));
			assert.deepEqual(titles, scope === "session" ? [sessionTitle] : [sessionTitle, otherSessionTitle]);
			return url;
		});
	};
	const toolUrl = await exercise("session", async () => {
		await checkOmittedLaunch();
		await invoke("packed-handoff", {
			action: "open",
			viewer: "static",
			target: { kind: "gallery", scope: "session" },
			launch: true,
		});
		assertGalleryOutcome(outcomes.at(-1), debug ? "failed" : "opened", "session");
		assert.deepEqual(notices, []);
	});
	const sessionFile = session.sessionManager.getSessionFile();
	assert.ok(sessionFile !== undefined);
	const before = JSON.stringify(session.sessionManager.getEntries());
	const persistedBefore = await readFile(sessionFile, "utf8");
	const commandUrl = await exercise("workspace", async () => {
		await session.prompt("/artefacts gallery workspace");
		assert.equal(galleryCapability.test(JSON.stringify(notices)), false);
		assert.deepEqual(notices, [
			debug ? "error: Artefact gallery handoff failed." : "info: Artefact gallery handoff succeeded.",
		]);
	});
	if (!debug) {
		// Executable text without a shebang must never run through an implicit shell.
		await writeFile(join(trustedBin, "gio"), 'printf "unexpected\\n" > "$XDG_RUNTIME_DIR/gio.sock.shell-fallback"\n');
		await session.prompt("/artefacts gallery workspace");
		const siblings = await readdir(dirname(socketPath));
		assert.equal(siblings.includes(`${basename(socketPath)}.shell-fallback`), false);
		assert.equal(galleryCapability.test(JSON.stringify(notices)), false);
		assert.deepEqual(notices, ["info: Artefact gallery handoff succeeded.", "error: Artefact gallery handoff failed."]);
	}
	assert.equal(
		JSON.stringify(session.sessionManager.getEntries()) === before,
		true,
		"Gallery command changed the session",
	);
	assert.equal(
		(await readFile(sessionFile, "utf8")) === persistedBefore,
		true,
		"Gallery command changed the transcript",
	);
	if (debug) {
		return { status: "debug-refused" };
	}
	assert.ok(toolUrl !== undefined && commandUrl !== undefined);
	assert.equal(toolUrl !== commandUrl, true);
	// Darwin's stock handoff uses an absolute /usr/bin/open; only the controlled Linux helper can receive the form.
	await writeFile(join(trustedBin, "gio"), helper);
	const reviewPrivateValues = await checkPrivateReview(withGioHandoff);
	return { status: "dispatched", urls: [toolUrl, commandUrl], reviewPrivateValues };
}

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
				tools: ["artefact", "artefact_data"],
				commands: ["artefacts", "artefacts-review"],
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
	sessionManager: sdk.SessionManager.create(cwd, join(directory, "sessions")),
});
const { session } = runtime;
const storageRoot = join(agentDir, "artefacts");
for (const path of [
	"contract",
	"offline-libraries",
	"src/api/identifiers.ts",
	"src/pi/authoring-runtime.ts",
	"src/extension.ts",
	"src/pi/private-review-commands.ts",
	"src/pi/exact-review-session.ts",
	"src/service/document-annotations.ts",
	"src/storage/exact-review-drafts.ts",
	"src/storage/review-journals.ts",
]) {
	assert.throws(() => import.meta.resolve(`pi-artefacts/${path}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
}
const runtimeLeases = join(storageRoot, "leases");
const lockSource = new URL("dist/node/storage/kernel-lock.js", import.meta.resolve("pi-artefacts/package.json"));
const locks: unknown = await import(lockSource.href);
assert.ok(isLockModule(locks));
let leaseFile: string | undefined = void 0;
let desktopHandoff: DesktopHandoff | undefined = void 0;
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
	assert.deepEqual(session.getActiveToolNames(), ["artefact", "artefact_data"]);
	const outcomes: unknown[] = [];
	session.subscribe((event) => {
		if (event.type === "tool_execution_end") {
			assert.equal(event.isError, false, JSON.stringify(event.result));
			outcomes.push(event.result);
		}
	});
	const toolStream = (id: string, args: ReadonlyDeep<JsonObject>): AgentSession["agent"]["streamFunction"] => {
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
	};
	const invoke: Invoke = async (id, args) => {
		session.agent.streamFunction = toolStream(id, args);
		await session.prompt("Exercise the packed artefact tool");
	};
	await invoke("packed-create", {
		action: "create",
		format: "html",
		title: sessionTitle,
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
			title: sessionTitle,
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
	const initialLeases = await readdir(runtimeLeases);
	assert.equal(initialLeases.length, 1);
	[leaseFile] = initialLeases;
	assert.ok(leaseFile !== undefined);
	assert.equal(await new locks.KernelLocks().probe(join(runtimeLeases, leaseFile)), "held");
	const otherRuntime = await sdk.createAgentSessionRuntime(factory, {
		cwd,
		agentDir,
		sessionManager: sdk.SessionManager.create(cwd, join(directory, "sessions")),
	});
	try {
		const { session: otherSession } = otherRuntime;
		assert.notEqual(otherSession.sessionManager.getSessionId(), session.sessionManager.getSessionId());
		await otherSession.bindExtensions({
			mode: "json",
			onError: (error) => {
				errors.push(error);
			},
		});
		const created: unknown[] = [];
		otherSession.subscribe((event) => {
			if (event.type === "tool_execution_end") {
				assert.equal(event.isError, false, JSON.stringify(event.result));
				created.push(Reflect.get(event.result, "structuredContent"));
			}
		});
		otherSession.agent.streamFunction = toolStream("packed-create-other-session", {
			action: "create",
			format: "html",
			title: otherSessionTitle,
			description: "Another benign HTML fixture in the same workspace",
		});
		await otherSession.prompt("Create an artefact in another packed session");
		assert.equal(created.length, 1);
		const [receipt] = created;
		assert.ok(typeof receipt === "object" && receipt !== null && "ok" in receipt && receipt.ok === true);
	} finally {
		await otherRuntime.dispose();
	}
	const notices: string[] = [];
	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			...session.extensionRunner.getUIContext(),
			notify: (message, type) => {
				notices.push(`${type}: ${message}`);
			},
		},
	});
	const spawnStart = channel("tracing:child_process.spawn:start");
	const spawnOptions: string[] = [];
	const recordSpawnOptions = (message: unknown): void => {
		assert.ok(typeof message === "object" && message !== null && "options" in message);
		spawnOptions.push(JSON.stringify(message.options));
	};
	spawnStart.subscribe(recordSpawnOptions);
	try {
		desktopHandoff = await exerciseDesktopHandoff(
			invoke,
			outcomes,
			session,
			notices,
			async () => {
				await invoke("packed-gallery", {
					action: "open",
					viewer: "static",
					target: { kind: "gallery", scope: "workspace" },
				});
				assert.equal(spawnOptions.length, 0, "Omitted launch spawned a child process");
				assertGalleryOutcome(outcomes.at(2), "not-requested", "workspace");
				assert.deepEqual(notices, []);
			},
			async (withGioHandoff) => {
				const { bindingId, expectedBindingGeneration } = authoringReceipt(outcomes[0], "create");
				await invoke("packed-review-publication", {
					action: "publish",
					bindingId,
					expectedBindingGeneration,
					versionDescription: "Packed review target",
					source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text: "<p>Fixture</p>" } }] },
				});
				const published = authoringReceipt(outcomes.at(-1), "publish");
				assert.equal(published.bindingId, bindingId);
				const { value: publication } = published;
				assert.ok("version" in publication);
				const { version } = publication;
				assert.ok(typeof version === "object" && version !== null && "ref" in version);
				const { ref } = version;
				assert.ok(typeof ref === "object" && ref !== null && "artefactId" in ref && typeof ref.artefactId === "string");
				assert.ok("version" in ref && ref.version === 1);
				const unsubscribe = session.extensionRunner.onError((error) => {
					errors.push(error);
				});
				try {
					return await exercisePackedPrivateReview(
						(terminal) =>
							new sdk.InteractiveMode(runtime, { terminal, tuiMode: "fullscreen", initialThemeSetting: "dark" }),
						session,
						{
							bindingId,
							expectedBindingGeneration: published.expectedBindingGeneration,
							ref: { artefactId: ref.artefactId, version: ref.version },
						},
						withGioHandoff,
					);
				} finally {
					unsubscribe();
				}
			},
		);
	} finally {
		spawnStart.unsubscribe(recordSpawnOptions);
	}
	assert.equal(spawnOptions.length, desktopHandoff.status === "dispatched" ? 9 : 0);
	assert.equal(configuration.length, 1);
	const memoryEntries = session.sessionManager.getEntries();
	const visible = JSON.stringify({ memoryEntries, notices, outcomes, errors, spawnOptions });
	assert.equal(galleryCapability.test(visible), false);
	const sessionFile = session.sessionManager.getSessionFile();
	assert.ok(sessionFile !== undefined);
	const entries = await readFile(sessionFile, "utf8");
	assert.equal(entries.includes('"toolCallId":"packed-gallery"'), true);
	assert.equal(entries.includes('"toolCallId":"packed-handoff"'), process.platform === "linux");
	assert.equal(galleryCapability.test(entries), false);
	if (desktopHandoff.status === "dispatched") {
		for (const privateValue of desktopHandoff.reviewPrivateValues) {
			assert.equal(visible.includes(privateValue), false, "Private review reached Pi output or spawn diagnostics");
			assert.equal(entries.includes(privateValue), false, "Private review reached the transcript");
		}
		for (const url of desktopHandoff.urls) {
			const capability = galleryCapability.exec(url)?.groups?.["token"];
			assert.ok(capability !== undefined);
			assert.equal(visible.includes(capability), false);
			assert.equal(entries.includes(capability), false);
		}
	}
	await exercisePackedGalleryStylesheet();
	const leases = await readdir(runtimeLeases);
	assert.equal(leases.length, 2);
	assert.equal(leases.includes(leaseFile), true);
	const otherLease = leases.find((lease) => lease !== leaseFile);
	assert.ok(otherLease !== undefined);
	const kernelLocks = new locks.KernelLocks();
	assert.deepEqual(
		await Promise.all([leaseFile, otherLease].map((lease) => kernelLocks.probe(join(runtimeLeases, lease)))),
		["held", "free"],
	);
} finally {
	await runtime.dispose();
}
assert.ok(leaseFile !== undefined);
assert.equal(await new locks.KernelLocks().probe(join(runtimeLeases, leaseFile)), "free");
assert.equal(errors.length, 0, "Pi reported an extension error");
assert.ok(desktopHandoff !== undefined);
if (desktopHandoff.status === "dispatched") {
	await Promise.all(desktopHandoff.urls.map((url) => assert.rejects(fetchGalleryLoopback(url), TypeError)));
}
console.log(
	JSON.stringify({
		packageEntry: true,
		skill: true,
		authoring: true,
		gallery: true,
		configuration: true,
		workspace: true,
		leaseReleased: true,
		desktopHandoff: desktopHandoff.status,
		privateReview: desktopHandoff.status === "dispatched" ? "saved-and-closed" : "not-exercised",
	}),
);
