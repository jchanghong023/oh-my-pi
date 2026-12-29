import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { __resetDirsFromEnvForTests, __saveDirsForTests, getNativeGrammarsDir } from "../../utils/src/dirs";
import {
	DIRECTORY_MODE,
	mockSharedMemory,
	SHM_ROOT,
	UID,
	type VirtualSharedMemory,
} from "../../utils/test/helpers/offline-cache";
import * as offlineRoot from "../native/offline-root.js";

describe("native loader intranet cache root (/dev/shm)", () => {
	let configRoot = "";
	let home = "";
	let restoreExists: () => void;
	let restoreHome: () => void;
	let shm: VirtualSharedMemory;
	let privateRoot = "";

	beforeEach(() => {
		shm = mockSharedMemory("HOME", "USERPROFILE");
		const exists = spyOn(fs, "existsSync").mockImplementation(target =>
			shm.entries.has(path.normalize(String(target))),
		);
		restoreExists = () => exists.mockRestore();
		configRoot = path.join(import.meta.dir, "omp-shm-config");
		process.env.OMP_CONFIG_ROOT = configRoot;
		home = path.join(configRoot, "home");
		const homedir = spyOn(os, "homedir").mockReturnValue(home);
		restoreHome = () => homedir.mockRestore();
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		privateRoot = path.join(SHM_ROOT, `omp-${UID}`);
	});

	afterEach(() => {
		restoreExists();
		restoreHome();
		shm.restore();
	});

	it.each(["beforeOpen", "afterChmod"] as const)("rejects a private root replaced %s", step => {
		process.env.OMP_OFFLINE = "1";
		const original = { mode: DIRECTORY_MODE | 0o750, uid: UID };
		const replacement = { mode: DIRECTORY_MODE | (step === "beforeOpen" ? 0o750 : 0o700), uid: UID };
		shm.entries.set(privateRoot, original);
		shm[step] = key => shm.entries.set(key, replacement);
		expect(offlineRoot.resolveNativeDirs().nativesDir).toBe(path.join(configRoot, "natives"));
		expect(shm.entries.get(privateRoot)).toBe(replacement);
		expect(original.mode).toBe(DIRECTORY_MODE | (step === "beforeOpen" ? 0o750 : 0o700));
		expect(replacement.mode).toBe(DIRECTORY_MODE | (step === "beforeOpen" ? 0o750 : 0o700));
	});

	it("accepts the same directory already tightened by a concurrent loader", () => {
		process.env.OMP_OFFLINE = "1";
		const entry = { mode: DIRECTORY_MODE | 0o755, uid: UID };
		shm.entries.set(privateRoot, entry);
		shm.beforeOpen = () => {
			entry.mode = DIRECTORY_MODE | 0o700;
		};
		shm.failChmod = true;
		expect(offlineRoot.resolveNativeDirs().nativesDir).toBe(path.join(privateRoot, "natives"));
	});

	it("keeps the profiles layout under the private /dev/shm root", () => {
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_PROFILE = "team";

		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: path.join(privateRoot, "profiles", "team", "natives"),
			addonCacheDir: path.join(configRoot, "profiles", "team", "natives"),
		});
	});

	it("reads and installs grammars in the same persistent directory when the shared grammar child is unsafe", () => {
		const restoreDirs = __saveDirsForTests();
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_PROFILE = "team";
		const nativeRoot = path.join(privateRoot, "profiles", "team", "natives");
		shm.entries.set(nativeRoot, { mode: DIRECTORY_MODE | 0o700, uid: UID });
		shm.entries.set(path.join(nativeRoot, "grammars"), { mode: DIRECTORY_MODE | 0o500, uid: UID });
		try {
			__resetDirsFromEnvForTests();
			const grammarDir = getNativeGrammarsDir();
			expect(grammarDir).toBe(path.join(configRoot, "profiles", "team", "natives", "grammars"));
			expect(path.join(offlineRoot.resolveNativeDirs().nativesDir, "grammars")).toBe(grammarDir);
		} finally {
			restoreDirs();
		}
	});

	it("keeps the executable addon off an XDG cache root on the shared-memory mount", () => {
		delete process.env.OMP_CONFIG_ROOT;
		process.env.OMP_OFFLINE = "1";
		const xdgCache = path.join(SHM_ROOT, "xdg-cache");
		shm.entries.set(path.normalize(path.join(xdgCache, "omp")), { mode: DIRECTORY_MODE | 0o700, uid: UID });
		process.env.XDG_CACHE_HOME = xdgCache;

		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: path.join(privateRoot, "natives"),
			addonCacheDir: path.join(home, ".omp", "natives"),
		});
	});

	it("keeps grammars off an XDG cache when the private root is unavailable", () => {
		delete process.env.OMP_CONFIG_ROOT;
		shm.entries.delete(path.normalize(SHM_ROOT));
		process.env.OMP_OFFLINE = "1";
		const xdgCache = path.join(SHM_ROOT, "xdg-cache");
		shm.entries.set(path.normalize(path.join(xdgCache, "omp")), { mode: DIRECTORY_MODE | 0o700, uid: UID });
		process.env.XDG_CACHE_HOME = xdgCache;

		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: path.join(home, ".omp", "natives"),
			addonCacheDir: path.join(home, ".omp", "natives"),
		});
	});

	it("keeps the addon off shared memory when the symlinked XDG cache has no natives directory yet", () => {
		delete process.env.OMP_CONFIG_ROOT;
		const xdgCache = path.join(configRoot, "xdg-symlink");
		const migratedRoot = path.join(xdgCache, "omp");
		const nativesDir = path.join(migratedRoot, "natives");
		shm.entries.set(path.normalize(migratedRoot), { mode: DIRECTORY_MODE | 0o700, uid: UID });
		process.env.XDG_CACHE_HOME = xdgCache;
		const realpath = fs.realpathSync;
		const paths: { realpathSync(target: fs.PathLike): string } = fs;
		const resolveSymlink = spyOn(paths, "realpathSync").mockImplementation(target => {
			if (target === migratedRoot) return path.resolve(SHM_ROOT, "xdg-cache", "omp");
			if (target === nativesDir || target === path.join(nativesDir, "custom")) {
				throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
			}
			return realpath(target);
		});

		try {
			const addonCacheDir = path.join(home, ".omp", "natives");
			expect(offlineRoot.resolveNativeDirs()).toEqual({ nativesDir, addonCacheDir });

			const override = path.join(nativesDir, "custom");
			process.env.PI_NATIVES_DIR = override;
			expect(offlineRoot.resolveNativeDirs()).toEqual({ nativesDir: override, addonCacheDir });
		} finally {
			resolveSymlink.mockRestore();
		}
	});

	it("rejects a shared-memory config root when no persistent addon path remains", () => {
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = path.resolve(SHM_ROOT, "config");
		expect(() => offlineRoot.resolveNativeDirs()).toThrow("PI_NATIVES_DIR");
	});

	it("checks the final embedded addon even under a persistent override and config root", () => {
		process.env.OMP_OFFLINE = "1";
		const override = path.join(home, "custom");
		process.env.PI_NATIVES_DIR = override;
		const relative = path.join("1.0.0", "embedded-hash", "addon.node");
		const paths: { realpathSync(target: fs.PathLike): string } = fs;
		const linked = new Set([path.join(override, relative)]);
		const resolveSymlink = spyOn(paths, "realpathSync").mockImplementation(target =>
			linked.has(String(target)) ? path.resolve(SHM_ROOT, "addon.node") : String(target),
		);
		try {
			const persistent = path.join(configRoot, "natives");
			expect(offlineRoot.resolveNativeDirs(relative)).toEqual({ nativesDir: override, addonCacheDir: persistent });
			linked.add(path.join(persistent, relative));
			expect(() => offlineRoot.resolveNativeDirs(relative)).toThrow("PI_NATIVES_DIR");
		} finally {
			resolveSymlink.mockRestore();
		}
	});

	it("keeps an executable XDG cache root for the addon", () => {
		delete process.env.OMP_CONFIG_ROOT;
		process.env.OMP_OFFLINE = "1";
		const xdgCache = path.join(configRoot, "xdg-cache");
		shm.entries.set(path.normalize(path.join(xdgCache, "omp")), { mode: DIRECTORY_MODE | 0o700, uid: UID });
		process.env.XDG_CACHE_HOME = xdgCache;

		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: path.join(privateRoot, "natives"),
			addonCacheDir: path.join(xdgCache, "omp", "natives"),
		});
	});

	it("uses a shared-memory PI_NATIVES_DIR for grammars but not for the addon", () => {
		process.env.OMP_OFFLINE = "1";
		const sharedNatives = path.join(SHM_ROOT, "shared-natives");
		process.env.PI_NATIVES_DIR = sharedNatives;

		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: sharedNatives,
			addonCacheDir: path.join(configRoot, "natives"),
		});
	});

	it("falls back when /dev/shm is world-writable without the sticky bit", () => {
		shm.entries.set(path.normalize(SHM_ROOT), { mode: DIRECTORY_MODE | 0o777, uid: 0 });
		process.env.OMP_OFFLINE = "1";

		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: path.join(configRoot, "natives"),
			addonCacheDir: path.join(configRoot, "natives"),
		});
		expect(shm.entries.has(privateRoot)).toBe(false);
	});

	it.each([0o700, 0o755])("leaves another user's shared-memory directory untouched (mode %i)", mode => {
		shm.entries.set(privateRoot, { mode: DIRECTORY_MODE | mode, uid: UID + 1 });
		process.env.OMP_OFFLINE = "1";

		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: path.join(configRoot, "natives"),
			addonCacheDir: path.join(configRoot, "natives"),
		});
		expect(shm.entries.get(privateRoot)).toEqual({ mode: DIRECTORY_MODE | mode, uid: UID + 1 });
	});

	it("keeps the persistent root on non-Linux platforms", () => {
		shm.platform = "darwin";
		process.env.OMP_OFFLINE = "1";

		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: path.join(configRoot, "natives"),
			addonCacheDir: path.join(configRoot, "natives"),
		});
		expect(shm.entries.has(privateRoot)).toBe(false);
	});

	it("keeps the persistent root when OMP_OFFLINE is unset", () => {
		expect(offlineRoot.resolveNativeDirs()).toEqual({
			nativesDir: path.join(configRoot, "natives"),
			addonCacheDir: path.join(configRoot, "natives"),
		});
		expect(shm.entries.has(privateRoot)).toBe(false);
	});
});
