import { afterEach, beforeEach, describe, expect, it, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	__resetDirsFromEnvForTests,
	__saveDirsForTests,
	getAgentCacheDir,
	getNativeGrammarsDir,
	getStatsDbPath,
	intranetFallbackPath,
	isIntranetStorageError,
	refreshDirsFromEnv,
	resolveLinuxPrivateCacheRoot,
	setProfile,
} from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { DIRECTORY_MODE, mockSharedMemory, SHM_ROOT, UID, type VirtualSharedMemory } from "./helpers/offline-cache";

describe("Linux intranet cache root (/dev/shm)", () => {
	let configRoot = "";
	let restoreDirs: () => void;
	let shm: VirtualSharedMemory;
	let privateRoot = "";

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		shm = mockSharedMemory();
		configRoot = path.join(os.tmpdir(), `omp-shm-test-${Snowflake.next()}`);
		privateRoot = path.join(SHM_ROOT, `omp-${UID}`);
		__resetDirsFromEnvForTests();
	});

	afterEach(() => {
		shm.restore();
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

	it("falls back without changing an existing group-writable directory", () => {
		shm.entries.set(privateRoot, { mode: DIRECTORY_MODE | 0o770, uid: UID });
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(configRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(configRoot, "natives", "grammars"));
	});

	it("tightens only the owned legacy profile hierarchy and keeps using shared memory", () => {
		const profiles = path.join(privateRoot, "profiles");
		const team = path.join(profiles, "team");
		const sibling = path.join(profiles, "other");
		for (const directory of [privateRoot, team, sibling]) {
			shm.entries.set(directory, { mode: DIRECTORY_MODE | 0o750, uid: UID });
		}
		shm.entries.set(profiles, { mode: DIRECTORY_MODE | 0o755, uid: UID });
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		setProfile("team");
		expect(getStatsDbPath()).toBe(path.join(team, "stats.db"));
		for (const directory of [privateRoot, profiles, team]) {
			expect(shm.entries.get(directory)?.mode).toBe(DIRECTORY_MODE | 0o700);
		}
		expect(shm.entries.get(sibling)?.mode).toBe(DIRECTORY_MODE | 0o750);
	});

	it("keeps fallback paths inside the current profile and retries SHM after reinitialization", () => {
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		process.env.XDG_CACHE_HOME = path.join(configRoot, "other-cache");
		const profiles = path.join(privateRoot, "profiles");
		const team = path.join(profiles, "team");
		refreshDirsFromEnv();
		expect(intranetFallbackPath(path.join(team, "stats.db"))).toBeUndefined();
		setProfile("team");
		const expected = path.join(configRoot, "profiles", "team");
		expect(intranetFallbackPath(path.join(team, "logs", "test.log"))).toBe(path.join(expected, "logs", "test.log"));
		expect(intranetFallbackPath(path.join(team, "..", "other", "stats.db"))).toBeUndefined();
		expect(intranetFallbackPath(path.join(expected, "stats.db"))).toBeUndefined();
		expect(intranetFallbackPath("stats.db")).toBeUndefined();
		shm.entries.set(privateRoot, { mode: DIRECTORY_MODE | 0o750, uid: UID });
		shm.failChmod = true;
		expect(getAgentCacheDir()).toBe(path.join(expected, "agent", "cache"));
		expect(shm.entries.get(privateRoot)?.mode).toBe(DIRECTORY_MODE | 0o750);
		shm.failChmod = false;
		refreshDirsFromEnv();
		expect(getAgentCacheDir()).toBe(path.join(team, "agent", "cache"));
	});

	it("uses the default persistent root instead of XDG when shared memory is unavailable", () => {
		process.env.OMP_OFFLINE = "1";
		process.env.XDG_CACHE_HOME = configRoot;
		process.env.XDG_DATA_HOME = configRoot;
		shm.entries.delete(SHM_ROOT);
		const exists = spyOn(fs, "existsSync").mockReturnValue(true);
		try {
			refreshDirsFromEnv();
			expect(getStatsDbPath()).toBe(path.join(os.homedir(), ".omp", "stats.db"));
			expect(getAgentCacheDir()).toBe(path.join(os.homedir(), ".omp", "agent", "cache"));
			delete process.env.OMP_OFFLINE;
			expect(getStatsDbPath()).toBe(path.join(configRoot, "omp", "stats.db"));
			expect(intranetFallbackPath(path.join(privateRoot, "stats.db"))).toBeUndefined();
		} finally {
			exists.mockRestore();
		}
	});

	it("uses persistent storage only for blocked branches of the shared root", () => {
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		shm.entries.set(path.join(privateRoot, "agent"), { mode: DIRECTORY_MODE | 0o500, uid: UID });
		refreshDirsFromEnv();
		expect(getAgentCacheDir()).toBe(path.join(configRoot, "agent", "cache"));
		expect(getStatsDbPath()).toBe(path.join(privateRoot, "stats.db"));
		expect(intranetFallbackPath(path.join(SHM_ROOT, "unrelated"))).toBeUndefined();
		expect(intranetFallbackPath(path.join(os.tmpdir(), "unrelated-grammar"))).toBeUndefined();
	});

	test.skipIf(path.sep !== "/")("maps a shared-memory grammar override to persistent storage", () => {
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();
		process.env.PI_NATIVES_DIR = path.join(SHM_ROOT, "grammars-override");
		expect(intranetFallbackPath(getNativeGrammarsDir())).toBe(path.join(configRoot, "natives", "grammars"));
		expect(intranetFallbackPath(path.join(SHM_ROOT, "unrelated"))).toBeUndefined();
	});

	it("keeps the configured root on non-Linux platforms", () => {
		shm.platform = "darwin";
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

it("recognizes only storage failures as retryable in another location", () => {
	for (const code of [
		"EACCES",
		"EROFS",
		"ENOSPC",
		"EDQUOT",
		"SQLITE_IOERR_WRITE",
		"SQLITE_READONLY",
		"SQLITE_FULL",
		"SQLITE_CANTOPEN_ISDIR",
	]) {
		expect(isIntranetStorageError({ code })).toBe(true);
	}
	expect(
		isIntranetStorageError(
			new Error("Failed to acquire native file lock for sample: No space left on device (os error 28)"),
		),
	).toBe(true);
	expect(isIntranetStorageError(new Error("Failed to acquire lock for sample after 10 attempts"))).toBe(false);
	expect(isIntranetStorageError({ code: "EEXIST", syscall: "mkdir" })).toBe(true);
	for (const code of [
		"EEXIST",
		"SQLITE_CORRUPT",
		"SQLITE_BUSY",
		"SQLITE_LOCKED",
		"SQLITE_NOTADB",
		"SQLITE_IOERR_CORRUPTFS",
	]) {
		expect(isIntranetStorageError({ code })).toBe(false);
	}
});
