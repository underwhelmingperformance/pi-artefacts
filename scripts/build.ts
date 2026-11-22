import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { buildGalleryStylesheet } from "./build-gallery-stylesheet.ts";
import { buildOfflineLibraries } from "./offline-library-build.ts";

await buildOfflineLibraries();
await rm(new URL("../dist/node/", import.meta.url), { recursive: true, force: true });
await buildGalleryStylesheet();
const compiler = spawn(
	process.execPath,
	[fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)), "-p", "tsconfig.build.json"],
	{ stdio: "inherit" },
);
const status: readonly unknown[] = await once(compiler, "close");
const [code] = status;
if (code !== 0) {
	throw new Error(`Node build failed with status ${String(code)}.`);
}
await copyFile(
	new URL("../src/storage/fs-native-extensions.d.ts", import.meta.url),
	new URL("../dist/node/storage/fs-native-extensions.d.ts", import.meta.url),
);
