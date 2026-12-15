import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { isolateTests } from "./test-profile.ts";

function configuredPath(key: string): string | undefined {
	const value = process.env[key];
	return value === "" ? undefined : value;
}

export default function setup() {
	const cache =
		process.platform === "darwin"
			? join(homedir(), "Library", "Caches")
			: (configuredPath("XDG_CACHE_HOME") ?? join(homedir(), ".cache"));
	const browsers = configuredPath("PLAYWRIGHT_BROWSERS_PATH") ?? join(cache, "ms-playwright");
	if (browsers !== "0") {
		process.env["PLAYWRIGHT_BROWSERS_PATH"] = resolve(configuredPath("INIT_CWD") ?? process.cwd(), browsers);
	}
	return isolateTests();
}
