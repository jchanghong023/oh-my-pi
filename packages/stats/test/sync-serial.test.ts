import { afterEach, describe, expect, it, vi } from "bun:test";
import { promises as nodeFs } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { refreshRollups, smokeTestSyncWorker, syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, currentDb, initDb, readDailyActivity, StatsStorageError } from "@oh-my-pi/omp-stats/db";
import * as dbPaths from "@oh-my-pi/omp-stats/db-paths";
import { StatsLive } from "@oh-my-pi/omp-stats/live";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import * as parser from "../src/parser";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const sandbox = installStatsTestIsolation("pi-stats-sync-serial-");

afterEach(() => {
	vi.restoreAllMocks();
});

/** Writes one assistant turn to `<sessions>/--tmp--sync-serial/session.jsonl` and returns its folder. */
async function writeSessionFile(includeCost = true): Promise<string> {
	const folder = path.join(dirs.getSessionsDir(), "--tmp--sync-serial");
	const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 };
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.4",
		usage: includeCost ? { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } : usage,
		stopReason: "stop",
		timestamp: Date.now(),
		duration: 10,
		ttft: 5,
	};
	const entry = { type: "message", id: "assistant-1", parentId: null, timestamp: new Date().toISOString(), message };
	await Bun.write(path.join(folder, "session.jsonl"), `${JSON.stringify(entry)}\n`);
	return folder;
}

describe("stats sync serial mode", () => {
	it("honors workers: 1 without spawning a worker, pricing legacy usage without a cost breakdown", async () => {
		await writeSessionFile(false);
		const workerSpy = vi.spyOn(globalThis, "Worker");

		expect(await syncAllSessions({ workers: 1 })).toEqual({ processed: 1, files: 1 });
		const overall = getOverallStats();
		expect(overall.totalRequests).toBe(1);
		expect(overall.totalCost).toBeGreaterThan(0);
		expect(workerSpy).not.toHaveBeenCalled();
	});

	it("stays off workers on macOS: serial parser by default, smoke test skips its worker spawn", async () => {
		await writeSessionFile();
		vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
		const workerSpy = vi.spyOn(globalThis, "Worker").mockImplementation(() => {
			throw new Error("worker should not be created on darwin");
		});

		expect((await syncAllSessions()).files).toBe(1);
		expect(getOverallStats().totalRequests).toBe(1);
		// Keeps omp --smoke-test off the macOS abort surface.
		await expect(smokeTestSyncWorker()).resolves.toBeUndefined();
		expect(workerSpy).not.toHaveBeenCalled();
	});

	it("skips gc compress scratch copies but keeps transcripts in other dot directories", async () => {
		const folder = await writeSessionFile();
		const session = path.join(folder, "session.jsonl");
		await fs.mkdir(path.join(folder, ".omp-gc-compress-a1b2c3"));
		await fs.mkdir(path.join(folder, "session", ".runs"), { recursive: true });
		await fs.copyFile(session, path.join(folder, ".omp-gc-compress-a1b2c3", "session.jsonl"));
		await fs.copyFile(session, path.join(folder, "session", ".runs", "child.jsonl"));

		expect((await syncAllSessions({ workers: 1 })).files).toBe(2);
	});

	it("skips `local/` artifact checkouts and their symlink loops while keeping the real transcript", async () => {
		const folder = await writeSessionFile();
		const session = path.join(folder, "session.jsonl");
		// A `local://` artifact checkout: a pnpm-style symlinked directory tree whose
		// links loop back on themselves (#22253). A full scan must neither enter it nor
		// count the transcript copy staged inside it.
		const artifact = path.join(folder, "local", "checkout");
		await fs.mkdir(path.join(artifact, "packages", "pkg"), { recursive: true });
		await fs.copyFile(session, path.join(artifact, "packages", "pkg", "session.jsonl"));
		// A loop outside `local/` too, so the walk itself must not follow links.
		await fs.symlink(folder, path.join(folder, "loop"), "junction");
		await fs.mkdir(path.join(folder, "node_modules", "dep"), { recursive: true });
		await fs.copyFile(session, path.join(folder, "node_modules", "dep", "session.jsonl"));

		expect(await syncAllSessions({ workers: 1 })).toEqual({ processed: 1, files: 1 });
		expect(getOverallStats().totalRequests).toBe(1);
	});

	it("spawns no worker for unchanged transcripts or a few already-tracked ones", async () => {
		const session = path.join(await writeSessionFile(), "session.jsonl");
		await syncAllSessions({ workers: 1 });
		vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const workerSpy = vi.spyOn(globalThis, "Worker");

		expect(await syncAllSessions({ workers: 2 })).toEqual({ processed: 0, files: 0 });
		await fs.appendFile(session, "\n");
		await syncAllSessions({ files: [session] });
		expect(workerSpy).not.toHaveBeenCalled();
	});

	it("spawns a worker pool when callers explicitly request workers: 2 with a single file", async () => {
		await writeSessionFile();
		const workerProbe = new Error("worker probe");
		const workerSpy = vi.spyOn(globalThis, "Worker").mockImplementation(() => {
			throw workerProbe;
		});

		await expect(syncAllSessions({ workers: 2 })).rejects.toBe(workerProbe);
		expect(workerSpy).toHaveBeenCalled();
	});
});

it("does not count another config root's requests in the same intranet profile", async () => {
	const temp = sandbox.current()!;
	const shared = temp.join("shared");
	const legacy = path.join(shared, "stats.db");
	vi.spyOn(dirs, "getStatsDbPath").mockReturnValue(legacy);
	vi.spyOn(dirs, "intranetFallbackPath").mockImplementation(file => {
		if (path.dirname(file) === shared) return path.join(dirs.getConfigRootDir(), path.basename(file));
	});
	const config = vi.spyOn(dirs, "getConfigRootDir").mockReturnValue(temp.join("first"));
	const sessions = vi.spyOn(dirs, "getSessionsDir").mockReturnValue(temp.join("first", "sessions"));

	await writeSessionFile();
	await syncAllSessions({ workers: 1 });
	expect(getOverallStats().totalRequests).toBe(1);
	closeDb();

	config.mockReturnValue(temp.join("second"));
	sessions.mockReturnValue(temp.join("second", "sessions"));
	await syncAllSessions({ workers: 1 });
	expect(getOverallStats().totalRequests).toBe(0);
});

describe("stats storage fallback", () => {
	function mockFallback() {
		const primary = sandbox.current()!.join("shared", "stats.db");
		vi.spyOn(dbPaths, "preferredStatsDbPath").mockReturnValue(primary);
		const fallback = sandbox.current()!.join("persistent", "stats.db");
		vi.spyOn(dirs, "intranetFallbackPath").mockImplementation(file => (file === primary ? fallback : undefined));
		return { primary, fallback };
	}

	it("reconciles a reopened scoped cache without dropping retained fork usage", async () => {
		const primary = sandbox.current()!.join("shared", dbPaths.scopedFilename());
		vi.spyOn(dbPaths, "preferredStatsDbPath").mockReturnValue(primary);
		const folder = await writeSessionFile(false);
		const original = path.join(folder, "session.jsonl");
		const fork = path.join(folder, "fork.jsonl");
		async function reopenedStats() {
			await syncAllSessions({ workers: 1 });
			await refreshRollups();
			const stats = getOverallStats();
			closeDb();
			return stats;
		}
		await syncAllSessions({ workers: 1 });
		await fs.copyFile(original, fork);
		expect((await reopenedStats()).totalRequests).toBe(1);
		await fs.unlink(original);
		vi.spyOn(parser, "listAllSessionFiles").mockResolvedValueOnce([]);
		expect((await reopenedStats()).totalRequests).toBe(0);
		expect((await reopenedStats()).totalRequests).toBe(1);
		await fs.unlink(fork);
		expect(await reopenedStats()).toMatchObject({ totalRequests: 0, totalCost: 0 });
	});

	it("redacts destination lock failures both during fallback and on subsequent syncs", async () => {
		const { primary, fallback } = mockFallback();
		await fs.mkdir(primary, { recursive: true });
		const mkdir = nodeFs.mkdir;
		vi.spyOn(nodeFs, "mkdir").mockImplementation((async (dir, options) => {
			if (dir === path.dirname(fallback)) {
				throw new Error(`Failed to acquire native file lock for ${fallback}.sync.lock (os error 13)`);
			}
			return mkdir(dir, options);
		}) as typeof nodeFs.mkdir);
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(syncAllSessions({ workers: 1 })).rejects.toThrow(
				/^OMP 共享内存与个人缓存均不可用，统计同步失败$/,
			);
		}
	});

	it("redacts a persistent lock failure after rejecting an unsafe shared WAL", async () => {
		const temp = sandbox.current()!;
		const base = temp.join("shared", "stats.db");
		const config = temp.join("config");
		const fallback = path.join(config, "stats.db");
		vi.spyOn(dirs, "getConfigRootDir").mockReturnValue(config);
		vi.spyOn(dirs, "getStatsDbPath").mockReturnValue(base);
		vi.spyOn(dirs, "intranetFallbackPath").mockImplementation(file => (file === base ? fallback : undefined));
		await fs.mkdir(temp.join("shared", `${dbPaths.scopedFilename()}-wal`), { recursive: true });
		expect((await initDb()).filename).toBe(fallback);
		const mkdir = nodeFs.mkdir;
		vi.spyOn(nodeFs, "mkdir").mockImplementation((async (dir, options) => {
			if (dir === config) throw Object.assign(new Error(`cannot write ${config}`), { code: "EACCES" });
			return mkdir(dir, options);
		}) as typeof nodeFs.mkdir);
		await expect(syncAllSessions({ workers: 1 })).rejects.toThrow(StatsStorageError);
	});

	it.each(["read-only", "unopenable"])("does not loop live sync on a %s fallback", async failure => {
		const { primary, fallback } = mockFallback();
		await fs.mkdir(primary, { recursive: true });
		await writeSessionFile();
		if (failure === "unopenable") await fs.mkdir(fallback, { recursive: true });
		else {
			const database = await initDb();
			expect(database.filename).toBe(fallback);
			database.run("PRAGMA query_only = ON");
		}
		vi.useFakeTimers();
		const live = new StatsLive();
		const requests = vi.spyOn(live, "requestSync");
		const failed = Promise.withResolvers<void>();
		live.subscribe(status => {
			if (status.sync.phase === "error") failed.resolve();
		});
		try {
			live.start();
			await failed.promise;
			expect(live.status().sync.error).toBe("OMP 共享内存与个人缓存均不可用，统计同步失败");
			vi.advanceTimersByTime(30_000);
			expect(requests).toHaveBeenCalledTimes(1);
		} finally {
			live.stop();
			vi.useRealTimers();
		}
	});

	it("reads rebuilt activity from the persistent DB even after closing the writer", async () => {
		const { primary, fallback } = mockFallback();
		await fs.mkdir(primary, { recursive: true });
		await writeSessionFile();
		await syncAllSessions({ workers: 1 });
		expect(currentDb()?.filename).toBe(fallback);
		expect(readDailyActivity()?.reduce((sum, point) => sum + point.requests, 0)).toBe(1);

		closeDb();
		expect(readDailyActivity()?.reduce((sum, point) => sum + point.requests, 0)).toBe(1);
	});

	it.skipIf(process.platform !== "linux")("falls back when the SHM sync lock itself cannot be opened", async () => {
		const { primary, fallback } = mockFallback();
		await fs.mkdir(primary + ".sync.lock", { recursive: true });
		await writeSessionFile();
		await syncAllSessions({ workers: 1 });
		expect(currentDb()?.filename).toBe(fallback);
		expect(getOverallStats().totalRequests).toBe(1);
	});

	it.each(["sync", "rollup"])("rebuilds from transcripts exactly once on a read-only %s", async stage => {
		const { fallback } = mockFallback();
		await writeSessionFile();
		const initial = await initDb();
		if (stage === "rollup") {
			await syncAllSessions({ workers: 1 });
			const mkdir = nodeFs.mkdir;
			vi.spyOn(nodeFs, "mkdir").mockImplementation((async (dir, options) => {
				if (dir === path.dirname(initial.filename)) {
					throw Object.assign(new Error("old sync lock path is unavailable"), { code: "EROFS" });
				}
				return mkdir(dir, options);
			}) as typeof nodeFs.mkdir);
		}
		initial.run("PRAGMA query_only = ON");
		if (stage === "rollup") await refreshRollups();
		else await syncAllSessions({ workers: 1 });
		expect(currentDb()?.filename).toBe(fallback);
		expect(getOverallStats().totalRequests).toBe(1);
		expect((await syncAllSessions({ workers: 1 })).processed).toBe(0);
	});

	it("waits for in-process ingestion to finish before switching connections for a rollup", async () => {
		const { fallback } = mockFallback();
		const session = path.join(await writeSessionFile(), "session.jsonl");
		await syncAllSessions({ workers: 1 });
		const initial = currentDb()!;
		await fs.appendFile(session, "\n");

		const blocked = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const parse = parser.parseSessionFile;
		let paused = false;
		vi.spyOn(parser, "parseSessionFile").mockImplementation(async (...args) => {
			if (!paused) {
				paused = true;
				blocked.resolve();
				await resume.promise;
			}
			return parse(...args);
		});

		const syncing = syncAllSessions({ workers: 1, files: [session] });
		await blocked.promise;
		initial.run("PRAGMA query_only = ON");
		const recovering = refreshRollups();
		initial.run("PRAGMA query_only = OFF");
		try {
			await Promise.resolve();
			expect(currentDb()).toBe(initial);
		} finally {
			resume.resolve();
			await Promise.all([syncing, recovering]);
		}
		expect(currentDb()?.filename).toBe(fallback);
		expect(getOverallStats().totalRequests).toBe(1);
		expect((await syncAllSessions({ workers: 1 })).processed).toBe(0);
	});

	it("reports failure if neither destination can be opened", async () => {
		const { primary, fallback } = mockFallback();
		await fs.mkdir(primary, { recursive: true });
		await fs.mkdir(fallback, { recursive: true });
		await expect(initDb()).rejects.toThrow(StatsStorageError);
		expect(currentDb()).toBeNull();
	});

	it("does not report a malformed fallback as unavailable storage", async () => {
		const { primary, fallback } = mockFallback();
		await fs.mkdir(primary, { recursive: true });
		await Bun.write(fallback, "not a SQLite database");
		await expect(initDb()).rejects.toMatchObject({ code: "SQLITE_NOTADB" });
		expect(currentDb()).toBeNull();
	});

	it("does not replace a malformed database with a fresh fallback", async () => {
		const { primary, fallback } = mockFallback();
		await Bun.write(primary, "not a SQLite database");
		await expect(initDb()).rejects.toThrow();
		expect(currentDb()).toBeNull();
		expect(await Bun.file(fallback).exists()).toBe(false);
	});
});
