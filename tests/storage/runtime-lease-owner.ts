import { RuntimeLease } from "../../src/storage/runtime-lease.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined || directory === "") {
	throw new TypeError("Expected storage directory");
}
const lease = await RuntimeLease.open(directory);
process.on("message", (message: unknown) => {
	if (message === "ping") {
		process.send?.(lease.id);
	}
});
process.send?.(lease.id);
