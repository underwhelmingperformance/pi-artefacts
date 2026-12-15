import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

import type { DatabaseRequest } from "../../src/storage/publication-thread.ts";

const method: unknown = workerData;
parentPort?.on("message", (request: DatabaseRequest) => {
	if ("query" in request && request.query.method === method) {
		process.exit(1);
	}
});

// A dynamic import could let the first request arrive before the database listener starts.
createRequire(import.meta.url)("../../dist/node/storage/publication-worker.js");
