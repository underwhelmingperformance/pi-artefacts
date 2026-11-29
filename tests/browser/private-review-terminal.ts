import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";

import { InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { ExactReviewDraftSelection } from "../../src/domain/exact-review-draft.ts";
import { createStandaloneArtefacts } from "../../src/extension.ts";
import type { DesktopHandoffDependencies } from "../../src/pi/desktop-url-handoff.ts";
import { authoringRuntimeFixture } from "../pi/authoring-runtime-fixture.ts";
import { captureTerminal } from "../pi/interactive-terminal-fixture.ts";

type ReviewHost = Awaited<ReturnType<typeof authoringRuntimeFixture>>;

function reply(kind: string, value: string | boolean): void {
	process.send?.({ kind, value });
}

function handoffFixture() {
	const host: DesktopHandoffDependencies = {
		platform: process.platform,
		nodeExecutable: "/host/bin/node",
		bootstrapPath: () => "/package/dist/node/pi/desktop-url-exec.js",
		childProcessDebugEnabled: () => false,
		environment: () => ({ PATH: "/host/bin" }),
		realpath: (path) => Promise.resolve(path),
		isDirectory: (path) => Promise.resolve(path === "/host/bin"),
		isExecutableFile: (path) => Promise.resolve(path === "/host/bin/gio"),
		spawn: () => {
			const stdin = new Writable({
				decodeStrings: false,
				write(payload: string, _encoding, done) {
					const request: unknown = JSON.parse(payload);
					assert.ok(Array.isArray(request));
					const parts: readonly unknown[] = request;
					const [command, option, url] = parts;
					const expected = process.platform === "darwin" ? ["/usr/bin/open", "-u"] : ["/host/bin/gio", "open"];
					assert.deepEqual([command, option], expected);
					assert.ok(typeof url === "string");
					reply("opened", url);
					done();
					queueMicrotask(() => {
						child.emit("close", 0);
					});
				},
			});
			const child = Object.assign(new ChildProcess(), { stdin });
			return child;
		},
	};
	return host;
}

async function reviewTarget(fixture: ReadonlyDeep<Pick<ReviewHost, "active" | "runtime">>) {
	const { sessionManager } = fixture.runtime.session;
	sessionManager.appendMessage({ role: "user", content: "Start the private review fixture", timestamp: 1 });
	const client = fixture.active().connect("browser-review-test");
	const { binding } = await client.create(
		{ format: "html", title: "Private review", description: "Fixture", feedback: "consumer" },
		{ operationId: newOperationId() },
	);
	const published = await client.publish(
		{
			bindingId: binding.id,
			expectedBindingGeneration: binding.generation,
			versionDescription: "First version",
			source: {
				kind: "files",
				files: [{ path: "index.html", content: { kind: "utf8", text: "<p>Authored content</p>" } }],
			},
		},
		{ operationId: newOperationId() },
	);
	const selection: ExactReviewDraftSelection = {
		bindingId: published.binding.id,
		expectedBindingGeneration: published.binding.generation,
		ref: published.version.ref,
	};
	sessionManager.appendCustomEntry("fixture-review-point");
	return selection;
}

async function run(): Promise<void> {
	const [tuiMode, scratch, phase] = process.argv.slice(2);
	assert.ok(tuiMode === "regular" || tuiMode === "fullscreen");
	assert.ok(scratch !== undefined && (phase === "initial" || phase === "resume"));
	const root = await realpath(scratch);
	const file = join(root, "review.jsonl");
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	const diagnostics: string[] = [];
	let pairingDisplayed = false;
	const fixture = await authoringRuntimeFixture({
		workspaceDirectory: root,
		initialManager: () => {
			if (phase === "resume") {
				return SessionManager.open(file);
			}
			const manager = SessionManager.create(root, root);
			manager.setSessionFile(file);
			return manager;
		},
		register: (pi) =>
			createStandaloneArtefacts(handoffFixture(), () => agentDir, {
				writeDiagnostic: (message) => {
					diagnostics.push(message);
				},
			})({
				...pi,
				registerCommand: (name, command) => {
					pi.registerCommand(
						name,
						name === "artefacts-review"
							? {
									...command,
									handler: async (args, ctx) => {
										pairingDisplayed = false;
										await command.handler(args, ctx);
										reply("closed", true);
									},
								}
							: command,
					);
				},
			}),
	});
	const terminal = captureTerminal(100, 45);
	const writes: string[] = [];
	const frameMilestones = new Map([
		["Type to search:", "tree"],
		["[all]", "all"],
		["No summary", "branch-summary"],
		["Navigated to selected point", "navigated"],
	]);
	const mode = new InteractiveMode(fixture.runtime, {
		terminal: {
			...terminal.terminal,
			write: (data) => {
				writes.push(data);
				terminal.terminal.write(data);
				if (!pairingDisplayed && data.includes("Browser paired. Continue in the browser.")) {
					pairingDisplayed = true;
					reply("paired", true);
				}
				if (phase === "resume") {
					const frame = stripVTControlCharacters(data);
					for (const [label, event] of frameMilestones) {
						if (frame.includes(label)) {
							frameMilestones.delete(label);
							reply(event, true);
						}
					}
				}
			},
		},
		tuiMode,
		initialThemeSetting: "dark",
	});
	try {
		await mode.init();
		const { sessionManager } = fixture.runtime.session;
		const selection = phase === "initial" ? await reviewTarget(fixture) : undefined;
		if (phase === "resume") {
			const leaf = sessionManager.getLeafEntry();
			assert.ok(leaf?.type === "custom" && leaf.customType === "fixture-review-sibling");
		}
		const transcript = await readFile(file, "utf8");
		const entries = JSON.stringify(sessionManager.getEntries());
		process.on("message", (message: unknown) => {
			if (typeof message === "string") {
				terminal.input(message);
			}
			if (phase === "initial" && typeof message === "object" && message !== null && "persistSibling" in message) {
				const leaf = sessionManager.getLeafEntry();
				assert.ok(leaf?.type === "custom" && leaf.customType === "fixture-review-point" && leaf.parentId !== null);
				sessionManager.branch(leaf.parentId);
				sessionManager.appendCustomEntry("fixture-review-sibling");
				reply("sibling", true);
			}
		});
		process.once("disconnect", () => {
			mode.stop();
		});
		const check = async (message: unknown): Promise<void> => {
			if (typeof message !== "object" || message === null || !("check" in message)) {
				return;
			}
			try {
				const actual = await readFile(file, "utf8");
				reply(
					"checked",
					actual === transcript &&
						diagnostics.length === 0 &&
						fixture.errors.length === 0 &&
						JSON.stringify(fixture.runtime.session.sessionManager.getEntries()) === entries &&
						!writes.join("").includes("Private notes") &&
						!writes.join("").includes("Submitted annotation"),
				);
			} catch {
				reply("checked", false);
			}
		};
		process.on("message", (message: unknown) => {
			void check(message);
		});
		reply("ready", selection === undefined ? true : JSON.stringify(selection));
		await mode.run();
	} finally {
		mode.stop();
		await fixture.close();
	}
}

try {
	await run();
} catch {
	process.exitCode = 1;
	process.disconnect?.();
}
