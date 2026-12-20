import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import { bindingMutationRecordId, referenceType } from "../../src/pi/registry-reference.ts";
import type { BindingMutationReference } from "../../src/pi/registry-reference.ts";
import { PiReviewSavedPoints, ReviewSavedPointUnavailableError } from "../../src/pi/review-saved-points.ts";
import { nodePiSavedPointIo } from "../../src/pi/saved-point-io.ts";
import { PiSavedPointError } from "../../src/pi/saved-point.ts";

const directories: string[] = [];

async function fixture() {
	const directory = await mkdtemp(join(import.meta.dirname, ".review-saved-points-"));
	directories.push(directory);
	const canonical = await realpath(directory);
	const manager = SessionManager.create(canonical, canonical);
	const path = manager.getSessionFile();
	assert.ok(path !== undefined);
	return {
		manager,
		path,
		flush: () => manager.appendMessage({ role: "user", content: "First conversation", timestamp: 1 }),
		savedPoints: new PiReviewSavedPoints(() => manager, nodePiSavedPointIo),
		epoch: new AbortController(),
	};
}

function ancestryDigest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function unavailable(kind: PiSavedPointError["kind"]): ReviewSavedPointUnavailableError {
	return new ReviewSavedPointUnavailableError({ cause: new PiSavedPointError(kind) });
}

describe.runIf(process.platform === "darwin" || process.platform === "linux")("private review saved points", () => {
	afterEach(async () => {
		await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
	});

	it("pins at session start and denies a byte-identical replacement before the first proof", async () => {
		const { path, flush, savedPoints, epoch } = await fixture();
		flush();
		savedPoints.pin();
		const original = `${path}.original`;
		await rename(path, original);
		await copyFile(original, path);

		await expect(savedPoints.observe(epoch.signal)).rejects.toStrictEqual(unavailable("file-changed"));
	});

	it("does not create the file for a buffered point, then pins after Pi flushes", async () => {
		const { manager, path, flush, savedPoints, epoch } = await fixture();
		manager.appendCustomEntry("fixture");
		savedPoints.pin();
		await expect(savedPoints.observe(epoch.signal)).rejects.toStrictEqual(new ReviewSavedPointUnavailableError());
		await expect(lstat(path)).rejects.toHaveProperty("code", "ENOENT");

		const leaf = flush();
		const { point } = await savedPoints.observe(epoch.signal);
		const { dev, ino, birthtimeNs } = nodePiSavedPointIo.inspectAtFence(path).stat;
		const transcript = await readFile(path, "utf8");
		expect(point).toStrictEqual({
			file: { path, dev: dev.toString(), ino: ino.toString(), birthtimeNs: birthtimeNs.toString() },
			point: { sessionId: manager.getSessionId(), leafId: leaf, ancestryDigest: ancestryDigest(transcript) },
		});
	});

	it.each([
		["first pin", (_savedPoints: Readonly<PiReviewSavedPoints>) => {}],
		[
			"prior unflushed pin",
			(savedPoints: Readonly<PiReviewSavedPoints>) => {
				savedPoints.pin();
			},
		],
	] as const)(
		"does not treat a vanished loaded conversation as unpersisted or later bind to a copy (%s)",
		async (_description, start) => {
			const { path, flush, savedPoints, epoch } = await fixture();
			start(savedPoints);
			flush();
			const original = `${path}.original`;
			await rename(path, original);
			savedPoints.pin();
			await copyFile(original, path);

			await expect(savedPoints.observe(epoch.signal)).rejects.toStrictEqual(unavailable("file-changed"));
		},
	);

	it("checks a different branch and rejects a rewritten prefix after growth", async () => {
		const { manager, path, flush, epoch, savedPoints } = await fixture();
		const root = flush();
		const original = await readFile(path, "utf8");
		const leaf = manager.appendCustomEntry("fixture", { text: "é💡".repeat(20_000) });
		const proof = await savedPoints.observe(epoch.signal);
		manager.branch(root);
		const returned = await savedPoints.observe(epoch.signal);
		expect(returned.point).toStrictEqual({
			file: proof.point.file,
			point: { sessionId: manager.getSessionId(), leafId: root, ancestryDigest: ancestryDigest(original) },
		});
		manager.branch(leaf);
		manager.appendCustomEntry("fixture");
		const extended = await readFile(path, "utf8");
		await writeFile(path, extended.replace("First conversation", "Other conversation"));
		await expect(savedPoints.observe(epoch.signal)).rejects.toStrictEqual(unavailable("mismatch"));
	});

	it.each([
		["an append beyond the reported size", (text: string) => `${text}\n`, 1],
		["a change to the selected row", (text: string) => text.replace("Original", "Modified"), 0],
		[
			"a duplicate ID on a sibling",
			(text: string, leaf: string, sibling: string) => text.replace(`"id":"${sibling}"`, `"id":"${leaf}"`),
			0,
		],
	] as const)("detects %s even when the file stamps are unchanged", async (_description, rewrite, growth) => {
		const { manager, path, flush, epoch } = await fixture();
		const root = flush();
		const leaf = manager.appendCustomEntry("fixture", { text: "Original" });
		manager.branch(root);
		const sibling = manager.appendCustomEntry("fixture", { text: "é💡".repeat(20_000) });
		manager.branch(leaf);
		const named = nodePiSavedPointIo.inspectAtFence(path);
		const points = new PiReviewSavedPoints(() => manager, {
			...nodePiSavedPointIo,
			inspectAtFence: () => named,
			inspect: () => Promise.resolve(named),
			open: async (name) => ({
				...(await nodePiSavedPointIo.open(name)),
				stat: () => Promise.resolve(named.stat),
			}),
		});
		const proof = await points.observe(epoch.signal);
		const unchanged = await points.observe(epoch.signal);
		expect(unchanged.point).toStrictEqual(proof.point);
		const transcript = await readFile(path, "utf8");
		const rewritten = rewrite(transcript, leaf, sibling);
		expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(transcript) + growth);
		await writeFile(path, rewritten);
		await expect(points.observe(epoch.signal)).rejects.toStrictEqual(unavailable("file-changed"));
	});

	it("checks the persisted ancestry again when the current manager changes an earlier entry in place", async () => {
		const { manager, flush, savedPoints, epoch } = await fixture();
		const root = flush();
		manager.appendLabelChange(root, "Review");
		const proof = await savedPoints.observe(epoch.signal);
		const entry = manager.getEntry(root);
		assert.equal(entry?.type, "message");
		assert.equal(entry.message.role, "user");
		entry.message.content = "Edited conversation";

		expect(proof.recheck).toThrow(unavailable("mismatch"));
	});

	it("requires the exact selected registry entry on the leaf ancestry and revokes the proof with the epoch", async () => {
		const { manager, flush, savedPoints, epoch, path } = await fixture();
		const root = flush();
		const operation = {
			storageId: "12345678-1234-4234-8234-123456789abc",
			sessionId: manager.getSessionId(),
			consumerId: "fixture",
			operationId: newOperationId(),
		};
		const reference: BindingMutationReference = {
			schemaVersion: 1,
			kind: "create",
			operation,
			recordId: bindingMutationRecordId("create", operation),
		};
		const entryId = manager.appendCustomEntry(referenceType(reference), reference);
		const selected = { entryId, reference };
		const selectedDigest = ancestryDigest(await readFile(path, "utf8"));
		const leaf = manager.appendLabelChange(root, "Review");
		const proof = await savedPoints.observe(epoch.signal, selected);
		expect({ point: proof.point.point, ancestors: [...proof.ancestors] }).toStrictEqual({
			point: {
				sessionId: manager.getSessionId(),
				leafId: leaf,
				ancestryDigest: ancestryDigest(await readFile(path, "utf8")),
			},
			ancestors: [{ leafId: entryId, ancestryDigest: selectedDigest }],
		});
		expect(proof.recheck).not.toThrow();
		await expect(
			savedPoints.observe(epoch.signal, { entryId, reference: { ...reference, recordId: "different" } }),
		).rejects.toStrictEqual(unavailable("mismatch"));
		manager.branch(root);
		await expect(savedPoints.observe(epoch.signal, selected)).rejects.toStrictEqual(unavailable("mismatch"));
		epoch.abort(new Error("tree epoch ended"));
		manager.branch(leaf);
		expect(proof.recheck).toThrow(new PiSavedPointError("cancelled", { cause: epoch.signal.reason }));
	});
});
