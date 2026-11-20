import { describe, expect, it, vi } from "vitest";

import { ChromiumGroupObservation } from "../../src/server/chromium-group-observation.ts";
import type { ChromiumGroupMember } from "../../src/server/chromium-group-observation.ts";

const groupId = 1234;
const terminal: ChromiumGroupMember = { pid: 1235, groupId, terminal: true };

function observation(members: readonly ChromiumGroupMember[]) {
	return new ChromiumGroupObservation({
		list: () => Promise.resolve(members.map((member) => member.pid)),
		read: (pid) => Promise.resolve(members.find((member) => member.pid === pid)),
	});
}

describe("chromium group observation", () => {
	it.each([
		{ name: "empty", members: [], live: false },
		{ name: "terminal-only unreaped", members: [terminal], live: false },
		{ name: "live descendant", members: [terminal, { pid: 1236, groupId, terminal: false }], live: true },
		{ name: "unrelated live process", members: [{ pid: 1236, groupId: 4321, terminal: false }], live: false },
	])("classifies a $name group", async ({ members, live }) => {
		await expect(observation(members).hasLiveMembers(groupId)).resolves.toBe(live);
	});

	it("does not declare drainage after an unresolved process observation", async () => {
		const members = new Map<number, ChromiumGroupMember>();
		const processes = new ChromiumGroupObservation({
			list: () => Promise.resolve([terminal.pid]),
			read: (pid) => Promise.resolve(members.get(pid)),
		});
		await expect(processes.hasLiveMembers(groupId)).resolves.toBe(true);
	});

	it("does not declare drainage after an identity mismatch", async () => {
		const processes = new ChromiumGroupObservation({
			list: () => Promise.resolve([terminal.pid]),
			read: () => Promise.resolve({ ...terminal, pid: terminal.pid + 1 }),
		});
		await expect(processes.hasLiveMembers(groupId)).resolves.toBe(true);
	});

	it("observes new descendants created during a scan before declaring drainage", async () => {
		const list = vi
			.fn<(groupId: number) => Promise<readonly number[]>>()
			.mockResolvedValueOnce([terminal.pid])
			.mockResolvedValueOnce([terminal.pid, terminal.pid + 1]);
		const processes = new ChromiumGroupObservation({
			list,
			read: (pid) => Promise.resolve({ ...terminal, pid }),
		});
		await expect(processes.hasLiveMembers(groupId)).resolves.toBe(true);
	});

	it("does not assume a terminal PID cannot have been reused before confirmation", async () => {
		const read = vi
			.fn<(pid: number) => Promise<ChromiumGroupMember>>()
			.mockResolvedValueOnce(terminal)
			.mockResolvedValueOnce({ ...terminal, terminal: false });
		const processes = new ChromiumGroupObservation({
			list: () => Promise.resolve([terminal.pid]),
			read,
		});
		await expect(processes.hasLiveMembers(groupId)).resolves.toBe(true);
	});

	it("rechecks previously unrelated PIDs rather than assuming their identities remain unchanged", async () => {
		const read = vi
			.fn<(pid: number) => Promise<ChromiumGroupMember>>()
			.mockResolvedValueOnce({ ...terminal, groupId: 4321 })
			.mockResolvedValueOnce({ ...terminal, terminal: false });
		const processes = new ChromiumGroupObservation({
			list: () => Promise.resolve([terminal.pid]),
			read,
		});
		await expect(processes.hasLiveMembers(groupId)).resolves.toBe(true);
	});

	it.each([[0], [-1], [1.5], [0x80_00_00_00], [1234, 1234]])(
		"rejects malformed enumerated identities %j",
		async (...pids) => {
			const read = vi.fn<(pid: number) => Promise<ChromiumGroupMember>>();
			const processes = new ChromiumGroupObservation({ list: () => Promise.resolve(pids), read });
			await expect(processes.hasLiveMembers(groupId)).rejects.toStrictEqual(
				new TypeError("Invalid Chromium process group enumeration"),
			);
			expect(read.mock.calls).toStrictEqual([]);
		},
	);

	it.each(["list", "read"] as const)("preserves a %s observation error", async (operation) => {
		const failure = new Error("Observation refused");
		const processes = new ChromiumGroupObservation({
			list: () => Promise.resolve([terminal.pid]),
			read: () => Promise.resolve(terminal),
			[operation]: () => Promise.reject(failure),
		});
		await expect(processes.hasLiveMembers(groupId)).rejects.toStrictEqual(failure);
	});
});
