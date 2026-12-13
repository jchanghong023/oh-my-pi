import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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

	it("falls back when the per-user shared-memory entry is not mode 0700", () => {
		shm.entries.set(privateRoot, { mode: DIRECTORY_MODE | 0o755, uid: UID });
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = configRoot;
		refreshDirsFromEnv();

		expect(getStatsDbPath()).toBe(path.join(configRoot, "stats.db"));
		expect(getNativeGrammarsDir()).toBe(path.join(configRoot, "natives", "grammars"));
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
