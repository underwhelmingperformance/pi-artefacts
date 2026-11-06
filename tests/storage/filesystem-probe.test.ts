import { tmpdir } from "node:os";

import { describe, expect, it, vi } from "vitest";

import { StorageIoError, UnsupportedFilesystemError } from "../../src/storage/errors.ts";
import { admitLocalFilesystem, createFilesystemProbe, probeFilesystem } from "../../src/storage/filesystem.ts";
import type { FilesystemProbeDependencies } from "../../src/storage/filesystem.ts";
import { storageIoFailure } from "./kernel-lock-fixtures.ts";

const directory = "/requested/store";
const canonical = "/canonical/store";
const failureModes = ["throw", "reject"] as const;

function filesystemFault() {
	const cause = new Error("Filesystem operation failed");
	return {
		cause,
		throw: (): Promise<never> => {
			throw cause;
		},
		reject: (): Promise<never> => Promise.reject(cause),
	};
}

function storageIoFault() {
	const cause = new StorageIoError(directory, new Error("Filesystem unavailable"));
	return {
		cause,
		throw: (): Promise<never> => {
			throw cause;
		},
		reject: (): Promise<never> => Promise.reject(cause),
	};
}

function unsupportedFilesystemFault() {
	const cause = new UnsupportedFilesystemError(directory, "linux", "nfs");
	return {
		cause,
		throw: (): Promise<never> => {
			throw cause;
		},
		reject: (): Promise<never> => Promise.reject(cause),
	};
}

function filesystemOutput(filesystems: readonly unknown[]): string {
	return JSON.stringify({ "storage-system-information": { filesystem: filesystems } });
}

function probeDependencies(platform = "darwin") {
	return {
		platform,
		realpath: vi.fn<FilesystemProbeDependencies["realpath"]>().mockResolvedValue(canonical),
		stat: vi.fn<FilesystemProbeDependencies["stat"]>().mockResolvedValue({ isDirectory: () => true }),
		statfs: vi.fn<FilesystemProbeDependencies["statfs"]>().mockResolvedValue({ type: 0xef_53 }),
		readMountinfo: vi
			.fn<FilesystemProbeDependencies["readMountinfo"]>()
			.mockResolvedValue("1 0 8:1 / / rw - ext4 /dev/root rw"),
		execute: vi
			.fn<FilesystemProbeDependencies["execute"]>()
			.mockResolvedValue({ stdout: filesystemOutput([{ type: "apfs" }]) }),
	} satisfies FilesystemProbeDependencies;
}

async function unsupportedFailure(operation: Promise<unknown>): Promise<{
	path: string;
	platform: string;
	filesystem: string;
}> {
	try {
		await operation;
	} catch (error) {
		if (error instanceof UnsupportedFilesystemError) {
			return { path: error.path, platform: error.platform, filesystem: error.filesystem };
		}
		throw error;
	}
	throw new Error("Expected an unsupported filesystem failure");
}

describe("darwin filesystem identification", () => {
	it.each([
		["apfs", 26, "apfs"],
		["hfs", 25, "hfs"],
		["hfs", 17, "hfs"],
		["apfs", 999, "apfs"],
		["hfs ", 25, "hfs"],
	] as const)("uses the kernel name %s rather than the dynamic type %s", async (name, type, filesystem) => {
		const dependencies = probeDependencies();
		dependencies.execute.mockResolvedValue({ stdout: filesystemOutput([{ type: name }]) });
		dependencies.statfs.mockResolvedValue({ type });
		await expect(admitLocalFilesystem(directory, createFilesystemProbe(dependencies))).resolves.toStrictEqual({
			platform: "darwin",
			filesystem,
		});
		expect(dependencies.statfs.mock.calls).toStrictEqual([]);
		expect(dependencies.readMountinfo.mock.calls).toStrictEqual([]);
	});

	it("bounds the shell-free local filesystem query", async () => {
		const dependencies = probeDependencies();
		await expect(createFilesystemProbe(dependencies)(directory)).resolves.toStrictEqual({
			platform: "darwin",
			filesystem: "apfs",
		});
		expect(dependencies.realpath.mock.calls).toStrictEqual([[directory]]);
		expect(dependencies.stat.mock.calls).toStrictEqual([[canonical]]);
		expect(dependencies.execute.mock.calls).toStrictEqual([
			[
				"/bin/df",
				["--libxo", "json", "-n", "-l", "-Y", "--", canonical],
				{ encoding: "utf8", timeout: 5000, maxBuffer: 16_384, env: { LC_ALL: "C" } },
			],
		]);
	});

	it.each(["nfs", "smbfs", "osxfuse", "unknown"])("rejects kernel filesystem name %s", async (filesystem) => {
		const dependencies = probeDependencies();
		dependencies.execute.mockResolvedValue({ stdout: filesystemOutput([{ type: filesystem }]) });
		const probe = createFilesystemProbe(dependencies);
		await expect(unsupportedFailure(admitLocalFilesystem(directory, probe))).resolves.toStrictEqual({
			path: directory,
			platform: "darwin",
			filesystem,
		});
	});

	it.each([
		"{}",
		"null",
		filesystemOutput([]),
		filesystemOutput([{ type: "hfs" }, { type: "apfs" }]),
		filesystemOutput([{ type: 25 }]),
		filesystemOutput([{ type: "hfs\n" }]),
		'{"storage-system-information":null}',
		JSON.stringify({ "storage-system-information": {} }),
		'{"storage-system-information":{"filesystem":null}}',
		'{"storage-system-information":{"filesystem":[null]}}',
		filesystemOutput([{}]),
		filesystemOutput([{ type: " hfs" }]),
		filesystemOutput([{ type: "APFS" }]),
	])("fails closed for unexpected query output %s", async (stdout) => {
		const dependencies = probeDependencies();
		dependencies.execute.mockResolvedValue({ stdout });
		await expect(createFilesystemProbe(dependencies)(directory)).resolves.toStrictEqual({
			platform: "darwin",
			filesystem: "unknown",
		});
	});

	it.each(failureModes)("preserves %s command failures as typed causes", async (mode) => {
		const dependencies = probeDependencies();
		const fault = filesystemFault();
		dependencies.execute.mockImplementation(fault[mode]);
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		expect({ path: error.path, cause: error.cause }).toStrictEqual({ path: directory, cause: fault.cause });
		expect(error.cause).toBe(fault.cause);
	});

	it("retains non-error command failures in an Error cause", async () => {
		const dependencies = probeDependencies();
		const failure = { code: "unavailable" };
		dependencies.execute.mockRejectedValue(failure);
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		expect(error.path).toBe(directory);
		expect(error.cause).toBeInstanceOf(Error);
		expect({ message: error.cause.message, cause: error.cause.cause }).toStrictEqual({
			message: "Non-error thrown by filesystem operation",
			cause: failure,
		});
		expect(error.cause.cause).toBe(failure);
	});

	it("preserves malformed JSON as a typed cause", async () => {
		const dependencies = probeDependencies();
		dependencies.execute.mockResolvedValue({ stdout: "not JSON" });
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		expect(error.cause).toBeInstanceOf(SyntaxError);
		expect(error.path).toBe(directory);
	});
});

describe("filesystem probe selection", () => {
	it("retains the selected platform and isolates dependencies from other instances and the host default", async () => {
		const host = await probeFilesystem(tmpdir());
		const darwin = probeDependencies();
		const linux = probeDependencies("linux");
		const darwinProbe = createFilesystemProbe(darwin);
		const linuxProbe = createFilesystemProbe(linux);
		darwin.platform = "win32";
		linux.execute.mockRejectedValue(new Error("Darwin query must not run on Linux"));
		await expect(
			Promise.all([darwinProbe(directory), linuxProbe(directory), darwinProbe(directory)]),
		).resolves.toStrictEqual([
			{ platform: "darwin", filesystem: "apfs" },
			{ platform: "linux", filesystem: "ext4" },
			{ platform: "darwin", filesystem: "apfs" },
		]);
		expect(darwin.execute).toHaveBeenCalledTimes(2);
		expect({
			linuxExecute: linux.execute.mock.calls,
			darwinStatfs: darwin.statfs.mock.calls,
			linuxStatfs: linux.statfs.mock.calls,
		}).toStrictEqual({ linuxExecute: [], darwinStatfs: [], linuxStatfs: [[canonical]] });
		expect({
			probe: await probeFilesystem(tmpdir()),
			admitted: await admitLocalFilesystem(tmpdir()),
		}).toStrictEqual({ probe: host, admitted: host });
	});

	it.each([
		{
			platform: "darwin",
			filesystem: "apfs",
			statfsCalls: [],
			mountinfoCalls: [],
			executeCalls: [
				[
					"/bin/df",
					["--libxo", "json", "-n", "-l", "-Y", "--", canonical],
					{ encoding: "utf8", timeout: 5000, maxBuffer: 16_384, env: { LC_ALL: "C" } },
				],
			],
		},
		{
			platform: "linux",
			filesystem: "ext4",
			statfsCalls: [[canonical]],
			mountinfoCalls: [[]],
			executeCalls: [],
		},
	])(
		"retains selected operation references for $platform",
		async ({ platform, filesystem, statfsCalls, mountinfoCalls, executeCalls }) => {
			const dependencies = probeDependencies(platform);
			const selected = { ...dependencies };
			const probe = createFilesystemProbe(dependencies);
			const fault = filesystemFault();
			const replacements = {
				realpath: vi.fn<FilesystemProbeDependencies["realpath"]>().mockImplementation(fault.throw),
				stat: vi.fn<FilesystemProbeDependencies["stat"]>().mockImplementation(fault.reject),
				statfs: vi.fn<FilesystemProbeDependencies["statfs"]>().mockImplementation(fault.throw),
				readMountinfo: vi.fn<FilesystemProbeDependencies["readMountinfo"]>().mockImplementation(fault.reject),
				execute: vi.fn<FilesystemProbeDependencies["execute"]>().mockImplementation(fault.reject),
			};
			dependencies.realpath = replacements.realpath;
			dependencies.stat = replacements.stat;
			dependencies.statfs = replacements.statfs;
			dependencies.readMountinfo = replacements.readMountinfo;
			dependencies.execute = replacements.execute;
			await expect(probe(directory)).resolves.toStrictEqual({ platform, filesystem });
			expect({
				realpath: selected.realpath.mock.calls,
				stat: selected.stat.mock.calls,
				statfs: selected.statfs.mock.calls,
				readMountinfo: selected.readMountinfo.mock.calls,
				execute: selected.execute.mock.calls,
			}).toStrictEqual({
				realpath: [[directory]],
				stat: [[canonical]],
				statfs: statfsCalls,
				readMountinfo: mountinfoCalls,
				execute: executeCalls,
			});
			expect({
				realpath: replacements.realpath.mock.calls,
				stat: replacements.stat.mock.calls,
				statfs: replacements.statfs.mock.calls,
				readMountinfo: replacements.readMountinfo.mock.calls,
				execute: replacements.execute.mock.calls,
			}).toStrictEqual({ realpath: [], stat: [], statfs: [], readMountinfo: [], execute: [] });
		},
	);

	it("canonicalises and validates the directory before selecting a platform query", async () => {
		const dependencies = probeDependencies("linux");
		const events: string[] = [];
		const resolved = Promise.withResolvers<string>();
		const inspected = Promise.withResolvers<{ isDirectory: () => boolean }>();
		const inspecting = Promise.withResolvers<void>();
		dependencies.realpath.mockImplementation((path) => {
			events.push(`realpath:${path}`);
			return resolved.promise;
		});
		dependencies.stat.mockImplementation((path) => {
			events.push(`stat:${path}`);
			inspecting.resolve();
			return inspected.promise;
		});
		dependencies.statfs.mockImplementation((path) => {
			events.push(`statfs:${path}`);
			return Promise.resolve({ type: 0xef_53 });
		});
		dependencies.readMountinfo.mockImplementation(() => {
			events.push("mountinfo");
			return Promise.resolve("1 0 8:1 / / rw - ext4 /dev/root rw");
		});
		const probing = createFilesystemProbe(dependencies)(directory);
		expect(events).toStrictEqual([`realpath:${directory}`]);
		resolved.resolve(canonical);
		await inspecting.promise;
		expect(events).toStrictEqual([`realpath:${directory}`, `stat:${canonical}`]);
		inspected.resolve({ isDirectory: () => true });
		await expect(probing).resolves.toStrictEqual({ platform: "linux", filesystem: "ext4" });
		expect(events).toStrictEqual([`realpath:${directory}`, `stat:${canonical}`, `statfs:${canonical}`, "mountinfo"]);
	});

	it.each(["darwin", "linux", "win32"])("rejects non-directories before querying %s", async (platform) => {
		const dependencies = probeDependencies(platform);
		dependencies.stat.mockResolvedValue({ isDirectory: () => false });
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		expect({ path: error.path, cause: error.cause }).toStrictEqual({
			path: directory,
			cause: new Error("Storage root must be a directory"),
		});
		expect(dependencies.execute.mock.calls).toStrictEqual([]);
		expect(dependencies.statfs.mock.calls).toStrictEqual([]);
		expect(dependencies.readMountinfo.mock.calls).toStrictEqual([]);
	});

	it("fails closed for unsupported platforms after directory validation", async () => {
		const dependencies = probeDependencies("win32");
		const probe = createFilesystemProbe(dependencies);
		await expect(probe(directory)).resolves.toStrictEqual({ platform: "win32", filesystem: "unknown" });
		await expect(unsupportedFailure(admitLocalFilesystem(directory, probe))).resolves.toStrictEqual({
			path: directory,
			platform: "win32",
			filesystem: "unknown",
		});
		expect({
			stat: dependencies.stat.mock.calls,
			execute: dependencies.execute.mock.calls,
			statfs: dependencies.statfs.mock.calls,
			readMountinfo: dependencies.readMountinfo.mock.calls,
		}).toStrictEqual({ stat: [[canonical], [canonical]], execute: [], statfs: [], readMountinfo: [] });
	});

	describe.each(failureModes)("%s syscall failures", (mode) => {
		it.each(["realpath", "stat", "statfs", "readMountinfo"] as const)(
			"preserves %s failures until the admission boundary",
			async (operation) => {
				const dependencies = probeDependencies("linux");
				const fault = filesystemFault();
				dependencies[operation].mockImplementation(fault[mode]);
				const probe = createFilesystemProbe(dependencies);
				await expect(probe(directory)).rejects.toBe(fault.cause);
				const error = await storageIoFailure(admitLocalFilesystem(directory, probe));
				expect({ path: error.path, cause: error.cause }).toStrictEqual({ path: directory, cause: fault.cause });
				expect(error.cause).toBe(fault.cause);
				expect(dependencies.execute.mock.calls).toStrictEqual([]);
			},
		);
	});

	it.each(failureModes)("preserves typed admission errors from a %s probe", async (mode) => {
		const faults = [storageIoFault(), unsupportedFilesystemFault()];
		await Promise.all(
			faults.map(async (fault) => {
				await expect(admitLocalFilesystem(directory, fault[mode])).rejects.toBe(fault.cause);
			}),
		);
	});
});

describe("linux filesystem identification", () => {
	it.each([
		["ext4", 0xef_53, "ext4"],
		["xfs", 0x58_46_53_42, "xfs"],
		["btrfs", 0x91_23_68_3e, "btrfs"],
		["tmpfs", 0x01_02_19_94, "tmpfs"],
		["ext2", 0xef_53, "unknown"],
		["ext3", 0xef_53, "unknown"],
		["ext4", 0x58_46_53_42, "unknown"],
		["nfs", 0xef_53, "unknown"],
	] as const)("requires matching mount metadata %s and magic %s", async (mount, type, filesystem) => {
		const dependencies = probeDependencies("linux");
		dependencies.statfs.mockResolvedValue({ type });
		dependencies.readMountinfo.mockResolvedValue(`1 0 8:1 / / rw - ${mount} /dev/root rw`);
		const probe = createFilesystemProbe(dependencies);
		await expect(probe(directory)).resolves.toStrictEqual({ platform: "linux", filesystem });
		expect(dependencies.execute.mock.calls).toStrictEqual([]);
	});

	it.each([
		"malformed",
		"1 0 8:1 / /elsewhere rw - ext4 /dev/root rw",
		"1 0 8:1 / / rw - ext4 /dev/root rw\n2 0 8:2 / / rw - ext3 /dev/other rw",
	])("fails closed for missing or ambiguous mount metadata %s", async (mountinfo) => {
		const dependencies = probeDependencies("linux");
		dependencies.readMountinfo.mockResolvedValue(mountinfo);
		await expect(createFilesystemProbe(dependencies)(directory)).resolves.toStrictEqual({
			platform: "linux",
			filesystem: "unknown",
		});
	});
});
