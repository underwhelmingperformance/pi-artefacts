import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ReadonlyDeep } from "type-fest";

import type { newOperationId, parseIdentifier } from "../../src/api/identifiers.ts";
import type { parseAppDataMutation } from "../../src/domain/app-data.ts";
import type { AppDataStore } from "../../src/storage/app-data-store.ts";
import type { StoreRoot } from "../../src/storage/store-root.ts";

interface DataFixture {
	readonly newOperationId: typeof newOperationId;
	readonly parseIdentifier: typeof parseIdentifier;
	readonly parseAppDataMutation: typeof parseAppDataMutation;
	readonly AppDataStore: typeof AppDataStore;
	readonly StoreRoot: typeof StoreRoot;
}

async function dataFixture(): Promise<DataFixture> {
	const manifest = import.meta.resolve("pi-artefacts/package.json");
	const modules: readonly unknown[] = await Promise.all(
		["api/identifiers", "domain/app-data", "storage/app-data-store", "storage/store-root"].map(
			(path) => import(new URL(`dist/node/${path}.js`, manifest).href),
		),
	);
	const fixture: unknown = Object.assign({}, ...modules);
	assert.ok(isDataFixture(fixture));
	return fixture;
}

function isDataFixture(value: unknown): value is DataFixture {
	return (
		typeof value === "object" &&
		value !== null &&
		["newOperationId", "parseIdentifier", "parseAppDataMutation", "AppDataStore", "StoreRoot"].every(
			(key) => typeof Reflect.get(value, key) === "function",
		)
	);
}

export async function exercisePackedAppData(
	session: ReadonlyDeep<Pick<AgentSession, "prompt" | "sessionManager">>,
	storageRoot: string,
	selection: {
		readonly ref: { readonly artefactId: string; readonly version: number };
		readonly expectedBindingGeneration: string;
		readonly bindingId: string;
	},
	notices: readonly string[],
): Promise<readonly string[]> {
	const document = { key: "private-key", value: "private-value" };
	const sessionFile = session.sessionManager.getSessionFile();
	assert.ok(sessionFile !== undefined);
	const entries = JSON.stringify(session.sessionManager.getEntries());
	const transcript = await readFile(sessionFile, "utf8");
	const command = `/artefacts data ${JSON.stringify(selection)}`;
	await session.prompt(command);
	assert.deepEqual(notices, [`info: Packed artefact · v${selection.ref.version}\nNo local documents yet.`]);
	const fixture = await dataFixture();
	const id = fixture.parseIdentifier("artefact", selection.ref.artefactId);
	assert.ok(id.ok);
	const root = await fixture.StoreRoot.open(storageRoot);
	try {
		await new fixture.AppDataStore(root).mutate(
			id.value,
			"packed-fixture",
			fixture.parseAppDataMutation("create", {
				...document,
				operationId: fixture.newOperationId(),
			}),
			() => {},
		);
		await session.prompt(command);
		assert.deepEqual(notices, [
			`info: Packed artefact · v${selection.ref.version}\nNo local documents yet.`,
			`info: Packed artefact · v${selection.ref.version}\n1 local document.`,
		]);
	} finally {
		await root.close();
	}
	assert.equal(
		JSON.stringify(session.sessionManager.getEntries()) === entries,
		true,
		"Data inspection changed Pi entries",
	);
	assert.equal((await readFile(sessionFile, "utf8")) === transcript, true, "Data inspection changed the transcript");
	return [document.key, document.value];
}
