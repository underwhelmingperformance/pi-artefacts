import { fork } from "node:child_process";
import { once } from "node:events";
import { close } from "node:fs";
import { connect, Socket } from "node:net";
import { promisify } from "node:util";

const closeDescriptor = promisify(close);
const [role, pipes, port, readiness] = process.argv.slice(2);

function isCommand(value: unknown): value is { id: number; method: string; params: { url?: string } } {
	return (
		value !== null &&
		typeof value === "object" &&
		"id" in value &&
		typeof value.id === "number" &&
		"method" in value &&
		typeof value.method === "string" &&
		"params" in value &&
		value.params !== null &&
		typeof value.params === "object" &&
		(!("url" in value.params) || typeof value.params.url === "string")
	);
}
if (role === "descendant") {
	if (pipes === "closed") {
		await closeDescriptor(3);
		await closeDescriptor(4);
	}
	const control = connect({ host: "127.0.0.1", port: Number(port) });
	control.on("error", (error) => {
		throw error;
	});
	await once(control, "connect");
	control.write("descendant\n");
	process.send?.("descendant-ready");
} else {
	if (readiness === "ready") {
		const input = new Socket({ fd: 3, readable: true, writable: false });
		const output = new Socket({ fd: 4, readable: false, writable: true });
		let buffer = "";
		input.setEncoding("utf8");
		input.on("data", (chunk: string) => {
			buffer += chunk;
			const messages = buffer.split("\0");
			buffer = messages.pop() ?? "";
			for (const message of messages) {
				const command: unknown = JSON.parse(message);
				if (!isCommand(command)) {
					throw new TypeError("Invalid fixture control command");
				}
				const results: Readonly<Record<string, Readonly<Record<string, string>>>> = {
					"Target.createTarget": { targetId: "owned-target" },
					"Target.attachToTarget": { sessionId: "owned-session" },
					"Page.navigate": { loaderId: "owned-loader" },
				};
				const result = results[command.method] ?? {};
				output.write(`${JSON.stringify({ id: command.id, result })}\0`);
				if (command.method === "Page.navigate") {
					for (const event of [
						{
							method: "Network.responseReceived",
							params: {
								type: "Document",
								loaderId: "owned-loader",
								response: { url: command.params.url, status: 200 },
							},
						},
						{ method: "Page.lifecycleEvent", params: { name: "load", loaderId: "owned-loader" } },
					]) {
						output.write(`${JSON.stringify({ ...event, sessionId: "owned-session" })}\0`);
					}
				}
			}
		});
	}
	const descendant = fork(new URL(import.meta.url), ["descendant", pipes ?? "held", port ?? ""], {
		execArgv: [],
		stdio: ["ignore", "ignore", "inherit", 3, 4, "ipc"],
	});
	descendant.on("error", (error) => {
		throw error;
	});
	await once(descendant, "message");
	const control = connect({ host: "127.0.0.1", port: Number(port) });
	await once(control, "connect");
	control.write("leader\n");
	control.on("data", () => {
		process.exit(0);
	});
}
