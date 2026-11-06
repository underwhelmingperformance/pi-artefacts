process.on("message", (message: unknown) => {
	if (message === "finish") {
		process.disconnect();
	}
});

if (process.send === undefined) {
	throw new Error("Run the process fixture with an IPC channel");
}
process.send("ready");
