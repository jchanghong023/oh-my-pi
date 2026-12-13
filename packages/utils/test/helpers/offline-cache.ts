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
	const lstat = spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike) => {
		const entry = entries.get(path.normalize(String(target)));
		if (!entry) throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
		return {
			...entry,
			isDirectory: () => (entry.mode & DIRECTORY_MODE) === DIRECTORY_MODE,
			isSymbolicLink: () => false,
		};
	}) as typeof fs.lstatSync);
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
