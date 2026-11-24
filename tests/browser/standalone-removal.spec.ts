import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";

import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { expect, test as base } from "@playwright/test";
import type { Response } from "@playwright/test";

import { newOperationId } from "../../src/api/identifiers.ts";
import { parseAppDataMutation } from "../../src/domain/app-data.ts";
import { createStandaloneArtefacts } from "../../src/extension.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { authoringRuntimeFixture } from "../pi/authoring-runtime-fixture.ts";
import { captureTerminal } from "../pi/interactive-terminal-fixture.ts";

interface StandaloneRemoval {
	readonly host: Awaited<ReturnType<typeof authoringRuntimeFixture>>;
	readonly root: StoreRoot;
	readonly run: (command: string) => Promise<void>;
	readonly opened: Promise<Response | null>;
	readonly handoffs: () => number;
	readonly dialogs: readonly (readonly string[])[];
	readonly notifications: readonly { readonly message: string; readonly type: string | undefined }[];
	readonly screen: ReturnType<typeof captureTerminal> | undefined;
	readonly diagnostics: readonly string[];
}

const test = base.extend<{ removal: StandaloneRemoval; nativeTerminal: boolean }>({
	nativeTerminal: [false, { option: true }],
	removal: async ({ page, nativeTerminal }, use) => {
		const opened = Promise.withResolvers<Response | null>();
		let handoffs = 0;
		const dialogs: string[][] = [];
		const notifications: StandaloneRemoval["notifications"][number][] = [];
		const diagnostics: string[] = [];
		const cleanup = new AbortController();
		const startup: { ui?: ExtensionUIContext } = {};
		const host = await authoringRuntimeFixture({
			register: (pi, _lifecycle, paths) => {
				pi.on("session_start", (_event, ctx) => {
					const { ui } = ctx;
					startup.ui = ui;
				});
				return createStandaloneArtefacts(
					{
						platform: "linux",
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
									const url: unknown = request[2];
									assert.ok(typeof url === "string");
									handoffs += 1;
									const firstHandoff = handoffs === 1;
									if (firstHandoff) {
										opened.resolve(page.goto(url));
									}
									done();
									queueMicrotask(() => {
										child.emit("exit", firstHandoff ? 0 : 1);
									});
								},
							});
							const child = Object.assign(new ChildProcess(), { stdin });
							return child;
						},
					},
					() => paths.agentDir,
					{
						writeDiagnostic: (message) => {
							diagnostics.push(message);
						},
					},
				)(pi);
			},
		});
		const { session } = host.runtime;
		const screen = nativeTerminal ? captureTerminal(120, 32) : undefined;
		const mode =
			screen === undefined
				? undefined
				: new InteractiveMode(host.runtime, {
						terminal: screen.terminal,
						tuiMode: "regular",
						initialThemeSetting: "dark",
					});
		const commands: Promise<void>[] = [];
		try {
			if (mode === undefined) {
				const { ui } = startup;
				assert.ok(ui);
				await session.bindExtensions({
					mode: "tui",
					uiContext: {
						...ui,
						select: async (_title, choices, options): Promise<undefined> => {
							dialogs.push(choices);
							assert.ok(options?.signal);
							const signal = AbortSignal.any([options.signal, cleanup.signal]);
							// Dismiss unexpected replay reviews so the test can report them.
							if (dialogs.length === 1 && !signal.aborted) {
								const dismissed = Promise.withResolvers<void>();
								signal.addEventListener(
									"abort",
									() => {
										dismissed.resolve();
									},
									{ once: true },
								);
								await dismissed.promise;
							}
						},
						notify: (message, type) => {
							notifications.push({ message, type });
						},
					},
				});
			} else {
				await mode.init();
			}
			const root = await StoreRoot.open(join(host.directory, "agent", "artefacts"));
			try {
				await use({
					host,
					root,
					run: (command) => {
						const pending = session.prompt(command);
						commands.push(pending);
						return pending;
					},
					opened: opened.promise,
					handoffs: () => handoffs,
					dialogs,
					notifications,
					screen,
					diagnostics,
				});
			} finally {
				await root.close();
			}
		} finally {
			cleanup.abort();
			try {
				await host.close();
			} finally {
				mode?.stop();
				await Promise.allSettled(commands);
			}
		}
	},
});

async function prepareRemoval(root: StoreRoot, host: Readonly<Pick<StandaloneRemoval["host"], "active">>) {
	const client = host.active().connect("artefact-tool");
	const { binding: draft } = await client.create(
		{ format: "html", title: "Local tracker", description: "Private application data", feedback: "pi" },
		{ operationId: newOperationId() },
	);
	const { binding, version } = await client.publish(
		{
			bindingId: draft.id,
			expectedBindingGeneration: draft.generation,
			versionDescription: "First",
			source: {
				kind: "files",
				files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Local tracker</h1>" } }],
			},
		},
		{ operationId: newOperationId() },
	);
	const store = new AppDataStore(root);
	const seed = (value: string) =>
		store.mutate(
			binding.artefactId,
			"offline-fixture",
			parseAppDataMutation("create", { key: "private-key", value, operationId: newOperationId() }),
			() => {},
		);
	const { incarnation, revision } = await seed("private-value");
	const readState = () => readFile(join(root.paths.appData, `${binding.artefactId}.json`), "utf8");
	const operationId = newOperationId();
	const command = `/artefacts data-remove ${JSON.stringify({ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref, operationId })}`;
	return { binding, version, store, seed, readState, operationId, command, incarnation, revision };
}

for (const [button, outcome] of [
	["Remove application data", "removes private data after browser approval and replays without review"],
	["Cancel", "preserves private data after browser cancellation"],
] as const) {
	test(`standalone Pi ${outcome}`, async ({ page, removal }) => {
		const { host, run } = removal;
		const { session } = host.runtime;
		const { binding, version, store, seed, readState, operationId, command, incarnation, revision } =
			await prepareRemoval(removal.root, host);
		const initialState = await readState();
		const entries = structuredClone(session.sessionManager.getEntries());
		const pending = run(command);
		const review = await Promise.race([
			removal.opened,
			pending.then(() => {
				throw new Error(`Removal command ended before the review loaded: ${JSON.stringify(removal.notifications)}`);
			}),
		]);
		expect(review?.status()).toBe(200);
		await expect(page.getByRole("heading", { name: "Remove application data", level: 1 })).toBeVisible();
		await expect(page.locator("dd")).toHaveText([
			binding.artefactId,
			String(version.ref.version),
			binding.id,
			binding.generation,
			operationId,
		]);
		await expect(page.locator("main")).not.toContainText("private-value");
		await expect(readState()).resolves.toBe(initialState);

		await page.getByRole("button", { name: button, exact: true }).focus();
		const { origin } = new URL(page.url());
		const [reply] = await Promise.all([
			page.waitForResponse(
				(response) => response.request().method() === "POST" && new URL(response.url()).origin === origin,
			),
			page.keyboard.press("Enter"),
		]);
		expect(reply.status()).toBe(200);
		await expect(page.getByRole("heading", { name: "Response received", level: 1 })).toBeVisible();
		await pending;

		const metadata = `Operation: ${operationId}\nDocuments: 1\nIncarnation: ${incarnation}\nRevision: ${revision}`;
		const expectedNotifications: StandaloneRemoval["notifications"] =
			button === "Cancel"
				? []
				: [
						{ message: `Application data removed.\n${metadata}`, type: "info" },
						{ message: `Application data removal already committed for this operation.\n${metadata}`, type: "info" },
					];
		if (button === "Cancel") {
			await expect(readState()).resolves.toBe(initialState);
		} else {
			await expect(
				store.read(
					binding.artefactId,
					() => {},
					(state) => state,
				),
			).resolves.toBeUndefined();
			await seed("recreated-value");
			const recreatedState = await readState();
			await run(command);
			await expect(readState()).resolves.toBe(recreatedState);
		}
		expect({
			handoffs: removal.handoffs(),
			dialogs: removal.dialogs,
			notifications: removal.notifications,
			entries: session.sessionManager.getEntries(),
			errors: host.errors,
		}).toStrictEqual({
			handoffs: 1,
			dialogs: [["Cancel removal"]],
			notifications: expectedNotifications,
			entries,
			errors: [],
		});
	});
}

test.describe("released Pi terminal removal review", () => {
	test.use({ nativeTerminal: true });

	for (const [approveInBrowser, name] of [
		[false, "cancels from the terminal with the browser review open"],
		[true, "displays the result and restores the editor after browser approval"],
	] as const) {
		test(name, async ({ page, removal }) => {
			const { screen, host, run } = removal;
			assert.ok(screen);
			const { binding, store, readState, command } = await prepareRemoval(removal.root, host);
			const initial = await readState();
			const dialog = screen.frame((text) => text.includes("Cancel removal"));
			const pending = run(command);
			const [frame, response] = await Promise.race([
				Promise.all([dialog, removal.opened]),
				pending.then(() => assert.fail("Removal ended before the review opened")),
			]);
			expect(frame).toContain("Review application data removal in your browser");
			expect(response?.status()).toBe(200);
			const approve = page.getByRole("button", { name: "Remove application data", exact: true });
			await expect(approve).toBeVisible();
			await expect(readState()).resolves.toBe(initial);

			if (approveInBrowser) {
				const notice = screen.frame((text) => text.includes("Application data removed."));
				await approve.click();
				await expect(page.getByRole("heading", { name: "Response received", level: 1 })).toBeVisible();
				await pending;
				await expect(notice).resolves.not.toContain("Cancel removal");
				await expect(
					store.read(
						binding.artefactId,
						() => {},
						(state) => state,
					),
				).resolves.toBeUndefined();
			} else {
				screen.input("\r");
				await pending;
				await expect(readState()).resolves.toBe(initial);
			}
			const editor = screen.frame((text) => text.includes("editor-ready"));
			screen.input("editor-ready");
			await expect(editor).resolves.not.toContain("Cancel removal");
			expect({ handoffs: removal.handoffs(), errors: host.errors, diagnostics: removal.diagnostics }).toStrictEqual({
				handoffs: 1,
				errors: [],
				diagnostics: [],
			});
		});
	}
});
