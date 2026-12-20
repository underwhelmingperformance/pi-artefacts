import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { inspect, stripVTControlCharacters } from "node:util";

import { InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import pMap from "p-map";
import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { ExactReviewDraftSelection } from "../../src/domain/exact-review-draft.ts";
import { transformReviewRendition } from "../../src/export/static-html.ts";
import type { registerPiAuthoringLifecycle } from "../../src/pi/authoring-runtime.ts";
import type { DesktopHandoffDependencies } from "../../src/pi/desktop-url-handoff.ts";
import { nativeReviewCommands } from "../../src/pi/private-review-commands.ts";
import { authoringRuntimeFixture } from "../pi/authoring-runtime-fixture.ts";
import { captureTerminal } from "../pi/interactive-terminal-fixture.ts";
import { earlierNotes, originalComment } from "./earlier-pin-notes.ts";

type ReviewHost = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
export type ReviewFixturePhase =
	| "initial"
	| "chart"
	| "comments"
	| "source-only"
	| "pin-layout"
	| "long-pick-labels"
	| "earlier-pins"
	| "submitted-pins"
	| "quote"
	| "no-targets"
	| "empty-boxes"
	| "collapsed-target"
	| "resume";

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
						child.emit("exit", 0);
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

const pathOriginal = `<h1>Harbour walking routes</h1><h2>Field review</h2><p>Access report draft</p>
<h2 id="step-free">Step-free access</h2><p>Old map</p><h2>Ferry times</h2><p>Saturday sailings only.</p>
<h2 id="east-gate">Gate hours</h2><p>Opens at six.</p><h2>Closed path</h2><p>Former estuary trail.</p>
<blockquote id="safety-note">Read the harbour safety note</blockquote>`;
const pathLater = `<h1>Harbour walking routes</h1><p>Field report</p>
<div><div>Field review</div></div><p>North quay access notes.</p><h2>Field review</h2><p>East quay access notes.</p>
<h2>Ferry times</h2><p>Saturday sailings only.</p><h2>New route</h2><p>Follow the towpath.</p>
<h2 id="step-free">Step-free access</h2><p>Updated map</p><h2 id="east-gate">Information kiosk</h2>
<pre>${"Harbour conditions\n".repeat(60)}</pre><h2>Field review</h2><p>West quay access notes.</p>
<blockquote id="safety-note">Read the harbour safety note</blockquote><blockquote>${"Additional harbour safety advice. ".repeat(32)}</blockquote>`;

function laterPreviewEntry(shape: unknown): string {
	if (shape === "targetless") {
		return "<main><span>Route preview without targets</span></main>";
	}
	return shape === "source-only" ? pathLater.padEnd(262_145, " ") : pathLater;
}

async function reviewTarget(
	fixture: ReadonlyDeep<Pick<ReviewHost, "active" | "runtime">>,
	phase: Exclude<ReviewFixturePhase, "resume">,
) {
	const months = [
		"January",
		"February",
		"March",
		"April",
		"May",
		"June",
		"July",
		"August",
		"September",
		"October",
		"November",
		"December",
	];
	const html = `<h2>Demo report</h2><details><summary>Quarterly breakdown</summary><p>Revenue by quarter</p></details>
<p>Authored content</p><h3>Monthly statements</h3><ol>${months.map((month) => `<li>${month}</li>`).join("")}</ol><hr>
<p id="example&lt;id&gt;">&lt;em&gt;Original context&lt;/em&gt; &amp; details</p>
<p>Retained paragraph text <kbd>Displaced key text</kbd> Trailing paragraph text</p>
<p>Long paragraph${"<br>Line".repeat(85)}<br><span>End of long paragraph</span></p><p>End of report</p>`;
	const columns = Array.from({ length: 36 }, (_, index) => `<td>Column ${index + 1}</td>`).join("");
	const pinLayout = `<h2>First target</h2><p></p><details><summary>Disclosure</summary><p>Closed target</p></details>
<pre>${"Spacer\n".repeat(40)}</pre><h2>${" ".repeat(600)}Q<strong>1</strong></h2><p></p>
<h2>Next target with a wide heading for the regional sales chart</h2>
<table><tr><td><table><tr><td colspan="24">Wide target</td></tr><tr>${columns}</tr></table></td></tr></table>
<table><tr><td colspan="36">Oversized target${"<br>Line".repeat(80)}</td></tr><tr>${columns}</tr></table>
<h2>Total</h2><h2>Total</h2><h2>Total (target 1 of 2)</h2>
<section><p>Press target</p><p>Release target</p></section>
<main>${"<br>".repeat(30)}</main>`;
	const entries = {
		initial: html,
		chart: `<h1>Cycle journeys</h1>
			<figure><figcaption>Journeys per day by route</figcaption>
			<details><summary>Canal <meter aria-label="Canal journeys" max="100" value="60"></meter> 60</summary>
				<p>Canal eastbound 38</p><p>Canal westbound 22</p></details>
			<details><summary>Station <meter aria-label="Station journeys" max="100" value="90"></meter> 90</summary>
				<p id="station-in">Station inbound 55</p><p>Station outbound 35</p></details></figure>`,
		comments: html,
		"source-only": html.padEnd(262_145, " "),
		"pin-layout": pinLayout,
		"long-pick-labels": `<h2>Market movement matrix: ${"MMMMMMMM ".repeat(4).trimEnd()}</h2>
<h2>Wholesale week overview: ${"WWWWWWWW ".repeat(4).trimEnd()}</h2>`,
		"earlier-pins": pathOriginal,
		"submitted-pins": pathOriginal,
		quote: "<details open><summary>Review</summary><p>Pre ca<em>fe</em>\u0301 🌍</p><p>and<br>🧑‍🚀 later</p></details>",
		"no-targets": "<main><span>Plain preview</span></main>",
		"empty-boxes": "<main><div></div><section><div></div></section></main>",
		"collapsed-target": `<details>${"<br>".repeat(60)}<p>Collapsed and below the fold</p></details>`,
	};
	const entry = entries[phase];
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
				files: [
					{ path: "index.html", content: { kind: "utf8", text: entry } },
					{ path: "notes.txt", content: { kind: "utf8", text: "Published notes" } },
				],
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
	if (phase === "comments" || phase === "submitted-pins") {
		const review = await nativeReviewCommands(fixture.active()).admit(
			fixture.runtime.session.extensionRunner.createCommandContext(),
			selection,
		);
		const authority = {
			signal: review.signal,
			requireCurrent: () => {
				review.requireRecipient();
			},
		};
		if (phase === "submitted-pins") {
			const snapshot = await client.read({ target: { kind: "version", ref: selection.ref } });
			const { targets } = await transformReviewRendition(snapshot);
			assert.ok(targets);
			await review.submitDocument(
				{ operationId: newOperationId(), expectedRevision: 0, userComment: originalComment },
				authority,
			);
			await pMap(
				earlierNotes,
				([label, userComment], index) => {
					const target = [...targets].find(([, item]) => item.label === label);
					assert.ok(target, label);
					const [nodeId, { label: _label, ...evidence }] = target;
					const pin = {
						kind: "pin",
						nodeId,
						position: label === "Field review" ? { x: 0.2, y: 0.75 } : { x: 0.5, y: 0.5 },
						...evidence,
					};
					return review.submitDocument(
						{ operationId: newOperationId(), expectedRevision: index + 1, userComment, pin },
						authority,
					);
				},
				{ concurrency: 1 },
			);
			return selection;
		}
		await pMap(
			Array.from({ length: 20 }, (_, index) => `Comment ${index + 1}`),
			(userComment, expectedRevision) =>
				review.submitDocument({ operationId: newOperationId(), expectedRevision, userComment }, authority),
			{ concurrency: 1 },
		);
	}
	return selection;
}

type ReviewRegistration = (
	pi: Readonly<ExtensionAPI>,
	host: {
		readonly handoff: DesktopHandoffDependencies;
		readonly agentDir: string;
		readonly writeDiagnostic: (message: string) => void;
	},
) => ReturnType<typeof registerPiAuthoringLifecycle>;

async function run(register: ReviewRegistration): Promise<void> {
	const [tuiMode, scratch, phase] = process.argv.slice(2);
	assert.ok(tuiMode === "regular" || tuiMode === "fullscreen");
	assert.ok(scratch !== undefined);
	assert.ok(
		phase === "initial" ||
			phase === "chart" ||
			phase === "comments" ||
			phase === "source-only" ||
			phase === "pin-layout" ||
			phase === "long-pick-labels" ||
			phase === "earlier-pins" ||
			phase === "submitted-pins" ||
			phase === "quote" ||
			phase === "no-targets" ||
			phase === "empty-boxes" ||
			phase === "collapsed-target" ||
			phase === "resume",
	);
	const root = await realpath(scratch);
	const file = join(root, "review.jsonl");
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	const diagnostics: string[] = [];
	let pairingDisplayed = false;
	let watchPairingEntry = false;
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
			register(
				{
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
				},
				{
					handoff: handoffFixture(),
					agentDir,
					writeDiagnostic: (message) => {
						diagnostics.push(message);
					},
				},
			),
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
				if (data.includes("Enter the pairing code from the browser, then press Enter.")) {
					pairingDisplayed = false;
				}
				if (watchPairingEntry && data.includes("Pairing code: 1 of 8 characters entered")) {
					watchPairingEntry = false;
					reply("pairing-entry", true);
				}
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
		let selection = phase === "resume" ? undefined : await reviewTarget(fixture, phase);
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
			if (typeof message === "object" && message !== null && "endViewerReview" in message) {
				terminal.input("\u0003");
				reply("viewer-review-ended", true);
			}
			if (typeof message === "object" && message !== null && "watchPairingEntry" in message) {
				watchPairingEntry = true;
			}
			if (typeof message === "object" && message !== null && "continueConversation" in message) {
				sessionManager.appendMessage({ role: "user", content: "Continue the conversation", timestamp: 2 });
				sessionManager.appendCustomEntry("fixture-review-continuation");
				reply("continued", true);
			}
			if (typeof message === "object" && message !== null && "hiddenPoint" in message) {
				sessionManager.appendMessage({ role: "user", content: "Check this version", timestamp: 3 });
				reply("hidden", true);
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
						!writes.join("").includes("Submitted annotation") &&
						!writes.join("").includes("Local annotation"),
				);
			} catch {
				reply("checked", false);
			}
		};
		const openPreview = async (message: unknown): Promise<void> => {
			if (selection === undefined || typeof message !== "object" || message === null || !("openPreview" in message)) {
				return;
			}
			try {
				const client = fixture.active().connect("browser-viewer-test");
				const receipt = await client.open({
					target: { kind: "binding", bindingId: selection.bindingId },
					viewer: "static",
					launch: true,
				});
				reply("preview-ready", receipt.launch === "opened");
			} catch {
				reply("preview-ready", false);
			}
		};
		const publishLaterPreview = async (message: unknown): Promise<void> => {
			if (
				(phase !== "earlier-pins" && phase !== "submitted-pins") ||
				selection === undefined ||
				typeof message !== "object" ||
				message === null ||
				!("publishLaterPreview" in message)
			) {
				return;
			}
			try {
				const client = fixture.active().connect("browser-review-test");
				const text = laterPreviewEntry(message.publishLaterPreview);

				const published = await client.publish(
					{
						bindingId: selection.bindingId,
						expectedBindingGeneration: selection.expectedBindingGeneration,
						base_version: selection.ref.version,
						versionDescription: "Updated harbour walking report",
						source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text } }] },
					},
					{ operationId: newOperationId() },
				);
				selection = {
					bindingId: published.binding.id,
					expectedBindingGeneration: published.binding.generation,
					ref: published.version.ref,
				};
				reply("published-preview", JSON.stringify(selection));
			} catch (error) {
				reply("published-preview", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
			}
		};
		process.on("message", (message: unknown) => {
			void check(message);
			void openPreview(message);
			void publishLaterPreview(message);
		});
		reply("ready", selection === undefined ? true : JSON.stringify(selection));
		await mode.run();
	} finally {
		mode.stop();
		await fixture.close();
	}
}

export async function runReviewTerminal(register: ReviewRegistration): Promise<void> {
	try {
		await run(register);
	} catch (error) {
		process.stderr.write(`${inspect(error)}\n`);
		process.exitCode = 1;
		process.disconnect?.();
	}
}
