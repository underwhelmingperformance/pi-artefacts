import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { nativeAbiReference } from "./native-abi.ts";

describe("native ABI reference", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("rejects incompatible platform headers, including Darwin x64 on arm64", async () => {
		const directory = await mkdtemp(join(tmpdir(), "artefacts-incompatible-abi-"));
		const headers = fileURLToPath(new URL("incompatible-native-abi", import.meta.url));
		vi.stubEnv("C_INCLUDE_PATH", headers);
		try {
			await expect(nativeAbiReference(directory, process.pid)).rejects.toBeInstanceOf(Error);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
