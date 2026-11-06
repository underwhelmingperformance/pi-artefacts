import { StoreRoot } from "../../src/storage/store-root.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined || directory === "" || !process.send) {
	throw new Error("Expected storage root and IPC channel");
}
const root = await StoreRoot.open(directory);
async function close(): Promise<void> {
	await root.close();
	process.disconnect();
}
process.on("message", () => {
	void close();
});
process.send(root.identity);
