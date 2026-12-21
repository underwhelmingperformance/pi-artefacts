import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { basename } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot } from "../../src/api/types.ts";
import type { AppDataReceipt } from "../../src/domain/app-data.ts";
import type { AppDataGrantApprovalPresenter } from "../../src/server/app-data-grant-approval.ts";
import { AppDataAuthorityError } from "../../src/service/app-data-service.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import type { KernelLockProvider } from "../../src/storage/kernel-lock.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { seedInspectionData } from "./native-app-data-fixture.ts";
import {
	closeNativePiFixtures,
	fixture,
	invokeTool,
	lastRoot,
	observeTui,
	publishForInspection,
} from "./native-authoring-fixture.ts";

async function grantFixture(options: Parameters<typeof fixture>[0]) {
	const value = await fixture(options);
	return {
		...value,
		requestPageData: (binding: BindingSnapshot, approved: boolean) =>
			value.host.active().grantPageData(
				value.host.runtime.session.extensionRunner.createCommandContext(),
				grantSelection(binding),
				() => true,
				() => Promise.resolve(approved),
				new AbortController().signal,
			),
		readAgentData: (id: string, binding: BindingSnapshot, key = "private-key") => {
			const { session } = value.host.runtime;
			return invokeTool(
				session,
				(stream) => {
					const previous = session.agent.streamFunction;
					session.agent.streamFunction = stream;
					return () => {
						session.agent.streamFunction = previous;
					};
				},
				id,
				{ action: "get", key, selection: grantSelection(binding) },
				"artefact_data",
			);
		},
	};
}

function grantSelection(binding: BindingSnapshot) {
	const ref = binding.selectedVersion;
	assert.ok(ref);
	return { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: { ...ref } };
}

function grantCommand(binding: BindingSnapshot): string {
	return `/artefacts data-grant ${JSON.stringify(grantSelection(binding))}`;
}

const dataDenied = [
	{
		isError: true,
		structuredContent: {
			schemaVersion: 1,
			ok: false,
			error: {
				code: "not_authorised",
				message: "Application data is not authorised for the exact version and binding.",
				retryable: false,
			},
		},
	},
];

const dataIo = [
	{
		isError: true,
		structuredContent: {
			schemaVersion: 1,
			ok: false,
			error: { code: "io", message: "Application data could not be read.", retryable: true },
		},
	},
];

function dataReadResult({ incarnation, key, revision }: AppDataReceipt) {
	return [
		{
			isError: false,
			structuredContent: {
				schemaVersion: 1,
				ok: true,
				action: "get",
				value: { incarnation, document: { key, revision, value: "private-value" } },
			},
		},
	];
}

const admitGrantForm = (request: Readonly<Parameters<AppDataGrantApprovalPresenter>[0]>) =>
	request.admitForm(() => {}, request.signal);

const approveGrant: AppDataGrantApprovalPresenter = async (request) => {
	await admitGrantForm(request);
	return "approved";
};

function whenGrantSignalAborts(signal: Readonly<AbortSignal>): Promise<undefined> {
	if (signal.aborted) {
		return Promise.resolve(void 0);
	}
	const dismissed = Promise.withResolvers<undefined>();
	signal.addEventListener(
		"abort",
		() => {
			dismissed.resolve(void 0);
		},
		{ once: true },
	);
	return dismissed.promise;
}

const waitForGrantDismissal: ExtensionUIContext["select"] = (_title, choices, options) => {
	expect({ choices, kind: options?.blockedKind }).toStrictEqual({ choices: ["Cancel grant"], kind: "permission" });
	const signal = options?.signal;
	assert.ok(signal);
	return whenGrantSignalAborts(signal);
};

function dataToolTranscript(entries: ReadonlyDeep<ReturnType<SessionManager["getEntries"]>>, toolCallId: string) {
	return entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId
			? [entry.message.content]
			: [],
	);
}

function pauseGrantRead(stage: "data release" | "final authority release") {
	const native = new KernelLocks();
	const reading = new AsyncLocalStorage<boolean>();
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<Error | undefined>();
	let reached = false;
	let sawData = false;
	const locks: KernelLockProvider = {
		probe: (path) => native.probe(path),
		acquire: async (path, options) => {
			const lock = await native.acquire(path, options);
			if (reading.getStore() !== true || reached) {
				return lock;
			}
			const isData = basename(path).startsWith("app-data-");
			if (isData) {
				sawData = true;
			}
			if (!(stage === "data release" ? isData : sawData && basename(path) === "operations.lock")) {
				return lock;
			}
			reached = true;
			return {
				...(lock.ownedFileIdentity === undefined ? {} : { ownedFileIdentity: lock.ownedFileIdentity }),
				run: (use, signal) => lock.run(use, signal),
				close: async () => {
					await lock.close();
					paused.resolve();
					const failure = await resume.promise;
					if (failure !== undefined) {
						throw failure;
					}
				},
			};
		},
	};
	return {
		locks,
		paused: paused.promise,
		resume: resume.resolve,
		invoke: <Value>(use: () => Value) => reading.run(true, use),
	};
}

async function disableGrantHead(storageRoot: string, binding: BindingSnapshot): Promise<void> {
	const { ref } = grantSelection(binding);
	const other = await fixture({ storageRoot });
	try {
		const writer = other.host.active().connect("artefact-tool");
		const { binding: reference } = await writer.attach(
			{ mode: "reference", ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const next = await writer.publish(
			{
				bindingId: reference.id,
				expectedBindingGeneration: reference.generation,
				base_version: ref.version,
				appData: false,
				versionDescription: "Disable application data",
				source: {
					kind: "files",
					files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Disabled</h1>" } }],
				},
			},
			{ operationId: newOperationId() },
		);
		expect(next.version.appData).toBe(false);
	} finally {
		other.unsubscribe();
	}
}

const keepGrantState = () => Promise.resolve();
const normalGrantDismissal = () => waitForGrantDismissal;

describe("native Pi agent application data grant", () => {
	afterEach(closeNativePiFixtures);

	it.each(["data release", "final authority release"] as const)(
		"revokes the grant in Pi while an agent read drains %s",
		async (stage) => {
			const fence = pauseGrantRead(stage);
			const { host, roots, ui, readAgentData } = await grantFixture({
				storeOptions: { locks: fence.locks },
				presentAppDataGrant: approveGrant,
			});
			const { session } = host.runtime;
			const revoke = vi.fn<ExtensionUIContext["select"]>((_heading, rows) => Promise.resolve(rows[0]));
			const select = vi
				.fn<ExtensionUIContext["select"]>()
				.mockImplementationOnce(waitForGrantDismissal)
				.mockImplementationOnce(revoke);
			const notices = await observeTui(session, ui, select);
			const { binding } = await publishForInspection(host, true);
			await seedInspectionData(lastRoot(roots), binding);
			await session.prompt(grantCommand(binding));
			const running = fence.invoke(() => readAgentData("revoking", binding));
			try {
				await Promise.race([fence.paused, running.then(() => assert.fail("Read did not reach the selected fence"))]);
				await session.prompt("/artefacts data-grant");
				await session.prompt("/artefacts data-grant");
			} finally {
				fence.resume(void 0);
				await running;
			}
			expect({
				options: revoke.mock.calls.map(([, rows]) => rows),
				notices: notices.slice(1),
				read: await running,
				persisted: dataToolTranscript(session.sessionManager.getEntries(), "revoking"),
				next: await readAgentData("after-revoking", binding),
				errors: host.errors,
			}).toStrictEqual({
				options: [["Revoke agent access"]],
				notices: [
					{
						message: "Agent read access revoked. Previously shared values may remain in the transcript.",
						type: "info",
					},
					{ message: "Pi is busy. Retry /artefacts data-grant when Pi is idle.", type: "error" },
				],
				read: dataDenied,
				persisted: [[{ type: "text", text: JSON.stringify(dataDenied[0]?.structuredContent, undefined, 2) }]],
				next: dataDenied,
				errors: [],
			});
		},
	);

	it("does not show agent access to a superseded version before the next read", async () => {
		const { host, ui } = await grantFixture({ presentAppDataGrant: approveGrant });
		const { session } = host.runtime;
		const picker = vi.fn<ExtensionUIContext["select"]>(() => Promise.resolve(void 0));
		const select = vi
			.fn<ExtensionUIContext["select"]>()
			.mockImplementationOnce(waitForGrantDismissal)
			.mockImplementationOnce(picker);
		await observeTui(session, ui, select);
		const { binding, client, version } = await publishForInspection(host, true);
		await session.prompt(grantCommand(binding));
		await client.publish(
			{
				bindingId: binding.id,
				expectedBindingGeneration: binding.generation,
				base_version: version.ref.version,
				versionDescription: "Second",
				appData: true,
				source: {
					kind: "files",
					files: [{ path: "index.html", content: { kind: "utf8", text: "<h1>Updated</h1>" } }],
				},
			},
			{ operationId: newOperationId() },
		);
		await session.prompt("/artefacts data-grant");
		expect({
			picker: picker.mock.calls.map(([heading, rows]) => ({ heading, rows })),
			errors: host.errors,
		}).toStrictEqual({
			picker: [
				{
					heading: "Choose an artefact to review agent read access",
					rows: [expect.stringContaining("Local tracker · v2")],
				},
			],
			errors: [],
		});
	});

	it("allows revocation when Pi cannot verify the selected publication", async () => {
		const directoryIo = {
			...nodeManagedDirectoryIo,
			lstat: vi.fn<typeof nodeManagedDirectoryIo.lstat>(nodeManagedDirectoryIo.lstat),
		};
		const { host, ui, readAgentData } = await grantFixture({
			presentAppDataGrant: approveGrant,
			composition: { appDataInspection: { directoryIo } },
		});
		const { session } = host.runtime;
		const picker = vi.fn<ExtensionUIContext["select"]>((_heading, rows) => Promise.resolve(rows[0]));
		await observeTui(
			session,
			ui,
			vi
				.fn<ExtensionUIContext["select"]>()
				.mockImplementationOnce(waitForGrantDismissal)
				.mockImplementationOnce(picker),
		);
		const { binding, version } = await publishForInspection(host, true);
		await session.prompt(grantCommand(binding));
		directoryIo.lstat.mockRejectedValueOnce(new Error("Publication unavailable"));
		await session.prompt("/artefacts data-grant");
		expect({
			headings: picker.mock.calls.map(([heading]) => heading),
			next: await readAgentData("revoked", binding),
			errors: host.errors,
		}).toStrictEqual({
			headings: [
				`Unverified agent read permission · Local tracker · v1 · ${version.createdAt.slice(0, -1).replace("T", " ")} UTC`,
			],
			next: dataDenied,
			errors: [],
		});
	});

	it("keeps the grant controls visible while showing the full title separately", async () => {
		const confirm = vi.fn<AppDataGrantApprovalPresenter>(approveGrant);
		const { host, ui } = await grantFixture({ presentAppDataGrant: confirm, columns: () => 80 });
		const { session } = host.runtime;
		const select = vi
			.fn<ExtensionUIContext["select"]>()
			.mockImplementationOnce(waitForGrantDismissal)
			.mockResolvedValueOnce(void 0);
		const notices = await observeTui(session, ui, select);
		const title = `Start ${"a".repeat(2000)} end`;
		const { binding, version } = await publishForInspection(host, true, title);
		const publishedAt = `${version.createdAt.slice(0, -1).replace("T", " ")} UTC`;
		await session.prompt(grantCommand(binding));
		await session.prompt("/artefacts data-grant");
		const label = `${title} · v1 · ${publishedAt}`;
		const compact = `Start ${"a".repeat(31)}…${"a".repeat(34)} end · v1 · ${publishedAt}`;
		expect({
			forms: confirm.mock.calls.map(([request]) => request.display),
			prompts: select.mock.calls.map(([heading, rows]) => ({ heading, rows })),
			notices,
			errors: host.errors,
		}).toStrictEqual({
			forms: [{ title, publishedAt, selection: grantSelection(binding) }],
			prompts: [
				{ heading: `${compact}\nReview application data access in your browser`, rows: ["Cancel grant"] },
				{ heading: `Agent read permission · ${compact}`, rows: ["Revoke agent access", "Review another artefact"] },
			],
			notices: [
				{ message: label, type: "info" },
				{
					message: `${label}\nThe agent can read local documents. Revoke access with /artefacts data-grant.`,
					type: "info",
				},
				{ message: label, type: "info" },
			],
			errors: [],
		});
	});

	it("shows and revokes the agent grant without closing a running page", async () => {
		const { host, ui, requestPageData, readAgentData } = await grantFixture({ presentAppDataGrant: approveGrant });
		const { session } = host.runtime;
		const picker = vi.fn<ExtensionUIContext["select"]>((_heading, rows) => Promise.resolve(rows[0]));
		const select = vi
			.fn<ExtensionUIContext["select"]>()
			.mockImplementationOnce(picker)
			.mockImplementationOnce(waitForGrantDismissal)
			.mockImplementationOnce(picker);
		const notices = await observeTui(session, ui, select);
		const personal = await publishForInspection(host, true, "Household accounts and expenditure 2026: personal");
		const { binding, version } = await publishForInspection(
			host,
			true,
			"Household accounts and expenditure 2026: professional",
		);
		const publishedAt = `${version.createdAt.slice(0, -1).replace("T", " ")} UTC`;
		const page = await requestPageData(binding, true);
		try {
			const key = "private-key";
			const receipt = await page.create({ key, value: "private-value", operationId: newOperationId() });
			await session.prompt("/artefacts data-grant");
			const granted = await readAgentData("granted", binding);
			const listing = vi
				.spyOn(host.service(), "bindings")
				.mockRejectedValue(new Error("Unrelated publication unavailable"));
			try {
				await session.prompt("/artefacts data-grant");
			} finally {
				listing.mockRestore();
			}
			expect({
				headings: picker.mock.calls.map(([heading]) => heading),
				options: picker.mock.calls[0]?.[1],
				notices,
				granted,
				revoked: await readAgentData("revoked", binding),
				page: await page.get({ key }),
				errors: host.errors,
			}).toStrictEqual({
				headings: [
					"Choose an artefact to review agent read access",
					`Agent read permission · ${version.title} · v1 · ${publishedAt}`,
				],
				options: [
					`1. Household accounts… 2026: professional · v1 · ${publishedAt}`,
					`2. Household accounts…ture 2026: personal · v1 · ${personal.version.createdAt.slice(0, -1).replace("T", " ")} UTC`,
				],
				notices: [
					{
						message: `${version.title} · v1 · ${version.createdAt.slice(0, -1).replace("T", " ")} UTC\nThe agent can read local documents. Revoke access with /artefacts data-grant.`,
						type: "info",
					},
					{
						message: "Agent read access revoked. Previously shared values may remain in the transcript.",
						type: "info",
					},
				],
				granted: dataReadResult(receipt),
				revoked: dataDenied,
				page: {
					incarnation: receipt.incarnation,
					document: { key, revision: receipt.revision, value: "private-value" },
				},
				errors: [],
			});
		} finally {
			await page.close();
		}
	});

	it("requires the enabled originating binding and keeps the grant in memory across ordinary Pi turns only", async () => {
		const reviews: Parameters<AppDataGrantApprovalPresenter>[0]["display"][] = [];
		const { host, roots, ui, readAgentData } = await grantFixture({
			presentAppDataGrant: async (request) => {
				await request.admitForm(() => {
					reviews.push(request.display);
				}, request.signal);
				return "approved";
			},
		});
		const { session } = host.runtime;
		const notices = await observeTui(session, ui, waitForGrantDismissal);
		const off = await publishForInspection(host);
		await session.prompt(grantCommand(off.binding));
		const { binding, client, version } = await publishForInspection(host, true);
		const receipt = await seedInspectionData(lastRoot(roots), binding);
		const { binding: reference } = await client.attach(
			{ mode: "reference", ref: version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		await session.prompt(grantCommand(reference));
		const noGrant = await readAgentData("without-grant", binding);
		const anchor = session.sessionManager.getLeafId();
		assert.ok(typeof anchor === "string");
		const priorBranch = structuredClone(session.sessionManager.getBranch());
		await session.prompt(grantCommand(binding));
		expect(session.sessionManager.getBranch()).toStrictEqual(priorBranch);
		const activeReads = {
			first: await readAgentData("first-granted-read", binding),
			otherBinding: await readAgentData("another-binding", reference),
			second: await readAgentData("second-granted-read", binding),
			missingKey: await readAgentData("missing-key", binding, "missing"),
		};
		await session.navigateTree(anchor);
		const afterNavigation = await readAgentData("after-navigation", binding);
		await session.prompt(grantCommand(binding));
		await session.reload();
		const afterReload = await readAgentData("after-reload", binding);
		await observeTui(session, ui, waitForGrantDismissal);
		await session.prompt(grantCommand(binding));
		const afterRegrant = await readAgentData("after-regrant", binding);
		const selection = grantSelection(binding);
		expect({ noGrant, activeReads, afterNavigation, afterReload, afterRegrant }).toStrictEqual({
			noGrant: dataDenied,
			activeReads: {
				first: dataReadResult(receipt),
				otherBinding: dataDenied,
				second: dataReadResult(receipt),
				missingKey: [
					{
						isError: false,
						structuredContent: {
							schemaVersion: 1,
							ok: true,
							action: "get",
							value: { incarnation: receipt.incarnation },
						},
					},
				],
			},
			afterNavigation: dataDenied,
			afterReload: dataDenied,
			afterRegrant: dataReadResult(receipt),
		});
		expect({ reviews, notices }).toStrictEqual({
			reviews: Array.from({ length: 3 }, () => ({
				selection,
				title: version.title,
				publishedAt: `${version.createdAt.slice(0, -1).replace("T", " ")} UTC`,
			})),
			notices: [
				{ message: "Application data is not authorised for the exact version and binding", type: "error" },
				{ message: "Application data is not authorised for the exact version and binding", type: "error" },
				{
					message: `${version.title} · v1 · ${version.createdAt.slice(0, -1).replace("T", " ")} UTC\nThe agent can read local documents. Revoke access with /artefacts data-grant.`,
					type: "info",
				},
				{
					message: `${version.title} · v1 · ${version.createdAt.slice(0, -1).replace("T", " ")} UTC\nThe agent can read local documents. Revoke access with /artefacts data-grant.`,
					type: "info",
				},
			],
		});
	});

	it("keeps the document but requires separate page and agent approvals after reopening a saved Pi session", async () => {
		const first = await grantFixture({ persistent: true, presentAppDataGrant: approveGrant });
		const { session } = first.host.runtime;
		await observeTui(session, first.ui, waitForGrantDismissal);
		const { binding, version } = await publishForInspection(first.host, true);
		const page = await first.requestPageData(binding, true);
		const key = "private-key";
		const receipt = await page.create({ key, value: "private-value", operationId: newOperationId() });
		await session.prompt(grantCommand(binding));
		const beforeRestart = await first.readAgentData("before-restart", binding);
		const sessionId = session.sessionManager.getSessionId();
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		await first.host.runtime.dispose();

		const reopened = await grantFixture({
			storageRoot: lastRoot(first.roots).path,
			initialManager: (cwd, sessionDir) => SessionManager.open(path, sessionDir, cwd),
			presentAppDataGrant: approveGrant,
		});
		const resumed = reopened.host.runtime.session;
		const notices = await observeTui(resumed, reopened.ui, waitForGrantDismissal);
		expect({ sessionId: resumed.sessionManager.getSessionId(), errors: reopened.host.errors }).toStrictEqual({
			sessionId,
			errors: [],
		});
		await expect(page.get({ key })).rejects.toThrow(AppDataAuthorityError);
		const afterRestart = await reopened.readAgentData("after-restart", binding);
		await resumed.prompt(grantCommand(binding));
		expect(notices).toStrictEqual([
			{
				message: `${version.title} · v1 · ${version.createdAt.slice(0, -1).replace("T", " ")} UTC\nThe agent can read local documents. Revoke access with /artefacts data-grant.`,
				type: "info",
			},
		]);
		const afterApproval = await reopened.readAgentData("after-approval", binding);
		await expect(reopened.requestPageData(binding, false)).rejects.toThrow(AppDataAuthorityError);
		const approved = await reopened.requestPageData(binding, true);
		expect({
			beforeRestart,
			afterRestart,
			afterApproval,
			revoked: page.signal.aborted,
			page: await approved.get({ key }),
		}).toStrictEqual({
			beforeRestart: dataReadResult(receipt),
			afterRestart: dataDenied,
			afterApproval: dataReadResult(receipt),
			revoked: true,
			page: { incarnation: receipt.incarnation, document: { key, revision: 1, value: "private-value" } },
		});
	});

	it("replaces the previous agent grant and does not follow a binding to a new generation", async () => {
		const { host, roots, ui, readAgentData } = await grantFixture({ presentAppDataGrant: approveGrant });
		const { session } = host.runtime;
		await observeTui(session, ui, waitForGrantDismissal);
		const { binding: first } = await publishForInspection(host, true);
		const { binding: second, client, version } = await publishForInspection(host, true);
		const root = lastRoot(roots);
		const firstReceipt = await seedInspectionData(root, first);
		const secondReceipt = await seedInspectionData(root, second);
		await session.prompt(grantCommand(first));
		const firstRead = await readAgentData("first-grant", first);
		await session.prompt(grantCommand(second));
		const replacedRead = await readAgentData("replaced-grant", first);
		const secondRead = await readAgentData("second-grant", second);
		const { binding: checkedOut } = await client.checkout(
			{ bindingId: second.id, expectedBindingGeneration: second.generation, ref: version.ref },
			{ operationId: newOperationId() },
		);
		const staleGeneration = await readAgentData("stale-generation", second);
		const ungrantedGeneration = await readAgentData("ungranted-generation", checkedOut);
		await session.prompt(grantCommand(checkedOut));
		const newGeneration = await readAgentData("granted-generation", checkedOut);
		expect({ firstRead, replacedRead, secondRead, staleGeneration, ungrantedGeneration, newGeneration }).toStrictEqual({
			firstRead: dataReadResult(firstReceipt),
			replacedRead: dataDenied,
			secondRead: dataReadResult(secondReceipt),
			staleGeneration: dataDenied,
			ungrantedGeneration: dataDenied,
			newGeneration: dataReadResult(secondReceipt),
		});
	});

	const grantFailureNotice = [
		{ message: "Application data is not authorised for the exact version and binding", type: "error" },
	];

	it.each([
		{
			scenario: "no admitted form",
			admit: keepGrantState,
			selector: normalGrantDismissal,
			during: keepGrantState,
			expected: grantFailureNotice,
		},
		{
			scenario: "terminal Cancel",
			admit: admitGrantForm,
			selector:
				(cancel: Promise<undefined>): ExtensionUIContext["select"] =>
				() =>
					cancel,
			during: async ({ signal, cancel }: { readonly signal: Readonly<AbortSignal>; readonly cancel: () => void }) => {
				const aborted = whenGrantSignalAborts(signal);
				cancel();
				await aborted;
			},
			expected: [],
		},
		{
			scenario: "head advanced during browser drain",
			admit: admitGrantForm,
			selector: normalGrantDismissal,
			during: ({ storageRoot, binding }: { readonly storageRoot: string; readonly binding: BindingSnapshot }) =>
				disableGrantHead(storageRoot, binding),
			expected: grantFailureNotice,
		},
	])(
		"does not disclose data when a grant review loses authority: $scenario",
		async ({ admit, selector, during, expected }) => {
			const reviewing = Promise.withResolvers<Readonly<AbortSignal>>();
			const release = Promise.withResolvers<void>();
			const cancel = Promise.withResolvers<undefined>();
			const { host, roots, ui, readAgentData } = await grantFixture({
				presentAppDataGrant: async (request) => {
					await admit(request);
					reviewing.resolve(request.signal);
					await release.promise;
					return "approved";
				},
			});
			const { session } = host.runtime;
			const notices = await observeTui(session, ui, selector(cancel.promise));
			const { binding } = await publishForInspection(host, true);
			const pending = session.prompt(grantCommand(binding));
			try {
				const signal = await Promise.race([
					reviewing.promise,
					pending.then(() => assert.fail("Grant review did not start")),
				]);
				await during({
					signal,
					cancel: () => {
						cancel.resolve(void 0);
					},
					storageRoot: lastRoot(roots).path,
					binding,
				});
			} finally {
				cancel.resolve(void 0);
				release.resolve();
				await pending;
			}
			expect({ read: await readAgentData("unapproved-read", binding), notices }).toStrictEqual({
				read: dataDenied,
				notices: expected,
			});
		},
	);

	it.each([
		{
			name: "head before final check",
			stage: "data release",
			advance: disableGrantHead,
			revoke: keepGrantState,
			closeFailure: undefined,
			outcome: () => dataDenied,
			nextOutcome: () => dataDenied,
		},
		{
			name: "head after final check",
			stage: "final authority release",
			advance: disableGrantHead,
			revoke: keepGrantState,
			closeFailure: undefined,
			outcome: dataReadResult,
			nextOutcome: () => dataDenied,
		},
		{
			name: "release failure",
			stage: "final authority release",
			advance: keepGrantState,
			revoke: keepGrantState,
			closeFailure: new Error("Independent operations fence close failure"),
			outcome: () => dataIo,
			nextOutcome: dataReadResult,
		},
		{
			name: "recipient revoked",
			stage: "final authority release",
			advance: keepGrantState,
			revoke: (close: () => Promise<void>) => close(),
			closeFailure: undefined,
			outcome: () => dataDenied,
			nextOutcome: () => dataDenied,
		},
	] as const)(
		"delivers only to the original Pi run after $stage ($name)",
		async ({ stage, advance, revoke, closeFailure, outcome, nextOutcome }) => {
			const fence = pauseGrantRead(stage);
			const { host, roots, ui, readAgentData } = await grantFixture({
				storeOptions: { locks: fence.locks },
				presentAppDataGrant: approveGrant,
			});
			const { session } = host.runtime;
			await observeTui(session, ui, waitForGrantDismissal);
			const { binding } = await publishForInspection(host, true);
			const root = lastRoot(roots);
			const receipt = await seedInspectionData(root, binding);
			await session.prompt(grantCommand(binding));
			const id = "fenced-data-read";
			const running = fence.invoke(() => readAgentData(id, binding));
			let close = Promise.resolve();
			try {
				await Promise.race([fence.paused, running.then(() => assert.fail("Read did not reach the selected fence"))]);
				await advance(root.path, binding);
				close = revoke(() => host.active().close());
			} finally {
				fence.resume(closeFailure);
				await Promise.all([running, close]);
			}
			const result = outcome(receipt);
			expect({
				read: await running,
				persisted: dataToolTranscript(session.sessionManager.getEntries(), id),
				next: await readAgentData("after-fence", binding),
			}).toStrictEqual({
				read: result,
				persisted: [[{ type: "text", text: JSON.stringify(result[0]?.structuredContent, undefined, 2) }]],
				next: nextOutcome(receipt),
			});
		},
	);
});
