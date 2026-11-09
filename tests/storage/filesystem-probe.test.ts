import { tmpdir } from "node:os";

import { describe, expect, it, vi } from "vitest";

import { DarwinFilesystem } from "../../src/storage/darwin-filesystem.ts";
import { StorageIoError, UnsupportedFilesystemError } from "../../src/storage/errors.ts";
import { admitLocalFilesystem, createFilesystemProbe, probeFilesystem } from "../../src/storage/filesystem.ts";
import type { FilesystemProbeDependencies } from "../../src/storage/filesystem.ts";
import { NativeSyscallError } from "../../src/storage/native-integer.ts";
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

function nativeSyscallFault() {
	const cause = new NativeSyscallError("statfs", 2);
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

function probeDependencies(platform = "darwin") {
	return {
		platform,
		realpath: vi.fn<FilesystemProbeDependencies["realpath"]>().mockResolvedValue(canonical),
		stat: vi.fn<FilesystemProbeDependencies["stat"]>().mockResolvedValue({ isDirectory: () => true }),
		statfs: vi.fn<FilesystemProbeDependencies["statfs"]>().mockResolvedValue({ type: 0xef_53 }),
		readMountinfo: vi
			.fn<FilesystemProbeDependencies["readMountinfo"]>()
			.mockResolvedValue("1 0 8:1 / / rw - ext4 /dev/root rw"),
		probeDarwin: vi
			.fn<FilesystemProbeDependencies["probeDarwin"]>()
			.mockResolvedValue({ filesystem: "apfs", local: true }),
	} satisfies FilesystemProbeDependencies;
}

function nativeDependencies(fields: Readonly<Record<string, unknown>>) {
	const dependencies = probeDependencies();
	const query = vi.fn<(...parameters: readonly unknown[]) => Promise<number>>().mockImplementation((...parameters) => {
		const [, output] = parameters;
		if (typeof output !== "object" || output === null) {
			throw new TypeError("The native query requires an output record");
		}
		Object.assign(output, fields);
		return Promise.resolve(0);
	});
	const filesystem = new DarwinFilesystem({ invoke: query });
	dependencies.probeDarwin.mockImplementation((path) => filesystem.probe(path));
	return { dependencies, query };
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
		["apfs", 26],
		["hfs", 25],
		["hfs", 17],
		["apfs", 999],
	] as const)("uses the kernel name %s independently of the dynamic type %s", async (filesystem, type) => {
		const { dependencies, query } = nativeDependencies({
			f_fstypename: filesystem,
			f_type: type,
			f_flags: 0x10_00,
		});
		await expect(admitLocalFilesystem(directory, createFilesystemProbe(dependencies))).resolves.toStrictEqual({
			platform: "darwin",
			filesystem,
		});
		expect({
			realpath: dependencies.realpath.mock.calls,
			stat: dependencies.stat.mock.calls,
			probeDarwin: dependencies.probeDarwin.mock.calls,
			query: query.mock.calls,
			statfs: dependencies.statfs.mock.calls,
			readMountinfo: dependencies.readMountinfo.mock.calls,
		}).toStrictEqual({
			realpath: [[directory]],
			stat: [[canonical]],
			probeDarwin: [[canonical]],
			query: [[canonical, { f_fstypename: filesystem, f_type: type, f_flags: 0x10_00 }]],
			statfs: [],
			readMountinfo: [],
		});
	});

	it.each(["nfs", "smbfs", "osxfuse", "unknown"])("rejects kernel filesystem name %s", async (filesystem) => {
		const { dependencies } = nativeDependencies({ f_fstypename: filesystem, f_flags: 0x10_00 });
		const probe = createFilesystemProbe(dependencies);
		await expect(unsupportedFailure(admitLocalFilesystem(directory, probe))).resolves.toStrictEqual({
			path: directory,
			platform: "darwin",
			filesystem,
		});
	});

	it.each(["apfs", "hfs"])("rejects non-local %s even when its name is allowed", async (filesystem) => {
		const { dependencies } = nativeDependencies({ f_fstypename: filesystem, f_flags: 0 });
		const probe = createFilesystemProbe(dependencies);
		const admission = admitLocalFilesystem(directory, probe);
		await expect(unsupportedFailure(admission)).resolves.toStrictEqual({
			path: directory,
			platform: "darwin",
			filesystem: "unknown",
		});
	});

	it.each([
		{},
		{ f_fstypename: "", f_flags: 0x10_00 },
		{ f_fstypename: ["hfs", "apfs"], f_flags: 0x10_00 },
		{ f_fstypename: 25, f_flags: 0x10_00 },
		{ f_fstypename: "hfs\n", f_flags: 0x10_00 },
		{ f_fstypename: "hfs ", f_flags: 0x10_00 },
		{ f_fstypename: "hfs" },
	])("fails closed for unexpected native information %j", async (fields) => {
		const { dependencies } = nativeDependencies(fields);
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		const cause: unknown = expect.any(TypeError);
		expect({ path: error.path, cause: error.cause }).toStrictEqual({ path: directory, cause });
		expect(dependencies.statfs.mock.calls).toStrictEqual([]);
		expect(dependencies.readMountinfo.mock.calls).toStrictEqual([]);
	});

	it.each(failureModes)("preserves %s native syscall failures as typed causes", async (mode) => {
		const { dependencies, query } = nativeDependencies({});
		const fault = nativeSyscallFault();
		query.mockImplementation(fault[mode]);
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		expect({ path: error.path, cause: error.cause }).toStrictEqual({ path: directory, cause: fault.cause });
		expect(error.cause).toBe(fault.cause);
		expect(dependencies.statfs.mock.calls).toStrictEqual([]);
		expect(dependencies.readMountinfo.mock.calls).toStrictEqual([]);
	});

	it.each(failureModes)("preserves %s native loading failures without a fallback", async (mode) => {
		const dependencies = probeDependencies();
		const fault = filesystemFault();
		dependencies.probeDarwin.mockImplementation(fault[mode]);
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		expect({ path: error.path, cause: error.cause }).toStrictEqual({ path: directory, cause: fault.cause });
		expect(error.cause).toBe(fault.cause);
		expect(dependencies.statfs.mock.calls).toStrictEqual([]);
		expect(dependencies.readMountinfo.mock.calls).toStrictEqual([]);
	});

	it("retains non-error native probe failures in an Error cause", async () => {
		const dependencies = probeDependencies();
		const failure = { code: "unavailable" };
		dependencies.probeDarwin.mockRejectedValue(failure);
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		expect(error.path).toBe(directory);
		expect(error.cause).toBeInstanceOf(Error);
		expect({ message: error.cause.message, cause: error.cause.cause }).toStrictEqual({
			message: "Non-error thrown by filesystem operation",
			cause: failure,
		});
		expect(error.cause.cause).toBe(failure);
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
		linux.probeDarwin.mockRejectedValue(new Error("Darwin query must not run on Linux"));
		await expect(
			Promise.all([darwinProbe(directory), linuxProbe(directory), darwinProbe(directory)]),
		).resolves.toStrictEqual([
			{ platform: "darwin", filesystem: "apfs" },
			{ platform: "linux", filesystem: "ext4" },
			{ platform: "darwin", filesystem: "apfs" },
		]);
		expect(darwin.probeDarwin).toHaveBeenCalledTimes(2);
		expect({
			linuxProbeDarwin: linux.probeDarwin.mock.calls,
			darwinStatfs: darwin.statfs.mock.calls,
			linuxStatfs: linux.statfs.mock.calls,
		}).toStrictEqual({ linuxProbeDarwin: [], darwinStatfs: [], linuxStatfs: [[canonical]] });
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
			probeDarwinCalls: [[canonical]],
		},
		{
			platform: "linux",
			filesystem: "ext4",
			statfsCalls: [[canonical]],
			mountinfoCalls: [[]],
			probeDarwinCalls: [],
		},
	])(
		"retains selected operation references for $platform",
		async ({ platform, filesystem, statfsCalls, mountinfoCalls, probeDarwinCalls }) => {
			const dependencies = probeDependencies(platform);
			const selected = { ...dependencies };
			const probe = createFilesystemProbe(dependencies);
			const fault = filesystemFault();
			const replacements = {
				realpath: vi.fn<FilesystemProbeDependencies["realpath"]>().mockImplementation(fault.throw),
				stat: vi.fn<FilesystemProbeDependencies["stat"]>().mockImplementation(fault.reject),
				statfs: vi.fn<FilesystemProbeDependencies["statfs"]>().mockImplementation(fault.throw),
				readMountinfo: vi.fn<FilesystemProbeDependencies["readMountinfo"]>().mockImplementation(fault.reject),
				probeDarwin: vi.fn<FilesystemProbeDependencies["probeDarwin"]>().mockImplementation(fault.reject),
			};
			dependencies.realpath = replacements.realpath;
			dependencies.stat = replacements.stat;
			dependencies.statfs = replacements.statfs;
			dependencies.readMountinfo = replacements.readMountinfo;
			dependencies.probeDarwin = replacements.probeDarwin;
			await expect(probe(directory)).resolves.toStrictEqual({ platform, filesystem });
			expect({
				realpath: selected.realpath.mock.calls,
				stat: selected.stat.mock.calls,
				statfs: selected.statfs.mock.calls,
				readMountinfo: selected.readMountinfo.mock.calls,
				probeDarwin: selected.probeDarwin.mock.calls,
			}).toStrictEqual({
				realpath: [[directory]],
				stat: [[canonical]],
				statfs: statfsCalls,
				readMountinfo: mountinfoCalls,
				probeDarwin: probeDarwinCalls,
			});
			expect({
				realpath: replacements.realpath.mock.calls,
				stat: replacements.stat.mock.calls,
				statfs: replacements.statfs.mock.calls,
				readMountinfo: replacements.readMountinfo.mock.calls,
				probeDarwin: replacements.probeDarwin.mock.calls,
			}).toStrictEqual({ realpath: [], stat: [], statfs: [], readMountinfo: [], probeDarwin: [] });
		},
	);

	it.each([
		{
			platform: "darwin",
			filesystem: "apfs",
			expectedEvents: [`realpath:${directory}`, `stat:${canonical}`, `darwin:${canonical}`],
		},
		{
			platform: "linux",
			filesystem: "ext4",
			expectedEvents: [`realpath:${directory}`, `stat:${canonical}`, `statfs:${canonical}`, "mountinfo"],
		},
	])(
		"canonicalises and validates the directory before selecting a $platform query",
		async ({ platform, filesystem, expectedEvents }) => {
			const dependencies = probeDependencies(platform);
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
			dependencies.probeDarwin.mockImplementation((path) => {
				events.push(`darwin:${path}`);
				return Promise.resolve({ filesystem: "apfs", local: true });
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
			await expect(probing).resolves.toStrictEqual({ platform, filesystem });
			expect(events).toStrictEqual(expectedEvents);
		},
	);

	it.each(["darwin", "linux", "win32"])("rejects non-directories before querying %s", async (platform) => {
		const dependencies = probeDependencies(platform);
		dependencies.stat.mockResolvedValue({ isDirectory: () => false });
		const error = await storageIoFailure(createFilesystemProbe(dependencies)(directory));
		expect({ path: error.path, cause: error.cause }).toStrictEqual({
			path: directory,
			cause: new Error("Storage root must be a directory"),
		});
		expect(dependencies.probeDarwin.mock.calls).toStrictEqual([]);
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
			probeDarwin: dependencies.probeDarwin.mock.calls,
			statfs: dependencies.statfs.mock.calls,
			readMountinfo: dependencies.readMountinfo.mock.calls,
		}).toStrictEqual({ stat: [[canonical], [canonical]], probeDarwin: [], statfs: [], readMountinfo: [] });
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
				expect(dependencies.probeDarwin.mock.calls).toStrictEqual([]);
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
		expect(dependencies.probeDarwin.mock.calls).toStrictEqual([]);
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
