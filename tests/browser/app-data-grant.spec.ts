import { addAbortListener } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { expect, test as base } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { ReadonlyDeep } from "type-fest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { appDataInspectionSelection } from "../../src/domain/app-data-selection.ts";
import type { AppDataSelection } from "../../src/domain/app-data-selection.ts";
import { parseAppDataMutation } from "../../src/domain/app-data.ts";
import { dataFields } from "../../src/domain/input-errors.ts";
import { registerNativePiAuthoring } from "../../src/pi/native-authoring.ts";
import { AppDataGrantApprovalError, presentAppDataGrantApproval } from "../../src/server/app-data-grant-approval.ts";
import type { LocalApprovalDecision } from "../../src/server/local-approval.ts";
import { nodeLocalApprovalDependencies } from "../../src/server/node-local-approval.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { loadSdkPublicExport } from "../pi/artefact-tool-fixture.ts";
import { authoringRuntimeFixture } from "../pi/authoring-runtime-fixture.ts";

const test = base.extend({
	launchOptions: ({ launchOptions }, use) => use({ ...launchOptions, chromiumSandbox: true }),
});
test.use({ trace: "off", screenshot: "off", video: "off" });

const grantHeading = "Grant application data access";
const warning =
	"Values read by the agent can enter the model context and be retained in the Pi transcript. Grant access only if you are willing to share those values.";
const authoredTitle = "Synthetic authored title";
const authoredDescription = "Synthetic authored description";
const authoredBody = "Synthetic authored body";
const key = "synthetic-key";
const value = "synthetic-value";
const privateText = [authoredTitle, authoredDescription, authoredBody, key, value];
const denied = {
	schemaVersion: 1,
	ok: false,
	error: {
		code: "not_authorised",
		message: "Application data is not authorised for the exact version and binding.",
		retryable: false,
	},
};

async function browserTransport(
	page: Readonly<Pick<Page, "route" | "goto" | "locator" | "evaluate" | "getByRole" | "waitForResponse" | "keyboard">>,
) {
	let reviewUrl = "";
	let decisionUrl = "";
	const review = Promise.withResolvers<boolean>();
	const requests: string[] = [];
	await page.route("**/*", async (route) => {
		const request = route.request();
		const reviewRequest = request.method() === "GET" && request.url() === reviewUrl;
		const decisionRequest = request.method() === "POST" && request.url() === decisionUrl;
		const allowed = reviewRequest || decisionRequest;
		const expected = decisionRequest ? "decision" : "review";
		requests.push(allowed ? expected : "unexpected");
		try {
			await (allowed ? route.continue() : route.abort());
		} catch {
			requests.push("route failed");
		}
	});
	return {
		requests,
		opened: review.promise,
		open: (url: string, _signal: Readonly<AbortSignal>, requireCurrent: () => void): Promise<void> => {
			requireCurrent();
			// The handoff and browser navigation complete independently, as with a desktop opener.
			if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]*\/review\/[a-f0-9]{64}$/u.test(url) || reviewUrl !== "") {
				throw new Error("Unexpected grant handoff");
			}
			reviewUrl = url;
			void (async () => {
				try {
					const response = await page.goto(url);
					const headers = response?.headers();
					const action = await page.locator("form").getAttribute("action");
					if (action === null || !/^\/decision\/[a-f0-9]{64}$/u.test(action)) {
						review.resolve(false);
						return;
					}
					const target = new URL(action, url).href;
					const policy = headers?.["content-security-policy"]?.split("; ");
					const document = await response?.text();
					const trusted =
						response?.status() === 200 &&
						headers?.["cache-control"] === "no-store" &&
						headers["x-frame-options"] === "DENY" &&
						headers["referrer-policy"] === "same-origin" &&
						policy?.length === 5 &&
						policy.includes("default-src 'none'") &&
						policy.includes("base-uri 'none'") &&
						policy.includes("frame-ancestors 'none'") &&
						policy.includes(`form-action ${target}`) &&
						policy.some((directive) => /^style-src 'sha256-[A-Za-z0-9+/]+=*'$/u.test(directive)) &&
						document !== undefined &&
						![...privateText, url].some((text) => document.includes(text));
					if (trusted) {
						decisionUrl = target;
					}
					review.resolve(trusted);
				} catch {
					review.resolve(false);
				}
			})();
			return Promise.resolve();
		},
		checkForm: async (rows: readonly string[]) => {
			try {
				const shown = await page.evaluate(() => ({
					headings: [...document.querySelectorAll("main h1")].map((node) => node.textContent),
					paragraphs: [...document.querySelectorAll("main p")].map((node) => node.textContent),
					selection: [...document.querySelectorAll("dt, dd")].map((node) => node.textContent),
					forms: [...document.forms].map((form) => form.method),
					controls: [...document.querySelectorAll("button")].map((button) => button.textContent),
					otherControls: document.querySelectorAll("script, iframe, object, embed, a, input, select, textarea").length,
				}));
				return {
					heading: isDeepStrictEqual(shown.headings, [grantHeading]),
					warning: isDeepStrictEqual(shown.paragraphs, [
						"This allows Pi's agent to read live application data for this exact selection.",
						warning,
					]),
					selection: isDeepStrictEqual(shown.selection, rows),
					controls:
						isDeepStrictEqual(shown.forms, ["post"]) &&
						isDeepStrictEqual(shown.controls, ["Cancel", grantHeading]) &&
						shown.otherControls === 0,
				};
			} catch {
				throw new Error("Could not inspect the trusted grant form");
			}
		},
		submit: async (cancel: boolean) => {
			try {
				await page.getByRole("button", { name: cancel ? "Cancel" : grantHeading, exact: true }).focus();
				const [response] = await Promise.all([
					page.waitForResponse((reply) => reply.request().method() === "POST" && reply.url() === decisionUrl),
					page.keyboard.press("Enter"),
				]);
				const received = await response.text();
				return {
					status: response.status(),
					acknowledged: received.includes("<h1>Response received</h1>"),
					cancelled: received.includes("Grant cancelled. This request will not grant application data access."),
					unavailable: received === "No approval is available for this request.",
					closedPolicy: response.headers()["content-security-policy"]?.endsWith("; form-action 'none'") === true,
					noPrivateContent: ![...privateText, reviewUrl, decisionUrl].some((text) => received.includes(text)),
				};
			} catch {
				throw new Error("Could not submit the original grant form");
			}
		},
	};
}

function waitForDismissal(signal: Readonly<AbortSignal>): Promise<undefined> {
	if (signal.aborted) {
		return Promise.resolve(void 0);
	}
	const dismissed = Promise.withResolvers<undefined>();
	addAbortListener(signal, () => {
		dismissed.resolve(void 0);
	});
	return dismissed.promise;
}

type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;

function hasStreamFactory(sdk: unknown): sdk is { readonly createAssistantMessageEventStream: () => Stream } {
	return (
		typeof sdk === "object" &&
		sdk !== null &&
		"createAssistantMessageEventStream" in sdk &&
		typeof sdk.createAssistantMessageEventStream === "function"
	);
}

type AgentStream = AgentSession["agent"]["streamFunction"];

async function getThroughPi(
	session: ReadonlyDeep<Pick<AgentSession, "prompt" | "sessionManager" | "subscribe">>,
	installStream: (stream: AgentStream) => () => void,
	selection: AppDataSelection,
	id: string,
	result: Readonly<object>,
	isError: boolean,
) {
	const sdk = await loadSdkPublicExport("@earendil-works/pi-ai");
	if (!hasStreamFactory(sdk)) {
		throw new Error("Offline Pi fixture stream is unavailable");
	}
	const content = [{ type: "text", text: JSON.stringify(result, undefined, 2) }];
	const toolResults: boolean[] = [];
	const delivered: boolean[] = [];
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_end" && event.toolCallId === id) {
			const fields = dataFields(event.result);
			toolResults.push(
				event.isError === isError &&
					isDeepStrictEqual(fields.get("structuredContent"), result) &&
					isDeepStrictEqual(fields.get("content"), content),
			);
		}
	});
	let called = false;
	const restoreStream = installStream((model, context) => {
		if (called) {
			delivered.push(
				context.messages.some(
					(message) =>
						message.role === "toolResult" && message.toolCallId === id && isDeepStrictEqual(message.content, content),
				),
			);
		}
		const stream = sdk.createAssistantMessageEventStream();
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
					: [
							{
								type: "toolCall",
								id,
								name: "artefact_data",
								arguments: { action: "get", selection: { ...selection, ref: { ...selection.ref } }, key },
							},
						],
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
	});
	try {
		await session.prompt("Check the scoped application data read");
	} finally {
		restoreStream();
		unsubscribe();
	}
	const transcript = session.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id
				? [isDeepStrictEqual(entry.message.content, content)]
				: [],
		);
	expect({ toolResults, delivered, transcript }).toStrictEqual({
		toolResults: [true],
		delivered: [true],
		transcript: [true],
	});
}

async function commandEndedBeforeReview(command: Promise<void>): Promise<never> {
	await Promise.allSettled([command]);
	throw new Error("Grant command settled before the browser barrier");
}

for (const [decision, expectedOutcome] of [
	["approve", "approved"],
	["cancel", "cancelled"],
	["expire", "expired"],
	["revoke", "cancelled"],
] as const) {
	test(`released Pi application data grant: ${decision} the original Chromium review`, async ({ page }) => {
		const browser = await browserTransport(page);
		const inactive = decision === "expire" || decision === "revoke";
		const closing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const cleanup = new AbortController();
		const scheduled = Promise.withResolvers<() => void>();
		let now = 0;
		let expiryDelay = 0;
		let expiryDisposals = 0;
		let diagnostics = 0;
		const outcomes: LocalApprovalDecision[] = [];
		const node = nodeLocalApprovalDependencies(
			{
				open: browser.open,
				monotonicNow: () => now,
				scheduleExpiry: (expire, delayMs) => {
					expiryDelay = delayMs;
					scheduled.resolve(() => {
						now += delayMs;
						expire();
					});
					return () => {
						expiryDisposals += 1;
					};
				},
			},
			AppDataGrantApprovalError,
		);
		const startup: { ui?: ExtensionUIContext } = {};
		const host = await authoringRuntimeFixture({
			extensionTools: true,
			register: (pi, _lifecycle, paths) => {
				pi.on("session_start", (_event, ctx) => {
					startup.ui = ctx.ui;
				});
				return registerNativePiAuthoring(pi, {
					getAgentDir: () => paths.agentDir,
					onDiagnostic: () => {
						diagnostics += 1;
					},
					presentAppDataGrant: async (request) => {
						const outcome = await presentAppDataGrantApproval(request, {
							...node,
							listen: async (handler) => {
								const listener = await node.listen(handler);
								return {
									...listener,
									close: async () => {
										// Sample the inactive handler through the original form before disposing its socket.
										closing.resolve();
										if (inactive) {
											await release.promise;
										}
										await listener.close();
									},
								};
							},
						});
						outcomes.push(outcome);
						return outcome;
					},
				});
			},
		});
		const { session } = host.runtime;
		const installStream = (stream: AgentStream) => {
			const previous = session.agent.streamFunction;
			session.agent.streamFunction = stream;
			return () => {
				session.agent.streamFunction = previous;
			};
		};
		let command = Promise.resolve();
		const resources: { root?: StoreRoot } = {};
		try {
			const { ui } = startup;
			if (ui === undefined) {
				throw new Error("Released Pi did not initialise its UI context");
			}
			const dialogs: boolean[] = [];
			const notices: boolean[] = [];
			let errors = 0;
			await session.bindExtensions({
				mode: "tui",
				onError: () => {
					errors += 1;
				},
				uiContext: {
					...ui,
					select: (_title, choices, options) => {
						dialogs.push(isDeepStrictEqual(choices, ["Cancel grant"]));
						if (options?.signal === undefined) {
							throw new Error("Grant cancellation control was not scoped to the review");
						}
						return waitForDismissal(AbortSignal.any([options.signal, cleanup.signal]));
					},
					notify: (message, type) => {
						notices.push(
							type === "info" &&
								message === "Agent read access to application data granted for this version and binding.",
						);
					},
				},
			});
			const root = await StoreRoot.open(join(host.directory, "agent", "artefacts"));
			resources.root = root;
			const client = host.active().connect("artefact-tool");
			const { binding: draft } = await client.create(
				{ format: "html", title: authoredTitle, description: authoredDescription, feedback: "pi" },
				{ operationId: newOperationId() },
			);
			const { binding, version } = await client.publish(
				{
					bindingId: draft.id,
					expectedBindingGeneration: draft.generation,
					appData: true,
					versionDescription: "First",
					source: {
						kind: "files",
						files: [{ path: "index.html", content: { kind: "utf8", text: `<h1>${authoredBody}</h1>` } }],
					},
				},
				{ operationId: newOperationId() },
			);
			const selection = appDataInspectionSelection({
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				ref: version.ref,
			});
			const receipt = await new AppDataStore(root).mutate(
				binding.artefactId,
				"offline-fixture",
				parseAppDataMutation("create", { key, value, operationId: newOperationId() }),
				() => {},
			);
			const dataPath = join(root.paths.appData, `${binding.artefactId}.json`);
			const readState = () => readFile(dataPath, "utf8");
			const initialState = await readState();
			const anchor = session.sessionManager.getLeafId();
			if (typeof anchor !== "string") {
				throw new TypeError("The published binding has no branch anchor");
			}
			await getThroughPi(session, installStream, selection, "before-review", denied, true);
			const entries = structuredClone(session.sessionManager.getEntries());
			command = session.prompt(`/artefacts data-grant ${JSON.stringify(selection)}`);
			const early = commandEndedBeforeReview(command);
			expect(await Promise.race([browser.opened, early]), "trusted loopback review and response policy").toBe(true);
			expect(
				await browser.checkForm([
					"Artefact ID",
					selection.ref.artefactId,
					"Version",
					String(selection.ref.version),
					"Binding ID",
					selection.bindingId,
					"Binding generation",
					selection.expectedBindingGeneration,
				]),
			).toStrictEqual({ heading: true, warning: true, selection: true, controls: true });
			expect((await readState()) === initialState, "review must not modify application data").toBe(true);
			if (decision === "expire") {
				const expire = await scheduled.promise;
				expire();
			} else if (decision === "revoke") {
				const navigation = await session.navigateTree(anchor);
				expect(!navigation.cancelled && session.sessionManager.getLeafId() === anchor).toBe(true);
			}
			if (inactive) {
				await Promise.race([closing.promise, early]);
			}
			expect(await browser.submit(decision === "cancel")).toStrictEqual({
				status: inactive ? 404 : 200,
				acknowledged: !inactive,
				cancelled: decision === "cancel",
				unavailable: inactive,
				closedPolicy: true,
				noPrivateContent: true,
			});
			release.resolve();
			await command;
			expect(
				isDeepStrictEqual(session.sessionManager.getEntries(), entries),
				"review must not enter the transcript",
			).toBe(true);
			const approved = decision === "approve";
			const granted = {
				schemaVersion: 1,
				ok: true,
				action: "get",
				value: { incarnation: receipt.incarnation, document: { key, revision: receipt.revision, value } },
			};
			await getThroughPi(session, installStream, selection, "after-review", approved ? granted : denied, !approved);
			expect({
				requests: browser.requests,
				dialogs,
				notices,
				errors,
				diagnostics,
				expiryDelay,
				expiryDisposals,
				outcomes,
			}).toStrictEqual({
				requests: ["review", "decision"],
				dialogs: [true],
				notices: approved ? [true] : [],
				errors: 0,
				diagnostics: 0,
				expiryDelay: 120_000,
				expiryDisposals: 1,
				outcomes: [expectedOutcome],
			});
			expect((await readState()) === initialState, "grant and get must not modify application data").toBe(true);
		} finally {
			cleanup.abort();
			release.resolve();
			await Promise.allSettled([command]);
			try {
				await resources.root?.close();
			} finally {
				await host.close();
			}
		}
	});
}
