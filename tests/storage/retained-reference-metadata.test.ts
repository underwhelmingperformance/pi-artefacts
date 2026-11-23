import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { VersionInfo } from "../../src/api/types.ts";
import { LockCancelledError } from "../../src/storage/errors.ts";
import { nodeManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import type { ManagedDirectoryIo } from "../../src/storage/managed-descendants.ts";
import { checkedPublishedReference, readReferenceManifest } from "../../src/storage/retained-reference-metadata.ts";
import { probeRuntimeLease } from "../../src/storage/runtime-lease.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";
import { seedReferenceVersion, withReferenceStore } from "./retained-reference-fixtures.ts";

function pausePublicationEnumeration(path: string, turn: number) {
	const reading = Promise.withResolvers<void>();
	const finishRead = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<void>();
	const finishClose = Promise.withResolvers<void>();
	const actions: string[] = [];
	let enumerations = 0;
	let cancelled = false;
	const io: ManagedDirectoryIo = {
		...nodeManagedDirectoryIo,
		lstat: (entry) => {
			if (cancelled) {
				actions.push("lstat");
			}
			return nodeManagedDirectoryIo.lstat(entry);
		},
		opendir: async (entry, options) => {
			if (cancelled) {
				actions.push("opendir");
			}
			const handle = await nodeManagedDirectoryIo.opendir(entry, options);
			if (entry !== path || ++enumerations !== turn) {
				return handle;
			}
			return {
				read: async () => {
					actions.push("read");
					const result = await handle.read();
					reading.resolve();
					await finishRead.promise;
					return result;
				},
				close: async () => {
					actions.push("close");
					closing.resolve();
					await finishClose.promise;
					await handle.close();
					actions.push("closed");
				},
			};
		},
	};
	return {
		io,
		actions,
		reading: reading.promise,
		finishRead: () => {
			cancelled = true;
			finishRead.resolve();
		},
		closing: closing.promise,
		finishClose: finishClose.resolve,
	};
}

function pausePublicationDirectory(path: string) {
	const reading = Promise.withResolvers<void>();
	const finishRead = Promise.withResolvers<void>();
	const actions: string[] = [];
	let paused = false;
	const io: ManagedDirectoryIo = {
		...nodeManagedDirectoryIo,
		lstat: async (entry) => {
			if (paused) {
				actions.push(entry);
			}
			const result = await nodeManagedDirectoryIo.lstat(entry);
			if (entry === path && !paused) {
				paused = true;
				reading.resolve();
				await finishRead.promise;
				actions.push("metadata drained");
			}
			return result;
		},
		opendir: (entry, options) => {
			if (paused) {
				actions.push(entry);
			}
			return nodeManagedDirectoryIo.opendir(entry, options);
		},
	};
	return { io, actions, reading: reading.promise, finishRead: finishRead.resolve };
}

const publicationDirectoryAdmissions = [
	{ phase: "store root", target: (root: StoreRoot) => root.path },
	{ phase: "artefacts", target: (root: StoreRoot) => root.paths.artefacts },
	{ phase: "version envelope", target: (root: StoreRoot, version: VersionInfo) => root.versionPath(version.ref) },
	{
		phase: "library bundle",
		target: (root: StoreRoot, version: VersionInfo) => join(root.paths.libraries, version.libraryBundleId),
	},
];

describe("publication commit manifest cancellation", () => {
	it.each([
		{ phase: "first directory stat", target: (root: StoreRoot) => root.path },
		{
			phase: "first manifest probe",
			target: (root: StoreRoot, version: VersionInfo) => root.artefactPaths(version.ref.artefactId).manifest,
		},
	])("drains the $phase without starting more I/O", async ({ target }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const controller = new AbortController();
			const fixture = pausePublicationDirectory(target(root, version));
			const result = Promise.allSettled([
				root.run((scope) => readReferenceManifest(root, version.ref, scope, fixture.io), controller.signal),
			]);
			try {
				await expect(Promise.race([fixture.reading.then(() => "reading"), result])).resolves.toBe("reading");
				controller.abort();
			} finally {
				fixture.finishRead();
				await result;
			}
			expect({ result: await result, actions: fixture.actions }).toStrictEqual({
				result: [
					{ status: "rejected", reason: new LockCancelledError(root.artefactPaths(version.ref.artefactId).manifest) },
				],
				actions: ["metadata drained"],
			});
		});
	});
});

describe("checked publication metadata cancellation", () => {
	it.each(publicationDirectoryAdmissions)("drains $phase admission without starting more I/O", async ({ target }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const controller = new AbortController();
			const fixture = pausePublicationDirectory(target(root, version));
			const result = Promise.allSettled([
				root.run((scope) => checkedPublishedReference(root, version.ref, scope, fixture.io), controller.signal),
			]).then((outcome) => {
				fixture.actions.push("settled");
				return outcome;
			});
			const release: { closing?: Promise<void> } = {};
			try {
				await expect(Promise.race([fixture.reading.then(() => "reading"), result])).resolves.toBe("reading");
				controller.abort();
				release.closing = root.close();
				await expect(probeRuntimeLease(root.paths.leases, root.leaseId, root.locks)).resolves.toBe("held");
			} finally {
				fixture.finishRead();
				await result;
				await release.closing;
			}
			expect({
				result: await result,
				actions: fixture.actions,
				lease: await probeRuntimeLease(root.paths.leases, root.leaseId, root.locks),
			}).toStrictEqual({
				result: [{ status: "rejected", reason: new LockCancelledError(root.path) }],
				actions: ["metadata drained", "settled"],
				lease: "free",
			});
		});
	});

	it.each([
		{ enumeration: "initial envelope", directory: "envelope", turn: 1 },
		{ enumeration: "final envelope", directory: "envelope", turn: 2 },
		{ enumeration: "initial bundle", directory: "bundle", turn: 1 },
		{ enumeration: "final bundle", directory: "bundle", turn: 2 },
	] as const)("drains the $enumeration read and close before rejecting", async ({ directory, turn }) => {
		await withReferenceStore(async (root) => {
			const { version } = await seedReferenceVersion(root);
			const path = {
				envelope: root.versionPath(version.ref),
				bundle: join(root.paths.libraries, version.libraryBundleId),
			}[directory];
			const controller = new AbortController();
			const fixture = pausePublicationEnumeration(path, turn);
			const result = Promise.allSettled([
				root.run((scope) => checkedPublishedReference(root, version.ref, scope, fixture.io), controller.signal),
			]);
			try {
				await expect(Promise.race([fixture.reading.then(() => "reading"), result])).resolves.toBe("reading");
				controller.abort();
				fixture.finishRead();
				await expect(Promise.race([fixture.closing.then(() => "closing"), result])).resolves.toBe("closing");
			} finally {
				fixture.finishRead();
				fixture.finishClose();
				await result;
			}
			expect({ result: await result, actions: fixture.actions }).toStrictEqual({
				result: [{ status: "rejected", reason: new LockCancelledError(path) }],
				actions: ["read", "close", "closed"],
			});
		});
	});
});
