import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

import type { TreeReadIo } from "./sealed-tree.ts";

export interface VersionEnvelopeSourceMetadataIo {
	readonly lstat: (path: string) => Promise<Readonly<Stats>>;
	readonly stat: (handle: FileHandle) => Promise<Readonly<Stats>>;
}

export interface VersionEnvelopeWriter {
	readonly createPreparation: (prefix: string) => Promise<string>;
	readonly createEnvelope: (path: string) => Promise<void>;
	readonly movePayload: (source: string, destination: string) => Promise<void>;
	readonly removePreparation: (path: string) => Promise<void>;
}

export const nodeVersionEnvelopeSourceMetadata: VersionEnvelopeSourceMetadataIo = {
	lstat,
	stat: (handle) => handle.stat(),
};

export const nodeVersionEnvelopeRead: TreeReadIo = {
	openRead: (path) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
};

export const nodeVersionEnvelopeWriter: VersionEnvelopeWriter = {
	createPreparation: (prefix) => mkdtemp(prefix),
	createEnvelope: async (path) => {
		await mkdir(path, { mode: 0o700 });
	},
	movePayload: (source, destination) => rename(source, destination),
	removePreparation: (path) => rm(path, { recursive: true }),
};
