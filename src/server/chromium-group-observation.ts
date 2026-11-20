import { array, errno, load, out, pointer, sizeof, struct } from "koffi";
import pMap from "p-map";

import { NativeIntegerCall, NativeSyscallError } from "../storage/native-integer.ts";

export interface ChromiumGroupMember {
	readonly pid: number;
	readonly groupId: number;
	readonly terminal: boolean;
}

interface ChromiumGroupProcesses {
	readonly list: (groupId: number) => Promise<readonly number[]>;
	readonly read: (pid: number) => Promise<ChromiumGroupMember | undefined>;
}

/** Observation only: never signal a PID discovered by enumeration. */
export class ChromiumGroupObservation {
	readonly #processes: ChromiumGroupProcesses;

	constructor(processes: ChromiumGroupProcesses) {
		this.#processes = processes;
	}

	async hasLiveMembers(groupId: number): Promise<boolean> {
		if (!Number.isInteger(groupId) || groupId <= 0 || groupId > 0x7f_ff_ff_ff) {
			throw new TypeError("Chromium observation requires a positive 32-bit group ID");
		}
		const pids = checkedPids(await this.#processes.list(groupId));
		const members = await pMap(pids, (pid) => this.#processes.read(pid), { concurrency: 1 });
		// A disappearing/reused PID is not evidence that this scan covered the whole group.
		if (
			members.some(
				(member, index) =>
					member === undefined || member.pid !== pids[index] || (member.groupId === groupId && !member.terminal),
			)
		) {
			return true;
		}
		// A member can fork between enumeration and observation, but not after becoming terminal.
		const terminalPids = new Set(members.filter((member) => member?.groupId === groupId).map((member) => member?.pid));
		const remaining = checkedPids(await this.#processes.list(groupId));
		const confirmation = await pMap(remaining, (pid) => this.#processes.read(pid), { concurrency: 1 });
		return confirmation.some(
			(member, index) =>
				member === undefined ||
				member.pid !== remaining[index] ||
				(member.groupId === groupId && (!member.terminal || !terminalPids.has(member.pid))),
		);
	}
}

function checkedPids(pids: readonly number[]): readonly number[] {
	if (
		new Set(pids).size !== pids.length ||
		pids.some((pid) => !Number.isInteger(pid) || pid <= 0 || pid > 0x7f_ff_ff_ff)
	) {
		throw new TypeError("Invalid Chromium process group enumeration");
	}
	return pids;
}

function darwinProcesses(): ChromiumGroupProcesses {
	const library = load("/usr/lib/libSystem.B.dylib");
	const record = struct({
		pbsi_pid: "uint32_t",
		pbsi_ppid: "uint32_t",
		pbsi_pgid: "uint32_t",
		pbsi_status: "uint32_t",
		pbsi_comm: array("char", 16),
		pbsi_flags: "uint32_t",
		pbsi_uid: "uint32_t",
		pbsi_gid: "uint32_t",
		pbsi_ruid: "uint32_t",
		pbsi_rgid: "uint32_t",
		pbsi_svuid: "uint32_t",
		pbsi_svgid: "uint32_t",
		pbsi_rfu: "uint32_t",
	});
	if (sizeof(record) !== 64) {
		throw new TypeError("Unsupported Chromium process observation ABI");
	}
	const list = library.func("proc_listpids", "int", ["uint32_t", "uint32_t", out(pointer("int")), "int"]);
	const read = library.func("proc_pidinfo", "int", ["int", "int", "uint64_t", out(pointer(record)), "int"]);
	const readCall = new NativeIntegerCall(
		"proc_pidinfo",
		{
			start: (complete, parameters) => {
				read.async(...parameters, complete);
			},
			errno,
		},
		0,
	);
	const listCall = new NativeIntegerCall("proc_listpids", {
		start: (complete, parameters) => {
			// Libproc returns zero both for an empty list and a syscall error.
			errno(0);
			const result: unknown = list(...parameters);
			const failure = errno();
			if (result === 0 && failure !== 0) {
				complete(new NativeSyscallError("proc_listpids", failure));
				return;
			}
			complete(undefined, result);
		},
		errno,
	});
	return {
		list: async (groupId) => {
			const bytes = await listCall.invoke(2, groupId, undefined, 0);
			if (bytes <= 0 || bytes % 4 !== 0) {
				throw new TypeError("Invalid Chromium process list capacity");
			}
			const pids: number[] = Array.from({ length: bytes / 4 }, () => 0);
			const used = await listCall.invoke(2, groupId, pids, bytes);
			if (used >= bytes || used % 4 !== 0) {
				throw new TypeError("Incomplete Chromium process group observation");
			}
			return pids.slice(0, used / 4);
		},
		read: async (pid): Promise<ChromiumGroupMember | undefined> => {
			const output: Record<string, unknown> = {};
			let bytes = 0;
			try {
				// Arg=1 includes zombies; short BSD info retains their group ID too.
				bytes = await readCall.invoke(pid, 13, 1, output, sizeof(record));
			} catch (error) {
				if (error instanceof NativeSyscallError && error.code === "ESRCH") {
					return undefined;
				}
				throw error;
			}
			const groupId = output["pbsi_pgid"];
			const status = output["pbsi_status"];
			if (
				bytes !== sizeof(record) ||
				output["pbsi_pid"] !== pid ||
				typeof groupId !== "number" ||
				!Number.isInteger(groupId) ||
				groupId <= 0 ||
				groupId > 0x7f_ff_ff_ff ||
				typeof status !== "number" ||
				!Number.isInteger(status) ||
				status <= 0 ||
				status > 5
			) {
				throw new TypeError("Invalid Chromium process group information");
			}
			return { pid, groupId, terminal: status === 5 };
		},
	};
}

export function createDarwinChromiumGroupObservation(): ChromiumGroupObservation {
	return new ChromiumGroupObservation(darwinProcesses());
}
