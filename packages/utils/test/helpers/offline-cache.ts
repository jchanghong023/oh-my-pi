import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { saveEnv } from "./Uutils2";

export const SHM_ROOT = path.join("/dev/shm");
export const UID = 1234;
export const DIRECTORY_MODE = 0o040000;

interface VirtualEntry {
	mode: number;
	uid: number;
}

export interface VirtualSharedMemory {
	entries: Map<string, VirtualEntry>;
	platform: NodeJS.Platform;
	beforeOpen?: (key: string) => void;
	afterChmod?: (key: string) => void;
	failChmod?: boolean;
	restore(): void;
}

/** Exercise the loader and application cache rules without touching the host's /dev/shm. */
export function mockSharedMemory(...extraEnv: string[]): VirtualSharedMemory {
	const keys = [
		"OMP_OFFLINE",
		"OMP_CONFIG_ROOT",
		"PI_CONFIG_DIR",
		"OMP_PROFILE",
		"PI_PROFILE",
		"PI_CODING_AGENT_DIR",
		"PI_NATIVES_DIR",
		"XDG_DATA_HOME",
		"XDG_STATE_HOME",
		"XDG_CACHE_HOME",
		...extraEnv,
	];
	const restoreEnv = saveEnv(...keys);
	for (const key of keys) delete process.env[key];
	const descriptors = ["platform", "getuid", "geteuid"].map(
		key => [key, Object.getOwnPropertyDescriptor(process, key)] as const,
	);
	const entries = new Map<string, VirtualEntry>();
	entries.set(SHM_ROOT, { mode: DIRECTORY_MODE | 0o1777, uid: 0 });
	const inodes = new WeakMap<VirtualEntry, number>();
	let nextInode = 0;
	const stats = (entry: VirtualEntry) => {
		if (!inodes.has(entry)) inodes.set(entry, ++nextInode);
		return {
			...entry,
			dev: 1,
			ino: inodes.get(entry),
			isDirectory: () => (entry.mode & 0o170000) === DIRECTORY_MODE,
			isSymbolicLink: () => (entry.mode & 0o170000) === 0o120000,
			isFile: () => (entry.mode & 0o170000) === 0o100000,
		};
	};
	const lstat = spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike) => {
		const entry = entries.get(path.normalize(String(target)));
		if (!entry) throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
		return stats(entry);
	}) as typeof fs.lstatSync);
	// A descriptor stays attached to its original entry even after a path replacement.
	const fds = new Map<number, { key: string; entry: VirtualEntry }>();
	let nextFd = 100000;
	const { openSync, fstatSync, fchmodSync, closeSync } = fs;
	const open = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
		const key = path.normalize(String(target));
		if (!key.startsWith(SHM_ROOT + path.sep)) return openSync(target, flags, mode);
		shm.beforeOpen?.(key);
		const entry = entries.get(key);
		if (!entry || !stats(entry).isDirectory()) throw new Error("ENOTDIR");
		// The virtual Linux host can run on Windows where these POSIX flags may be absent.
		const required = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
		if (typeof flags !== "number" || (flags & required) !== required) throw new Error("unsafe open");
		fds.set(++nextFd, { key, entry });
		return nextFd;
	});
	const fstat = spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatOptions) => {
		const file = fds.get(fd);
		return file ? stats(file.entry) : fstatSync(fd, options);
	}) as typeof fs.fstatSync);
	const chmod = spyOn(fs, "fchmodSync").mockImplementation((fd, mode) => {
		const file = fds.get(fd);
		if (!file) return fchmodSync(fd, mode);
		if (shm.failChmod) throw new Error("EPERM");
		file.entry.mode = DIRECTORY_MODE | Number(mode);
		shm.afterChmod?.(file.key);
	});
	const close = spyOn(fs, "closeSync").mockImplementation(fd => {
		if (!fds.delete(fd)) closeSync(fd);
	});
	const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((
		target: fs.PathLike,
		options?: fs.Mode | fs.MakeDirectoryOptions,
	) => {
		const key = path.normalize(String(target));
		if (entries.has(key)) throw Object.assign(new Error(`EEXIST: ${target}`), { code: "EEXIST" });
		const mode = typeof options === "object" ? options.mode : options;
		entries.set(key, { mode: DIRECTORY_MODE | (typeof mode === "number" ? mode & 0o777 : 0o777), uid: UID });
	}) as typeof fs.mkdirSync);
	const shm: VirtualSharedMemory = {
		entries,
		platform: "linux",
		restore() {
			lstat.mockRestore();
			open.mockRestore();
			fstat.mockRestore();
			chmod.mockRestore();
			close.mockRestore();
			mkdir.mockRestore();
			for (const [key, descriptor] of descriptors) {
				if (descriptor) Object.defineProperty(process, key, descriptor);
				else Reflect.deleteProperty(process, key);
			}
			restoreEnv();
		},
	};
	Object.defineProperty(process, "platform", { configurable: true, get: () => shm.platform });
	for (const key of ["getuid", "geteuid"]) {
		Object.defineProperty(process, key, { configurable: true, writable: true, value: () => UID });
	}
	return shm;
}
