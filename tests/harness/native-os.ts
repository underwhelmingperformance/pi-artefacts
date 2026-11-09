import { open } from "node:fs/promises";

import { array, errno, load, out, pointer, sizeof, struct } from "koffi";

import { NativeIntegerCall } from "../../src/storage/native-integer.ts";

const library = load(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
const fifoFunction = library.func("mkfifo", "int", ["str", process.platform === "darwin" ? "uint16_t" : "uint32_t"]);
const fifoCall = new NativeIntegerCall("mkfifo", {
	start: (complete, parameters) => {
		fifoFunction.async(...parameters, complete);
	},
	errno,
});

export async function createFifo(path: string): Promise<void> {
	if (path.includes("\0")) {
		throw new TypeError("FIFO paths must not contain NUL characters");
	}
	const result = await fifoCall.invoke(path, 0o600);
	if (result !== 0) {
		throw new TypeError("mkfifo returned an invalid success result");
	}
}

interface ProcessObservation {
	readonly invoke: (pid: number) => Promise<boolean>;
}

class DarwinProcessObservation implements ProcessObservation {
	readonly #call: NativeIntegerCall;
	readonly #bytes: number;

	constructor() {
		const record = struct({
			pbi_flags: "uint32_t",
			pbi_status: "uint32_t",
			pbi_xstatus: "uint32_t",
			pbi_pid: "uint32_t",
			pbi_ppid: "uint32_t",
			pbi_uid: "uint32_t",
			pbi_gid: "uint32_t",
			pbi_ruid: "uint32_t",
			pbi_rgid: "uint32_t",
			pbi_svuid: "uint32_t",
			pbi_svgid: "uint32_t",
			rfu_1: "uint32_t",
			pbi_comm: array("char", 16),
			pbi_name: array("char", 32),
			pbi_nfiles: "uint32_t",
			pbi_pgid: "uint32_t",
			pbi_pjobc: "uint32_t",
			e_tdev: "uint32_t",
			e_tpgid: "uint32_t",
			pbi_nice: "int32_t",
			pbi_start_tvsec: "uint64_t",
			pbi_start_tvusec: "uint64_t",
		});
		this.#bytes = sizeof(record);
		const native = library.func("proc_pidinfo", "int", ["int", "int", "uint64_t", out(pointer(record)), "int"]);
		this.#call = new NativeIntegerCall(
			"proc_pidinfo",
			{
				start: (complete, parameters) => {
					native.async(...parameters, complete);
				},
				errno,
			},
			0,
		);
	}

	async invoke(pid: number): Promise<boolean> {
		const output: Record<string, unknown> = {};
		const bytes = await this.#call.invoke(pid, 3, 0, output, this.#bytes);
		const state = output["pbi_status"];
		if (bytes !== this.#bytes || output["pbi_pid"] !== pid || typeof state !== "number" || !Number.isInteger(state)) {
			throw new TypeError("proc_pidinfo returned invalid process information");
		}
		return state === 4;
	}
}

class LinuxProcessObservation implements ProcessObservation {
	async invoke(pid: number): Promise<boolean> {
		const handle = await open(`/proc/${pid}/status`, "r");
		const buffer = new Uint8Array(16_385);
		let offset = 0;
		async function readStatus(): Promise<string> {
			const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset);
			if (bytesRead === 0) {
				return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
			}
			offset += bytesRead;
			if (offset >= buffer.byteLength) {
				throw new Error("Process status exceeds the 16 KiB observation limit");
			}
			return readStatus();
		}
		try {
			const status = await readStatus();
			const states = [...status.matchAll(/^State:\s+(?<state>[A-Za-z])(?:\s|$)/gmu)];
			if (states.length !== 1) {
				throw new Error("Process status must contain exactly one state");
			}
			return states[0]?.groups?.["state"] === "T";
		} finally {
			await handle.close();
		}
	}
}

const processes: ProcessObservation =
	process.platform === "darwin" ? new DarwinProcessObservation() : new LinuxProcessObservation();

export function isProcessStopped(pid: number | undefined): Promise<boolean> {
	if (pid === undefined || !Number.isInteger(pid) || pid <= 0 || pid > 0x7f_ff_ff_ff) {
		return Promise.reject(new TypeError("Process observation requires a positive 32-bit PID"));
	}
	return processes.invoke(pid);
}
