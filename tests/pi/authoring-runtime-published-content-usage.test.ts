import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { newOperationId } from "../../src/api/identifiers.ts";
import type { BindingReceipt, Scope } from "../../src/api/types.ts";
import { InputValidationError } from "../../src/domain/input-errors.ts";
import { StorageRecordError } from "../../src/domain/storage-errors.ts";
import { AuthoringAdmissionError, AuthoringService } from "../../src/service/authoring-service.ts";
import { AtomicFileError } from "../../src/storage/atomic-errors.ts";
import { ManagedEntryLimitError } from "../../src/storage/managed-descendants.ts";
import { authoringRuntimeFixture } from "./authoring-runtime-fixture.ts";

type Fixture = Awaited<ReturnType<typeof authoringRuntimeFixture>>;
const fixtures: Fixture[] = [];
async function fixture(storageRoot?: string) {
	const host = await authoringRuntimeFixture(storageRoot === undefined ? {} : { storageRoot });
	fixtures.push(host);
	host.runtime.session.sessionManager.appendCustomEntry("Usage anchor", {});
	const client = host.active().connect("usage-consumer");
	const [root] = host.roots;
	assert.ok(root);
	const create = () =>
		client.create(
			{ format: "html", title: "Usage", description: "Description", feedback: "consumer" },
			{ operationId: newOperationId() },
		);
	const publish = (receipt: BindingReceipt, text: string, base_version?: number) =>
		client.publish(
			{
				bindingId: receipt.binding.id,
				expectedBindingGeneration: receipt.binding.generation,
				...(base_version === undefined ? {} : { base_version }),
				title: "Published",
				versionDescription: "Usage publication",
				source: { kind: "files", files: [{ path: "index.html", content: { kind: "utf8", text } }] },
			},
			{ operationId: newOperationId() },
		);
	const expected = (scope: Scope, versionCount: number, declaredPayloadBytes: number) => ({
		label: "Published content usage",
		scope,
		origin: { sessionId: host.runtime.session.sessionManager.getSessionId(), workspaceId: "workspace" },
		versionCount,
		declaredPayloadBytes,
	});
	return { host, client, root, create, publish, expected };
}

async function jsonObject(path: string): Promise<object> {
	const value: unknown = JSON.parse(await readFile(path, "utf8"));
	assert.ok(typeof value === "object" && value !== null);
	return value;
}

describe("released Pi published content usage", () => {
	afterEach(async () => {
		await Promise.all(fixtures.splice(0).map((host) => host.close()));
	});

	it("counts all manifest-listed inventories, not heads, references, drafts or authored file sizes", async () => {
		const source = await fixture();
		await expect(source.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			source.expected("session", 0, 0),
		);
		const first = await source.publish(await source.create(), "<h1>£</h1>");
		const second = await source.publish(first, "<h1>Later</h1>", 1);
		await source.create();
		const target = await fixture(source.root.path);
		await target.client.attach(
			{ mode: "reference", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		await expect(target.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			target.expected("session", 0, 0),
		);
		const copy = await target.client.attach(
			{ mode: "copy", ref: first.version.ref, feedback: "consumer" },
			{ operationId: newOperationId() },
		);
		// COPY has no manifest-listed version until it is published.
		await expect(target.client.publishedContentUsage({ scope: "session" })).resolves.toStrictEqual(
			target.expected("session", 0, 0),
		);
		await target.publish(copy, "<h1>£</h1>");
		await writeFile(join(source.root.versionPath(second.version.ref), "files", "index.html"), "changed payload");
		assert.ok(second.binding.draft);
		await writeFile(join(second.binding.draft.directory, "index.html"), "dirty draft");
		const appends = [...target.host.appendCalls];
		const operations = await target.client.operations();
		expect({
			source: await source.client.publishedContentUsage({ scope: "session" }),
			target: await target.client.publishedContentUsage({ scope: "session" }),
			workspace: await target.client.publishedContentUsage({ scope: "workspace" }),
			global: await target.client.publishedContentUsage({ scope: "global" }),
			appends: target.host.appendCalls,
			operations: await target.client.operations(),
		}).toStrictEqual({
			source: source.expected("session", 2, 25),
			target: target.expected("session", 1, 11),
			workspace: target.expected("workspace", 3, 36),
			global: target.expected("global", 3, 36),
			appends,
			operations,
		});
		const service = new AuthoringService(source.root);
		const context = { signal: new AbortController().signal, sessionId: "other", workspaceId: "other" };
		await expect(service.publishedContentUsage(context, { scope: "workspace" })).resolves.toStrictEqual({
			...source.expected("workspace", 0, 0),
			origin: { sessionId: "other", workspaceId: "other" },
		});
	});

	it("recognises manifest commitment while the journal remains reserved without repairing or appending", async () => {
		const { host, client, root, create, publish, expected } = await fixture();
		const publication = await publish(await create(), "<h1>£</h1>");
		const path = root.operationPaths({
			storageId: root.identity.storageId,
			sessionId: host.runtime.session.sessionManager.getSessionId(),
			consumerId: "usage-consumer",
			operationId: publication.operationId,
		}).record;
		const record = await jsonObject(path);
		const reserved = JSON.stringify({ ...record, state: "reserved" });
		await writeFile(path, reserved);
		const appends = [...host.appendCalls];
		await expect(client.publishedContentUsage({ scope: "global" })).resolves.toStrictEqual(expected("global", 1, 11));
		expect({ journal: await readFile(path, "utf8"), appends: host.appendCalls }).toStrictEqual({
			journal: reserved,
			appends,
		});
		await writeFile(path, JSON.stringify(record));
		await writeFile(root.artefactPaths(publication.binding.artefactId).manifest, "invalid JSON");
		await expect(client.publishedContentUsage({ scope: "global" })).rejects.toBeInstanceOf(StorageRecordError);
	});

	it("owns closed scope and cancellation inputs, and rejects revoked native clients", async () => {
		const { host, client, expected } = await fixture();
		const input = { scope: "session" };
		const pending = client.publishedContentUsage(input);
		input.scope = "invalid";
		await expect(pending).resolves.toStrictEqual(expected("session", 0, 0));
		for (const invalid of [
			undefined,
			{},
			{ scope: "active" },
			{ scope: "global", query: "" },
			{ scope: "global", cursor: "" },
		]) {
			expect(() => client.publishedContentUsage(invalid)).toThrow(InputValidationError);
		}
		for (const invalid of [{ signal: undefined }, { signal: {} }, { extra: true }, []]) {
			expect(() => client.publishedContentUsage({ scope: "global" }, invalid)).toThrow(InputValidationError);
		}
		await host.active().rebuild(true);
		expect(() => client.publishedContentUsage({ scope: "global" })).toThrow(AuthoringAdmissionError);
	});

	it("rejects an operation record beyond its read budget rather than substituting zero", async () => {
		const { root, create } = await fixture();
		await create();
		const service = new AuthoringService(root, { operationLimits: { entries: 4096, recordBytes: 1 } });
		await expect(
			service.publishedContentUsage(
				{ signal: new AbortController().signal, sessionId: "session", workspaceId: "workspace" },
				{ scope: "global" },
			),
		).rejects.toBeInstanceOf(AtomicFileError);
	});

	it("charges unknown operation entries to the existing bounded scan instead of reporting a prefix", async () => {
		const { root } = await fixture();
		const service = new AuthoringService(root, { operationLimits: { entries: 1, recordBytes: 1_048_576 } });
		await writeFile(join(root.paths.operations, "unknown-one"), "");
		await writeFile(join(root.paths.operations, "unknown-two"), "");
		await expect(
			service.publishedContentUsage(
				{ signal: new AbortController().signal, sessionId: "session", workspaceId: "workspace" },
				{ scope: "global" },
			),
		).rejects.toBeInstanceOf(ManagedEntryLimitError);
	});
});
