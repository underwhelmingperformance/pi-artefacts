import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tooling = [
	"PATH",
	"CC",
	"NM",
	"SDKROOT",
	"LANG",
	"LC_ALL",
	"TMPDIR",
	"TMP",
	"TEMP",
	"NIX_CC",
	"NIX_BINTOOLS",
	"NIX_CFLAGS_COMPILE",
	"NIX_LDFLAGS",
	"NIX_APPLE_SDK_VERSION",
	"npm_execpath",
	"TEST_WORKER_INDEX",
	"TEST_PARALLEL_INDEX",
	"PLAYWRIGHT_BROWSERS_PATH",
	"ARTEFACTS_TEST_BROWSER_EXECUTABLE",
	"VITEST",
	"VITEST_POOL_ID",
	"VITEST_WORKER_ID",
	"NODE_ENV",
];

export function testEnvironment(home: string, parent: Readonly<NodeJS.ProcessEnv>) {
	const tools: NodeJS.ProcessEnv = {};
	for (const key of tooling) {
		const value = parent[key];
		if (value !== undefined) {
			tools[key] = value;
		}
	}
	return {
		...tools,
		HOME: home,
		PI_CODING_AGENT_DIR: join(home, "agent"),
		PI_OFFLINE: "1",
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_DATA_HOME: join(home, "data"),
		XDG_CACHE_HOME: join(home, "cache"),
		XDG_STATE_HOME: join(home, "state"),
		XDG_RUNTIME_DIR: home,
	};
}

export async function isolateTests() {
	const home = await mkdtempDisposable(join(tmpdir(), "artefacts-test-"));
	const environment = testEnvironment(home.path, process.env);
	for (const key of Object.keys(process.env)) {
		if (!Object.hasOwn(environment, key)) {
			delete process.env[key];
		}
	}
	Object.assign(process.env, environment);
	return () => home.remove();
}
