import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { preferredStatsDbPath, statsDbPathsForCleanup } from "../src/db-paths";

const scope = "a".repeat(64);
const scoped = `stats-${scope}.db`;

function sharedProfile(temp: TempDir) {
	const mount = temp.join("shm");
	const root = path.join(mount, "omp-user");
	const shared = path.join(root, "profiles", "red");
	const config = temp.join("config", "profiles", "red");
	const persistent = temp.join("xdg-data", "omp", "profiles", "red", "stats.db");
	fs.mkdirSync(shared, { recursive: true });
	vi.spyOn(dirs, "getActiveProfile").mockReturnValue("red");
	vi.spyOn(dirs, "getConfigRootDir").mockReturnValue(config);
	vi.spyOn(dirs, "getAutoQaDbPath").mockReturnValue(path.join(path.dirname(persistent), "autoqa.db"));
	vi.spyOn(dirs, "getStatsStorageScope").mockReturnValue(scope);
	vi.spyOn(dirs, "resolveLinuxPrivateCacheRoot").mockReturnValue(root);

	// The sandbox supplies real entry types; only the Linux mount's owner and modes are simulated.
	const lstat = fs.lstatSync;
	vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof lstat>) => {
		const [target] = args;
		const stat = lstat(...args);
		if (stat && typeof target === "string" && (target === mount || target.startsWith(mount + path.sep))) {
			Object.assign(stat, {
				uid: target === mount ? 0 : process.geteuid?.(),
				mode: (Number(stat.mode) & ~0o7777) | (target === mount ? 0o1777 : stat.isDirectory() ? 0o700 : 0o600),
			});
		}
		return stat;
	}) as typeof lstat);

	return { shared, root, config, persistent };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("intranet database paths", () => {
	it("does not open a shared database whose WAL is not a regular file", () => {
		using temp = TempDir.createSync("omp-stats-wal-");
		const { shared, config } = sharedProfile(temp);
		const persistent = path.join(config, "stats.db");
		const database = path.join(shared, scoped);
		vi.spyOn(dirs, "getStatsDbPath").mockReturnValue(path.join(shared, "stats.db"));
		vi.spyOn(dirs, "intranetFallbackPath").mockReturnValue(persistent);
		fs.writeFileSync(database, "existing scoped database");
		expect(preferredStatsDbPath()).toBe(database);
		fs.mkdirSync(`${database}-wal`);

		expect(preferredStatsDbPath()).toBe(persistent);
	});

	it("reconciles only the current scope in shared memory after returning to ordinary mode", () => {
		using temp = TempDir.createSync("omp-stats-cleanup-");
		const { shared, root, config, persistent } = sharedProfile(temp);
		vi.spyOn(dirs, "getStatsDbPath").mockReturnValue(persistent);
		vi.spyOn(dirs, "intranetFallbackPath").mockReturnValue(undefined);
		const database = path.join(shared, scoped);
		const sibling = path.join(root, "profiles", "blue", scoped);
		for (const file of [database, path.join(shared, "stats.db"), path.join(shared, "stats-foreign.db")]) {
			fs.writeFileSync(file, "existing database");
		}
		fs.mkdirSync(path.dirname(sibling));
		fs.writeFileSync(sibling, "existing database");

		expect(statsDbPathsForCleanup()).toEqual(
			new Set([persistent, path.join(config, "stats.db"), path.join(config, scoped), database]),
		);
	});
});
