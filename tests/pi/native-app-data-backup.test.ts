import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingSnapshot, OperationId } from "../../src/api/types.ts";
import { appDataBackupName } from "../../src/domain/app-data-backup.ts";
import { parseAppDataMutation } from "../../src/domain/app-data.ts";
import { dataFields } from "../../src/domain/input-errors.ts";
import { nodeAppDataBackupRename } from "../../src/storage/app-data-backup-rename.ts";
import type { AppDataBackupRename } from "../../src/storage/app-data-backup-rename.ts";
import { AppDataStore } from "../../src/storage/app-data-store.ts";
import { nodeAtomicFileIo, nodeAtomicMetadataIo } from "../../src/storage/atomic-file-io.ts";
import type { AtomicFileIo } from "../../src/storage/atomic-file-io.ts";
import { KernelLocks } from "../../src/storage/kernel-lock.ts";
import { appDataEvidence } from "../storage/app-data-evidence.ts";
import { pauseAppDataFence, seedInspectionData } from "./native-app-data-fixture.ts";
import {
	closeNativePiFixtures,
	fixture,
	lastRoot,
	observeTui,
	publishForInspection,
} from "./native-authoring-fixture.ts";

function backupContentDigest(text: string) {
	const payload = text.slice(0, text.lastIndexOf("\n") + 1);
	return createHash("sha256").update(payload).digest("hex");
}

function backupCommand(binding: BindingSnapshot, operationId?: OperationId) {
	const ref = binding.selectedVersion;
	assert.ok(ref);
	return `/artefacts data-backup ${JSON.stringify({ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref, operationId })}`;
}

function pauseBackupStage() {
	const staged = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if (!basename(path).startsWith(".atomic-") || (flags & constants.O_CREAT) !== 0) {
				return handle;
			}
			return {
				...handle,
				close: async () => {
					await handle.close();
					staged.resolve();
					await resume.promise;
				},
			};
		},
	};
	return { io, staged: staged.promise, resume: resume.resolve };
}

function mismatchedBackupStageRead(field: "dev" | "ino") {
	let reads = 0;
	const io: AtomicFileIo = {
		...nodeAtomicFileIo,
		open: async (path, flags, mode) => {
			const handle = await nodeAtomicFileIo.open(path, flags, mode);
			if (!basename(path).startsWith(".atomic-") || (flags & constants.O_CREAT) !== 0) {
				return handle;
			}
			return {
				...handle,
				statBigInt: async () => {
					const info = await handle.statBigInt();
					return Object.assign(info, { [field]: info[field] + info.nlink });
				},
				read: (...args) => {
					reads += 1;
					return handle.read(...args);
				},
			};
		},
	};
	return { io, reads: () => reads };
}

describe("native Pi authoring", () => {
	afterEach(closeNativePiFixtures);

	it("copies only the chosen backup path when the terminal has no links", async () => {
		const copyPath = vi.fn<(path: string) => Promise<void>>(() => Promise.resolve());
		const { host, roots, ui, messages } = await fixture({ backupUi: { hyperlinks: () => false, copyPath } });
		const { session } = host.runtime;
		const choices: { rows: string[]; kind: string | undefined }[] = [];
		const responses = ["Done", "Copy backup path", "Show backup path"];
		const notices = await observeTui(session, ui, (_title, rows, options) => {
			choices.push({ rows, kind: options?.blockedKind });
			return Promise.resolve(responses.shift());
		});
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const first = newOperationId();
		const second = newOperationId();
		const directory = join(root.paths.appData, "backups");
		const before = structuredClone(session.sessionManager.getBranch());
		await session.prompt(backupCommand(binding, first));
		await session.prompt(backupCommand(binding, second));
		const backup = {
			message: `Local tracker · v1\nBacked up 1 document.\n${directory}\nKeep this file private. Open a copy in a text editor to read the documents. There is no restore command.`,
			type: "info",
		};
		expect({
			choices,
			notices,
			copied: copyPath.mock.calls,
			branch: session.sessionManager.getBranch(),
			messages,
			errors: host.errors,
		}).toStrictEqual({
			choices: [
				{ rows: ["Done", "Copy backup path", "Show backup path"], kind: "permission" },
				{ rows: ["Done", "Copy backup path", "Show backup path"], kind: "permission" },
			],
			notices: [backup, backup, { message: `${backup.message}\nBackup path copied.`, type: "info" }],
			copied: [[join(directory, appDataBackupName(root.identity.storageId, second))]],
			branch: before,
			messages: [],
			errors: [],
		});
	});

	it.each([
		{ choice: "Done", visible: (_path: string) => [] },
		{
			choice: "Show backup path",
			visible: (path: string) => [
				{
					message: `Local tracker · v1\nBacked up 1 document.\n${path}\nKeep this file private. Open a copy in a text editor to read the documents. There is no restore command.`,
					type: "info",
				},
			],
		},
	])("reveals a path after clipboard failure only on request ($choice)", async ({ choice, visible }) => {
		const copyPath = vi.fn<(path: string) => Promise<void>>(() => Promise.reject(new Error("Clipboard unavailable")));
		const { host, roots, ui, messages } = await fixture({ backupUi: { hyperlinks: () => false, copyPath } });
		const { session } = host.runtime;
		const decisions: string[][] = [];
		const answers = ["Copy backup path", choice];
		const notices = await observeTui(session, ui, (_title, rows) => {
			decisions.push(rows);
			return Promise.resolve(answers.shift());
		});
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const id = newOperationId();
		await session.prompt(backupCommand(binding, id));
		const path = join(root.paths.appData, "backups", appDataBackupName(root.identity.storageId, id));
		expect({
			decisions,
			visible: notices.filter(({ message }) => message.includes(path)),
			copied: copyPath.mock.calls,
			messages,
			errors: host.errors,
		}).toStrictEqual({
			decisions: [
				["Done", "Copy backup path", "Show backup path"],
				["Done", "Show backup path"],
			],
			visible: visible(path),
			copied: [[path]],
			messages: [],
			errors: [],
		});
	});

	it("offers to copy the path when Pi cannot link a long file URL", async () => {
		const copyPath = vi.fn<(path: string) => Promise<void>>(() => Promise.resolve());
		const { host, roots, ui } = await fixture({ backupUi: { hyperlinks: () => true, copyPath } });
		const { session } = host.runtime;
		const notices = await observeTui(session, ui, () => Promise.resolve("Copy backup path"));
		const { binding } = await publishForInspection(host);
		await seedInspectionData(lastRoot(roots), binding);
		const runtime = host.active();
		const backup = runtime.backupAppData.bind(runtime);
		const directory = join("/", ...Array.from({ length: 40 }, () => "a".repeat(220)), "backups");
		const path = join(directory, "file.json");
		const spy = vi.spyOn(runtime, "backupAppData").mockImplementationOnce((ctx, input, present) =>
			backup(ctx, input, {
				...present,
				success: (receipt, title, admission) => {
					assert.ok(receipt);
					return present.success({ ...receipt, path }, title, admission);
				},
			}),
		);
		try {
			await session.prompt(backupCommand(binding));
		} finally {
			spy.mockRestore();
		}
		expect({
			copied: copyPath.mock.calls,
			notices: notices.map(({ message, type }) => ({
				type,
				link: message.includes("Open backup"),
				folder: message.includes(directory),
			})),
		}).toStrictEqual({
			copied: [[path]],
			notices: [
				{ type: "info", link: false, folder: true },
				{ type: "info", link: false, folder: true },
			],
		});
	});

	it("ignores a copy decision after a branch change", async () => {
		const copyPath = vi.fn<(path: string) => Promise<void>>(() => Promise.resolve());
		const { host, roots, ui } = await fixture({ backupUi: { hyperlinks: () => false, copyPath } });
		const { session } = host.runtime;
		const anchor = session.sessionManager.appendCustomEntry("Before backup", {});
		const decisions: string[][] = [];
		await observeTui(session, ui, (_title, rows) => {
			decisions.push(rows);
			session.sessionManager.branch(anchor);
			return Promise.resolve("Copy backup path");
		});
		const { binding } = await publishForInspection(host);
		await seedInspectionData(lastRoot(roots), binding);
		await session.prompt(backupCommand(binding));
		expect({ decisions, copied: copyPath.mock.calls, errors: host.errors }).toStrictEqual({
			decisions: [["Done", "Copy backup path", "Show backup path"]],
			copied: [],
			errors: [],
		});
	});

	it("backs up checked application data without mutating the source or publishing it to Pi history", async () => {
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, client, draft, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		const directory = join(root.paths.appData, "backups");
		const operationId = newOperationId();
		await session.prompt(backupCommand(binding, operationId));
		await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
		const { incarnation } = await seedInspectionData(root, binding);
		const data = new AppDataStore(root);
		await data.mutate(
			binding.artefactId,
			"offline-fixture",
			parseAppDataMutation("create", {
				key: "Z",
				value: { z: [true], a: 1 },
				incarnation,
				operationId: newOperationId(),
			}),
			() => {},
		);
		const { binding: reference } = await client.attach(
			{ mode: "reference", ref: version.ref, feedback: "pi" },
			{ operationId: newOperationId() },
		);
		const source = appDataEvidence(root, binding.artefactId);
		const before = {
			state: source.read(),
			branch: structuredClone(session.sessionManager.getBranch()),
			appends: structuredClone(host.appendCalls),
		};
		await session.prompt(backupCommand({ ...binding, generation: draft.generation }, operationId));
		await session.prompt(backupCommand({ ...binding, selectedVersion: { ...version.ref, version: 2 } }, operationId));
		await session.prompt(backupCommand(reference, operationId));
		await assert.rejects(access(directory), { code: "ENOENT" });
		await session.prompt(backupCommand(binding, operationId));
		const names = await readdir(directory);
		assert.equal(names.length, 1);
		const [name] = names;
		assert.ok(name !== undefined);
		const path = join(directory, name);
		const text = await readFile(path, "utf8");
		expect(JSON.parse(text)).toStrictEqual({
			schemaVersion: 1,
			storageId: root.identity.storageId,
			operationId,
			selection: { bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
			incarnation,
			revision: 2,
			documentCount: 2,
			contentSha256: backupContentDigest(text),
			documents: [
				{ key: "Z", revision: 2, value: { a: 1, z: [true] } },
				{ key: "private-key", revision: 1, value: "private-value" },
			],
		});

		const notice = {
			message: `Local tracker · v1\nBacked up 2 documents.\n${directory}\nKeep this file private. Open a copy in a text editor to read the documents. There is no restore command.`,
			type: "info",
		};
		const denied = { message: "Application data is not authorised for the exact version and binding", type: "error" };
		expect(notifications).toStrictEqual([
			{ message: "Local tracker · v1\nNo local data yet. No backup created.", type: "info" },
			denied,
			denied,
			denied,
			notice,
		]);
		const directoryStat = await stat(directory);
		const backupStat = await stat(path);
		expect({
			state: source.read(),
			branch: session.sessionManager.getBranch(),
			appends: host.appendCalls,
			modes: [directoryStat.mode & 0o777, backupStat.mode & 0o777],
			messages: value.messages,
			errors: host.errors,
		}).toStrictEqual({ ...before, modes: [0o700, 0o600], messages: [], errors: [] });
		// A checked receipt is sufficient even when the live state cannot be decoded.
		source.damage();
		await session.prompt(backupCommand(binding, operationId));
		expect({
			notification: notifications.at(-1),
			files: await readdir(directory),
			bytes: await readFile(path, "utf8"),
		}).toStrictEqual({ notification: notice, files: names, bytes: text });
		value.unsubscribe();
	});

	it("backs up a point-in-time snapshot while allowing live writes and retaining the publication fence", async () => {
		const stage = pauseBackupStage();
		const operationId = newOperationId();
		const value = await fixture({
			composition: { appDataBackup: { io: stage.io, newOperationId: () => operationId } },
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui, (_heading, choices) => Promise.resolve(choices[0]));
		const { binding, client } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { incarnation, revision, key } = await seedInspectionData(root, binding);
		const directory = join(root.paths.appData, "backups");
		const running = session.prompt("/artefacts data-backup");
		try {
			await Promise.race([stage.staged, running.then(() => assert.fail("Backup did not stage"))]);
			const locks = new KernelLocks();
			const lockPaths = [`app-data-${binding.artefactId}.lock`, "operations.lock"];
			await expect(
				Promise.all(lockPaths.map((name) => locks.probe(join(root.paths.locks, name)))),
			).resolves.toStrictEqual(["free", "held"]);
			await new AppDataStore(root).mutate(
				binding.artefactId,
				"offline-fixture",
				parseAppDataMutation("update", {
					key,
					incarnation,
					revision,
					value: "after snapshot",
					operationId: newOperationId(),
				}),
				() => {},
			);
		} finally {
			stage.resume();
			await running;
		}
		const [name] = await readdir(directory);
		assert.ok(name !== undefined);
		const text = await readFile(join(directory, name), "utf8");
		const record: unknown = JSON.parse(text);
		const sourceBytes = Buffer.byteLength(appDataEvidence(root, binding.artefactId).read());
		const usage = await client.publishedContentUsage({ scope: "global" });
		expect({
			backup: Object.fromEntries(dataFields(record)),
			usageBytes: usage.checkedAppDataStateBytes,
			messages: value.messages,
		}).toStrictEqual({
			backup: {
				schemaVersion: 1,
				storageId: root.identity.storageId,
				operationId,
				selection: {
					bindingId: binding.id,
					expectedBindingGeneration: binding.generation,
					ref: binding.selectedVersion,
				},
				incarnation,
				revision,
				documentCount: 1,
				contentSha256: backupContentDigest(text),
				documents: [{ key, revision, value: "private-value" }],
			},
			usageBytes: sourceBytes,
			messages: [],
		});
		expect(notifications.at(-1)?.type).toBe("info");
		value.unsubscribe();
	});

	it.each([
		{
			transition: "idle branch change",
			revoke: (branch: () => void) => {
				branch();
				return Promise.resolve();
			},
		},
		{ transition: "UI replacement", revoke: (_branch: () => void, replace: () => Promise<void>) => replace() },
		{
			transition: "rebuild cancellation",
			revoke: (_branch: () => void, _replace: () => Promise<void>, rebuild: () => void) => {
				rebuild();
				return Promise.resolve();
			},
		},
	])("does not install staged backup after $transition", async ({ revoke }) => {
		const stage = pauseBackupStage();
		const value = await fixture({ composition: { appDataBackup: { io: stage.io } } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const anchor = session.sessionManager.appendCustomEntry("Before backup authoring", {});
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const running = session.prompt(backupCommand(binding));
		let replacement: Awaited<ReturnType<typeof observeTui>> = [];
		let rebuilding = Promise.resolve();
		try {
			await Promise.race([stage.staged, running.then(() => assert.fail("Backup did not stage"))]);
			await revoke(
				() => {
					session.sessionManager.branch(anchor);
				},
				async () => {
					replacement = await observeTui(session, value.ui);
				},
				() => {
					rebuilding = host.active().rebuild();
				},
			);
		} finally {
			stage.resume();
			await Promise.all([running, rebuilding]);
		}
		expect({
			files: await readdir(join(root.paths.appData, "backups")),
			notifications,
			replacement,
			messages: value.messages,
		}).toStrictEqual({ files: [], notifications: [], replacement: [], messages: [] });
		value.unsubscribe();
	});

	it.each([
		{ mismatch: "device", field: "dev" },
		{ mismatch: "inode", field: "ino" },
	] as const)(
		"rejects a stage read descriptor with a different $mismatch before reading backup bytes",
		async ({ field }) => {
			const stage = mismatchedBackupStageRead(field);
			const rename = vi.fn<AppDataBackupRename>(nodeAppDataBackupRename);
			const value = await fixture({ composition: { appDataBackup: { io: stage.io, rename } } });
			const { host, roots } = value;
			const { session } = host.runtime;
			const notifications = await observeTui(session, value.ui);
			const { binding } = await publishForInspection(host);
			const root = lastRoot(roots);
			await seedInspectionData(root, binding);
			await session.prompt(backupCommand(binding));
			expect({
				reads: stage.reads(),
				renames: rename.mock.calls.length,
				files: await readdir(join(root.paths.appData, "backups")),
				notifications,
			}).toStrictEqual({
				reads: 0,
				renames: 0,
				files: [],
				notifications: [{ message: "Application data could not be backed up.", type: "error" }],
			});
			value.unsubscribe();
		},
	);

	it("requires the injected backup rename to finish synchronously", () => {
		expectTypeOf<() => Promise<undefined>>().not.toExtend<AppDataBackupRename>();
	});

	it.each([
		{
			outcome: "collision",
			install: (stage: string, destination: string, competing: string): undefined => {
				nodeAtomicMetadataIo.rename(competing, destination);
				nodeAppDataBackupRename(stage, destination);
			},
			type: "error",
			prefix: "Application data could not be backed up.",
			readExpected: (text: string) => text,
		},
		{
			outcome: "ambiguous commit",
			install: (stage: string, destination: string): undefined => {
				nodeAppDataBackupRename(stage, destination);
				throw new Error("Result of an installed stage was lost");
			},
			type: "info",
			prefix: "Local tracker · v1",
			readExpected: (_text: string, installed: string) => installed,
		},
	])("checks exclusive native backup installation after $outcome", async ({ install, type, prefix, readExpected }) => {
		const competingBytes = "An unrelated destination must never be replaced";
		let competingPath = "";
		let renameCalls = 0;
		const value = await fixture({
			composition: {
				appDataBackup: {
					rename: (stage, destination): undefined => {
						renameCalls += 1;
						install(stage, destination, competingPath);
					},
				},
			},
		});
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		competingPath = join(root.paths.appData, ".competing-backup-test");
		await writeFile(competingPath, competingBytes, { mode: 0o600, flag: "wx" });
		const operationId = newOperationId();
		await session.prompt(backupCommand(binding, operationId));
		const directory = join(root.paths.appData, "backups");
		const names = await readdir(directory);
		assert.equal(names.length, 1);
		const [name] = names;
		assert.ok(name !== undefined);
		const path = join(directory, name);
		const text = await readFile(path, "utf8");
		await session.prompt(backupCommand(binding, operationId));
		const file = await stat(path);
		expect({
			calls: renameCalls,
			links: file.nlink,
			names: await readdir(directory),
			text: await readFile(path, "utf8"),
		}).toStrictEqual({ calls: 1, links: 1, names, text: readExpected(competingBytes, text) });
		expect(
			notifications.map((notice) => ({ type: notice.type, prefix: notice.message.slice(0, prefix.length) })),
		).toStrictEqual([
			{ type, prefix },
			{ type, prefix },
		]);
		expect(notifications[0]).toStrictEqual(notifications[1]);
		value.unsubscribe();
	});

	it("reserves an ID for the installed backup's exact selection even with stranded stages", async () => {
		const value = await fixture();
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding } = await publishForInspection(host);
		const { binding: other } = await publishForInspection(host);
		const root = lastRoot(roots);
		const { incarnation, key, revision } = await seedInspectionData(root, binding);
		await new AppDataStore(root).mutate(
			binding.artefactId,
			"offline-fixture",
			parseAppDataMutation("delete", {
				key,
				incarnation,
				revision,
				operationId: newOperationId(),
			}),
			() => {},
		);
		const operationId = newOperationId();
		await session.prompt(backupCommand(other, operationId));
		expect(notifications).toStrictEqual([
			{ message: "Local tracker · v1\nNo local data yet. No backup created.", type: "info" },
		]);
		await session.prompt(backupCommand(binding, operationId));
		const [, notice] = notifications;
		assert.ok(notice?.type === "info");
		expect(notice.message).toContain("Backed up 0 documents.");
		const directory = join(root.paths.appData, "backups");
		await Promise.all(
			Array.from({ length: 31 }, async () => {
				await writeFile(join(directory, `.atomic-${randomUUID()}.tmp`), "stranded stage", { mode: 0o600 });
			}),
		);
		const entries = await readdir(directory);
		const nextOperation = newOperationId();
		await session.prompt(backupCommand(other, operationId));
		await session.prompt(backupCommand(binding, nextOperation));
		await session.prompt(backupCommand(binding, operationId));
		const after = await readdir(directory);
		const nextBackup = join(directory, appDataBackupName(root.identity.storageId, nextOperation));
		await access(nextBackup);

		expect({ entries: after.toSorted(), notices: notifications.slice(2), messages: value.messages }).toStrictEqual({
			entries: [...entries, appDataBackupName(root.identity.storageId, nextOperation)].toSorted(),
			notices: [
				{
					message: "An installed application data backup already uses this operation ID for a different selection.",
					type: "error",
				},
				{
					message: `Local tracker · v1\nBacked up 0 documents.\n${directory}\nKeep this file private. Open a copy in a text editor to read the documents. There is no restore command.`,
					type: "info",
				},
				notice,
			],
			messages: [],
		});
		value.unsubscribe();
	});

	it("rechecks the selected publication after releasing the application data lock", async () => {
		const fence = pauseAppDataFence("release");
		const value = await fixture({ storeOptions: { locks: fence.locks } });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, version } = await publishForInspection(host);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const installed = join(root.versionPath(version.ref), "installed.json");
		fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
		const running = session.prompt(backupCommand(binding));
		try {
			await Promise.race([fence.paused, running.then(() => assert.fail("Backup did not read the application data"))]);
			await chmod(installed, 0o644);
			fence.resume();
			await running;
			await expect(access(join(root.paths.appData, "backups"))).rejects.toMatchObject({ code: "ENOENT" });
			expect(notifications).toStrictEqual([{ message: "Application data could not be backed up.", type: "error" }]);
		} finally {
			fence.resume();
			await running;
			await chmod(installed, 0o600);
		}
		value.unsubscribe();
	});

	it("denies backup after a second-runtime checkout commits against the chosen generation", async () => {
		const fence = pauseAppDataFence("release");
		const value = await fixture({ storeOptions: { locks: fence.locks }, persistent: true });
		const { host, roots } = value;
		const { session } = host.runtime;
		const notifications = await observeTui(session, value.ui);
		const { binding, version } = await publishForInspection(host);
		session.sessionManager.appendMessage({ role: "user", content: "Persist the backup branch", timestamp: 0 });
		const path = session.sessionManager.getSessionFile();
		assert.ok(path !== undefined);
		const root = lastRoot(roots);
		await seedInspectionData(root, binding);
		const other = await fixture({
			storageRoot: root.path,
			initialManager: (cwd, sessionDir) => SessionManager.open(path, sessionDir, cwd),
		});
		other.host.controls.persistentAppendFailure = new Error("Leave the second runtime's checkout unrecorded");
		const client = other.host.active().connect("artefact-tool");
		fence.pause(join(root.paths.locks, `app-data-${binding.artefactId}.lock`));
		const running = session.prompt(backupCommand(binding));
		try {
			await Promise.race([fence.paused, running.then(() => assert.fail("Backup did not read the application data"))]);
			const checkout = await client.checkout(
				{ bindingId: binding.id, expectedBindingGeneration: binding.generation, ref: version.ref },
				{ operationId: newOperationId() },
			);
			expect(checkout.registry.status).toBe("pending");
		} finally {
			fence.resume();
			await running;
		}
		await expect(access(join(root.paths.appData, "backups"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(notifications).toStrictEqual([
			{ message: "Application data is not authorised for the exact version and binding", type: "error" },
		]);
		other.unsubscribe();
		value.unsubscribe();
	});
});
