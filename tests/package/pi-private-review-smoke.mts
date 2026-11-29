import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import type { AgentSession, InteractiveMode, InteractiveModeOptions } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

interface ReviewSelection {
	readonly bindingId: string;
	readonly expectedBindingGeneration: string;
	readonly ref: { readonly artefactId: string; readonly version: number };
}

type CreateTui = (
	terminal: NonNullable<InteractiveModeOptions["terminal"]>,
) => Readonly<Pick<InteractiveMode, "init" | "stop">>;

export type WithGioHandoff = <Result>(use: (receive: () => Promise<string>) => Promise<Result>) => Promise<Result>;

const draftText = "Synthetic packed private review draft\nSecond line";
const annotationText = "Synthetic packed submitted annotation\nLocal review only";

type PostDecision = (fields: Readonly<Record<string, string>>) => Promise<Response>;

async function expectDecisionPage(pending: Promise<Response>, heading: string): Promise<void> {
	const response = await pending;
	assert.equal(response.status, 200);
	const html = await response.text();
	assert.equal(html.includes(`<h1>${heading}</h1>`), true);
}

function noop(): void {}

function isCapability(value: string | undefined): value is string {
	return value?.length === 64 && Buffer.from(value, "hex").toString("hex") === value;
}

export async function exercisePackedPrivateReview(
	createTui: CreateTui,
	session: ReadonlyDeep<Pick<AgentSession, "prompt" | "sessionManager">>,
	selection: ReviewSelection,
	withGioHandoff: WithGioHandoff,
): Promise<readonly string[]> {
	const sessionFile = session.sessionManager.getSessionFile();
	assert.ok(sessionFile !== undefined);
	const frames: string[] = [];
	let mounted = Promise.withResolvers<void>();
	let paired = Promise.withResolvers<void>();
	let input: ((value: string) => void) | undefined = void 0;
	const terminal: NonNullable<InteractiveModeOptions["terminal"]> = {
		columns: 100,
		rows: 45,
		kittyProtocolActive: false,
		start: (receive) => {
			input = receive;
		},
		stop: noop,
		drainInput: () => Promise.resolve(),
		write: (frame) => {
			frames.push(frame);
			if (frame.includes("Private review in browser")) {
				mounted.resolve();
			}
			if (frame.includes("Browser paired. Continue in the browser.")) {
				paired.resolve();
			}
		},
		moveBy: noop,
		hideCursor: noop,
		showCursor: noop,
		clearLine: noop,
		clearFromCursor: noop,
		clearScreen: noop,
		setTitle: noop,
		setProgress: noop,
		setProgramStatus: noop,
	};
	const tui = createTui(terminal);
	try {
		await tui.init();
		const entriesBefore = JSON.stringify(session.sessionManager.getEntries());
		const transcriptBefore = await readFile(sessionFile, "utf8");
		const privateValues = [draftText, ...draftText.split("\n"), ...annotationText.split("\n")];
		const useForm = (
			action: "edit" | "discard" | "annotate",
			use: (html: string, post: PostDecision) => Promise<void>,
		) =>
			withGioHandoff(async (receive) => {
				mounted = Promise.withResolvers<void>();
				paired = Promise.withResolvers<void>();
				const args = JSON.stringify(selection);
				const command = session.prompt(`/artefacts-review ${action === "edit" ? args : `${action} ${args}`}`);
				const [url] = await Promise.race([
					Promise.all([receive(), mounted.promise]),
					command.then(() => {
						throw new Error("Pi completed the packed command before showing the private review form");
					}),
				]);
				const target = URL.parse(url);
				assert.ok(target !== null, "Expected a parseable review URL");
				const reviewUrl = `${target.origin}/review`;
				assert.ok(
					target.protocol === "http:" && target.hostname === "127.0.0.1" && target.port !== "" && url === reviewUrl,
					"Expected only the non-secret IPv4 loopback path in desktop arguments",
				);
				const pairing = await fetch(reviewUrl, { redirect: "error" });
				assert.equal(pairing.status, 200);
				const offer = await pairing.text();
				const ticket = offer.split('name="pairing" value="')[1]?.split('"')[0];
				const code = offer.split('id="pairing-code">')[1]?.split("<")[0];
				assert.ok(isCapability(ticket));
				assert.ok(code !== undefined);
				assert.equal(/^[a-f0-9]{8}$/u.test(code), true);
				assert.ok(input !== undefined);
				for (const character of code) {
					input(character);
				}
				input("\r");
				await paired.promise;
				const headers = { "Content-Type": "application/x-www-form-urlencoded", Origin: target.origin };
				const form = await fetch(reviewUrl, {
					method: "POST",
					headers,
					body: `pairing=${ticket}`,
					redirect: "error",
				});
				assert.equal(form.status, 200);
				const html = await form.text();
				assert.equal(html.includes('name="userComment"'), action !== "discard");
				assert.ok(html.includes(`<dt>Version</dt><dd>${selection.ref.version}</dd>`));
				for (const id of [selection.bindingId, selection.expectedBindingGeneration, selection.ref.artefactId]) {
					assert.ok(html.includes(`<dd><code>${id}</code></dd>`));
				}
				const decisionKey = html.split('name="capability" value="')[1]?.split('"')[0];
				assert.ok(isCapability(decisionKey) && decisionKey !== ticket, "Expected a separate form action capability");
				const decisionUrl = `${target.origin}/decision`;
				assert.equal(html.includes('action="/decision"'), true);
				const post: PostDecision = (fields) =>
					fetch(decisionUrl, {
						method: "POST",
						headers,
						body: new URLSearchParams({ capability: decisionKey, ...fields }).toString(),
						redirect: "error",
					});
				await use(html, post);
				await expectDecisionPage(
					post({ decision: "close" }),
					action === "annotate" ? "Annotation form closed" : "Private draft form closed",
				);
				await command;
				await assert.rejects(fetch(reviewUrl, { redirect: "error" }), TypeError);
				privateValues.push(ticket, decisionKey, code);
			});
		await useForm("edit", async (html, post) => {
			assert.equal(html.includes("\n</textarea>"), true, "Expected an empty draft before Save");
			await expectDecisionPage(post({ decision: "save", userComment: draftText }), "Private draft saved");
		});
		await useForm("edit", (html) => {
			assert.equal(html.includes(`\n${draftText}</textarea>`), true, "Expected the saved multiline draft");
			return Promise.resolve();
		});
		await useForm("annotate", async (html, post) => {
			assert.equal(html.includes("Save private draft") || html.includes(draftText), false);
			await expectDecisionPage(post({ decision: "annotate", userComment: annotationText }), "Annotation added");
		});
		await useForm("annotate", (html) => {
			assert.equal(html.includes(annotationText), true, "Expected the submitted annotation");
			return Promise.resolve();
		});
		await useForm("discard", async (html, post) => {
			assert.equal(
				draftText.split("\n").some((line) => html.includes(line)),
				false,
			);
			await expectDecisionPage(post({ decision: "discard" }), "Private draft discarded");
		});
		await useForm("edit", (html) => {
			assert.equal(html.includes("\n</textarea>"), true, "Expected an empty draft after Discard");
			return Promise.resolve();
		});
		assert.equal(
			privateValues.some((value) => frames.join("").includes(value)),
			false,
			"Private review reached Pi's TUI",
		);
		assert.equal(
			JSON.stringify(session.sessionManager.getEntries()) === entriesBefore,
			true,
			"Private review changed Pi entries",
		);
		assert.equal(
			(await readFile(sessionFile, "utf8")) === transcriptBefore,
			true,
			"Private review changed the transcript",
		);
		return privateValues;
	} finally {
		tui.stop();
	}
}
