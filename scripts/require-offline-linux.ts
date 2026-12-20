import { readdir } from "node:fs/promises";

const interfaces = process.platform === "linux" ? await readdir("/sys/class/net") : [];
if (interfaces.length !== 1 || interfaces[0] !== "lo") {
	throw new Error("Run the offline export check on Linux with only the loopback interface present.");
}
