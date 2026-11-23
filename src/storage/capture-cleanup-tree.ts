import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, rename, rmdir, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import { captureCleanupPayloadLayout, captureCleanupProofSlots } from "../domain/capture-cleanup.ts";
import type { CaptureCleanupProof, CaptureCleanupRecord, CapturePayloadNode } from "../domain/capture-cleanup.ts";
import type { CaptureInventory } from "../domain/capture-inventory.ts";
import type { OperationKey } from "../domain/storage-model.ts";
import { nodeCaptureCleanupBirthTime, requireCaptureCleanupBirthTime } from "./capture-cleanup-birth-time.ts";
import type { CaptureCleanupBirthTime } from "./capture-cleanup-birth-time.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { checkCaptureDescriptor } from "./sealed-captures.ts";
import { byteDigest, mapDrained, readBounded, withClosedHandle } from "./sealed-tree-io.ts";
import { checkTreeCancellation, TreeVerificationError } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

export interface CaptureCleanupTreeIo extends TreeReadIo {
	readonly stat: (path: string) => Promise<BigIntStats>;
	readonly birthTime: CaptureCleanupBirthTime;
	readonly rename: (source: string, destination: string) => Promise<void>;
	readonly unlink: (path: string) => Promise<void>;
	readonly rmdir: (path: string) => Promise<void>;
}

export const nodeCaptureCleanupTreeIo: Readonly<CaptureCleanupTreeIo> = {
	stat: (path) => lstat(path, { bigint: true }),
	birthTime: nodeCaptureCleanupBirthTime,
	openRead: (path) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
	rename,
	unlink,
	rmdir,
};

// The per-target slot must be no longer than "files" to preserve descendants' path budgets.
const quarantineName = ".gc";

async function physicalIdentity(
	path: string,
	stat: Readonly<BigIntStats>,
	directory: boolean,
	device: bigint,
	birthTime: CaptureCleanupBirthTime,
	fd?: number,
): Promise<string> {
	if (
		stat.dev !== device ||
		stat.ino <= 0n ||
		(stat.mode & 0o077n) !== 0n ||
		(directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n || stat.ctimeNs <= 0n)
	) {
		throw new TreeVerificationError(path);
	}
	const created = await requireCaptureCleanupBirthTime(birthTime, path, fd ?? path);
	// Directory ctime is not stable across our own child unlinks; regular files cannot change at all.
	const inode = `${stat.dev}:${stat.ino}:${created}`;
	return directory ? inode : `${inode}:${stat.ctimeNs}`;
}

function requireIdentity(path: string, actual: string, expected: string | undefined): void {
	if (expected !== undefined && expected !== actual) {
		throw new TreeVerificationError(path);
	}
}

interface CleanupTreeInspection {
	readonly proof: CaptureCleanupProof;
	readonly payload: "live" | "quarantined" | "absent";
	readonly remove: () => Promise<void>;
}

async function inspectTree(
	root: StoreRoot,
	operation: OperationKey,
	inventory: CaptureInventory,
	io: CaptureCleanupTreeIo,
	signal: Readonly<AbortSignal> | undefined,
	expected?: CaptureCleanupProof,
	phase?: "after-move",
	requireRecoveryAuthority?: () => void,
): Promise<CleanupTreeInspection> {
	const capturePath = root.operationPaths(operation).capture;
	const { tree, slots } = captureCleanupPayloadLayout(inventory);
	if (expected && captureCleanupProofSlots(expected) !== slots) {
		throw new TreeVerificationError(capturePath);
	}
	checkTreeCancellation(capturePath, signal);
	const ancestor = await ManagedDirectory.admit(root.path);
	const operations = await ancestor.child("operations");
	const capture = await operations.child(basename(capturePath));
	const rootStat = await io.stat(root.path);
	const device = rootStat.dev;
	const seen = new Set<string>();
	const identify = async (path: string, directory: boolean, original: string | undefined): Promise<string> => {
		checkTreeCancellation(path, signal);
		const current = await physicalIdentity(path, await io.stat(path), directory, device, io.birthTime);
		requireIdentity(path, current, original);
		const inode = current.split(":", 2).join(":");
		if (seen.has(inode)) {
			throw new TreeVerificationError(path);
		}
		seen.add(inode);
		return current;
	};
	const rootIdentity = await identify(root.path, true, expected?.root);
	const operationsIdentity = await identify(operations.path, true, expected?.operations);
	const captureIdentity = await identify(capture.path, true, expected?.capture);
	const names = await capture.names(expected ? 3 : 2);
	const payloadName = names.find((name) => name === "files" || (expected !== undefined && name === quarantineName));
	if (
		!names.includes("sealed.json") ||
		names.length !== (payloadName === undefined ? 1 : 2) ||
		(payloadName === undefined && !expected)
	) {
		throw new TreeVerificationError(capturePath);
	}
	const requireFullInventory = payloadName !== quarantineName || phase === "after-move";
	const verifyOpened = async (path: string, handle: FileHandle, identity: string): Promise<Readonly<BigIntStats>> => {
		const stat = await handle.stat({ bigint: true });
		const current = await physicalIdentity(path, stat, false, device, io.birthTime, handle.fd);
		requireIdentity(path, current, identity);
		return stat;
	};
	const sealPath = join(capture.path, "sealed.json");
	const sealIdentity = await identify(sealPath, false, expected?.seal);
	await checkCaptureDescriptor(capture, operation, inventory, root.fileLimits, io, async (handle) => {
		await verifyOpened(sealPath, handle, sealIdentity);
	});
	const recheck = async (path: string, directory: boolean, identity: string): Promise<void> => {
		checkTreeCancellation(path, signal);
		requireIdentity(path, await physicalIdentity(path, await io.stat(path), directory, device, io.birthTime), identity);
	};
	await recheck(sealPath, false, sealIdentity);
	const payload = expected ? [...expected.payload] : [];
	const removals: (() => Promise<void>)[] = [];
	const visit = async (parent: ManagedDirectory, name: string, node: CapturePayloadNode): Promise<void> => {
		const path = join(parent.path, name);
		if ("children" in node) {
			const directory = await parent.child(name);
			const identity = await identify(path, true, expected?.payload[node.slot]);
			payload[node.slot] = identity;
			const entries = await directory.names(node.children.size + 1);
			if (requireFullInventory && entries.length !== node.children.size) {
				throw new TreeVerificationError(path);
			}
			await mapDrained(
				entries.toSorted(),
				async (entry) => {
					const child = node.children.get(entry);
					if (!child) {
						throw new TreeVerificationError(join(path, entry));
					}
					await visit(directory, entry, child);
				},
				1,
			);
			removals.push(async () => {
				const remaining = await directory.names(1);
				if (remaining.length > 0) {
					throw new TreeVerificationError(path);
				}
				await recheck(path, true, identity);
				checkTreeCancellation(path, signal);
				requireRecoveryAuthority?.();
				await io.rmdir(path);
			});
			return;
		}
		const verify = await parent.file(name);
		if (!verify) {
			throw new TreeVerificationError(path);
		}
		const identity = await identify(path, false, expected?.payload[node.slot]);
		payload[node.slot] = identity;
		const handle = await io.openRead(path);
		await withClosedHandle(handle, async () => {
			const before = await verifyOpened(path, handle, identity);
			if (before.size !== BigInt(node.file.bytes)) {
				throw new TreeVerificationError(path);
			}
			const data = await readBounded(handle, node.file.bytes);
			if (data.byteLength !== node.file.bytes || byteDigest(data) !== node.file.sha256) {
				throw new TreeVerificationError(path);
			}
			await verifyOpened(path, handle, identity);
		});
		await verify();
		await recheck(path, false, identity);
		removals.push(async () => {
			await verify();
			await recheck(path, false, identity);
			checkTreeCancellation(path, signal);
			requireRecoveryAuthority?.();
			await io.unlink(path);
		});
	};
	let payloadState: CleanupTreeInspection["payload"] = "absent";
	if (payloadName !== undefined) {
		payloadState = payloadName === "files" ? "live" : "quarantined";
		await visit(capture, payloadName, tree);
	}
	await capture.verify();
	checkTreeCancellation(capturePath, signal);
	return {
		proof: {
			root: rootIdentity,
			operations: operationsIdentity,
			capture: captureIdentity,
			seal: sealIdentity,
			payload,
		},
		payload: payloadState,
		remove: async () => {
			if (payloadState === "quarantined") {
				await mapDrained(removals, (remove) => remove(), 1);
			}
		},
	};
}

export async function planCaptureTree(
	root: StoreRoot,
	operation: OperationKey,
	inventory: CaptureInventory,
	io: CaptureCleanupTreeIo,
	signal: Readonly<AbortSignal> | undefined,
): Promise<CaptureCleanupProof> {
	const checked = await inspectTree(root, operation, inventory, io, signal);
	return checked.proof;
}

export async function removeCapturePayload(
	root: StoreRoot,
	record: Pick<CaptureCleanupRecord, "target" | "proof">,
	inventory: CaptureInventory,
	io: CaptureCleanupTreeIo,
	signal: Readonly<AbortSignal> | undefined,
	requireRecoveryAuthority?: () => void,
): Promise<void> {
	const { capture } = root.operationPaths(record.target);
	const inspect = (phase?: "after-move") =>
		inspectTree(root, record.target, inventory, io, signal, record.proof, phase, requireRecoveryAuthority);
	let checked = await inspect();
	if (checked.payload === "absent") {
		return;
	}
	if (checked.payload === "live") {
		checkTreeCancellation(capture, signal);
		// Under the target lock the sibling slot is absent. Moving the directory preserves each file's full identity.
		requireRecoveryAuthority?.();
		await io.rename(join(capture, "files"), join(capture, quarantineName));
		checked = await inspect("after-move");
	}
	if (checked.payload !== "quarantined") {
		throw new TreeVerificationError(capture);
	}
	// Path-based removal relies on the private quarantine and target lock, not on unlink-by-inode.
	await checked.remove();
	const remaining = await inspect();
	if (remaining.payload !== "absent") {
		throw new TreeVerificationError(capture);
	}
}
