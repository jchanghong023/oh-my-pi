import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	__resetDirsFromEnvForTests,
	__saveDirsForTests,
	getNativeGrammarsDir,
	getStatsDbPath,
	refreshDirsFromEnv,
	resolveLinuxPrivateCacheRoot,
	setProfile,
} from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { saveEnv } from "./helpers/Uutils2";

const SHM_ROOT = path.join("/dev/shm");
const UID = 1234;
const ENV_KEYS = [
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
] as const;

/** Replace the read-only `process.platform` with a mutable stub and restore it afterwards. */
function stubPlatform(initial: NodeJS.Platform): { set(value: NodeJS.Platform): void; restore(): void } {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
	let value = initial;
	Object.defineProperty(process, "platform", {
		configurable: true,
		enumerable: descriptor?.enumerable ?? true,
		get: () => value,
	});
	return {
		set(next) {
			value = next;
		},
		restore() {
			if (descriptor) Object.defineProperty(process, "platform", descriptor);
		},
	};
}

interface VirtualEntry {
	mode: number;
	uid: number;
}

const DIRECTORY_MODE = 0o040000;

/**
 * In-memory stand-in for `/dev/shm` so the Linux intranet-cache rules can be
 * exercised on any host without creating real shared-memory files.
 */
function createVirtualSharedMemory(rootUid = 0, rootMode = DIRECTORY_MODE | 0o41777) {
	const entries = new Map<string, VirtualEntry>();
	const entryKey = (target: fs.PathLike) => path.normalize(String(target));
	entries.set(entryKey(SHM_ROOT), { mode: rootMode, uid: rootUid });

	const lstat = spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike) => {
		const entry = entries.get(entryKey(target));
		if (!entry) {
			const error = new Error(`ENOENT: ${String(target)}`) as NodeJS.ErrnoException;
			error.code = "ENOENT";
			throw error;
		}
		return {
			mode: entry.mode,
			uid: entry.uid,
			isDirectory: () => (entry.mode & DIRECTORY_MODE) === DIRECTORY_MODE,
			isSymbolicLink: () => false,
		} as unknown as fs.Stats;
	}) as typeof fs.lstatSync);

	const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((
		target: fs.PathLike,
		options?: fs.Mode | fs.MakeDirectoryOptions,
	) => {
		const key = entryKey(target);
		if (entries.has(key)) {
			const error = new Error(`EEXIST: ${String(target)}`) as NodeJS.ErrnoException;
			error.code = "EEXIST";
			throw error;
		}
		const modeOption = typeof options === "object" ? options.mode : undefined;
		const mode = typeof modeOption === "number" ? modeOption : typeof options === "number" ? options : 0o777;
		entries.set(key, { mode: DIRECTORY_MODE | (mode & 0o777), uid: UID });
	}) as typeof fs.mkdirSync);

	return { entries, lstat, mkdir };
}

function stubUid(value: number): () => void {
	const names = ["getuid", "geteuid"] as const;
	const descriptors = names.map(name => [name, Object.getOwnPropertyDescriptor(process, name)] as const);
	for (const name of names)
		Object.defineProperty(process, name, { configurable: true, writable: true, value: () => value });
	return () => {
		for (const [name, descriptor] of descriptors) {
			if (descriptor) Object.defineProperty(process, name, descriptor);
			else Reflect.deleteProperty(process, name);
		}
	};
}

describe("Linux intranet cache root (/dev/shm)", () => {
	let configRoot = "";
	let restoreEnv: () => void;
	let restoreDirs: () => void;
	let restoreUid: () => void;
	let platform: ReturnType<typeof stubPlatform>;
	let shm: ReturnType<typeof createVirtualSharedMemory>;
	let privateRoot = "";

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		restoreEnv = saveEnv(...ENV_KEYS);
		for (const key of ENV_KEYS) delete process.env[key];
		configRoot = path.join(os.tmpdir(), `omp-shm-test-${Snowflake.next()}`);
		privateRoot = path.join(SHM_ROOT, `omp-${UID}`);
		shm = createVirtualSharedMemory();
		restoreUid = stubUid(UID);
		platform = stubPlatform("linux");
		__resetDirsFromEnvForTests();
	});

	afterEach(() => {
		platform.restore();
		shm.lstat.mockRestore();
		shm.mkdir.mockRestore();
		restoreUid();
		restoreEnv();
		restoreDirs();
		refreshDirsFromEnv();
	});

	it("routes cache paths to the private /dev/shm root in offline mode", () => {
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(privateRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(privateRoot, "natives", "grammars"));
		expect(resolveLinuxPrivateCacheRoot()).toBe(privateRoot);
		expect(shm.entries.get(privateRoot)).toEqual({ mode: DIRECTORY_MODE | 0o700, uid: UID });
	});

	it("creates the profiles container under the private /dev/shm root", () => {
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		setProfile("team");

		const profileRoot = path.join(privateRoot, "profiles", "team");
		expect(getStatsDbPath()).toBe(path.join(profileRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(profileRoot, "natives", "grammars"));
		expect(shm.entries.get(path.join(privateRoot, "profiles"))?.mode).toBe(DIRECTORY_MODE | 0o700);
	});

	it("falls back to the configured root when /dev/shm is missing", () => {
		shm.entries.delete(path.normalize(SHM_ROOT));
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(configRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(configRoot, "natives", "grammars"));
		expect(shm.entries.has(privateRoot)).toBe(false);
	});

	it("falls back when /dev/shm is world-writable without the sticky bit", () => {
		shm.entries.set(path.normalize(SHM_ROOT), { mode: DIRECTORY_MODE | 0o777, uid: 0 });
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(configRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(configRoot, "natives", "grammars"));
		expect(shm.entries.has(privateRoot)).toBe(false);
	});

	it("falls back when the per-user shared-memory entry belongs to another uid", () => {
		shm.entries.set(privateRoot, { mode: DIRECTORY_MODE | 0o700, uid: UID + 1 });
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(configRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(configRoot, "natives", "grammars"));
		expect(shm.entries.get(privateRoot)).toEqual({ mode: DIRECTORY_MODE | 0o700, uid: UID + 1 });
	});

	it("falls back when the per-user shared-memory entry is not mode 0700", () => {
		shm.entries.set(privateRoot, { mode: DIRECTORY_MODE | 0o755, uid: UID });
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(configRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(configRoot, "natives", "grammars"));
	});

	it("keeps the configured root on non-Linux platforms", () => {
		platform.set("darwin");
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(configRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(configRoot, "natives", "grammars"));
		expect(shm.entries.has(privateRoot)).toBe(false);
	});

	it("keeps the configured root when OMP_OFFLINE is unset", () => {
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(configRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(configRoot, "natives", "grammars"));
		expect(shm.entries.has(privateRoot)).toBe(false);
	});
});
