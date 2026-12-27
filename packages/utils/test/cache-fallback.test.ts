import { expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { findReadyCachePath, selectedCachePath, withCacheFallback, withCacheFallbackSync } from "../src/cache-fallback";
import * as dirs from "../src/dirs";
import * as logger from "../src/logger";
import { mockSharedMemory, SHM_ROOT } from "./helpers/offline-cache";

it("changes the active cache only after closing the old handle and successfully opening the replacement", () => {
	const redirect = spyOn(dirs, "intranetFallbackPath").mockReturnValue("personal");
	const calls: string[] = [];
	try {
		const open = (file: string) => {
			calls.push(file);
			if (file === "shared") throw Object.assign(new Error(), { code: "SQLITE_FULL" });
			return 1;
		};
		expect(withCacheFallbackSync("shared", open, () => calls.push("release"))).toBe(1);
		expect(selectedCachePath("shared")).toBe("personal");
		expect(withCacheFallbackSync("shared", open)).toBe(1);
		expect(calls).toEqual(["shared", "release", "personal", "personal"]);
		for (const code of [
			"SQLITE_CORRUPT",
			"SQLITE_BUSY",
			"SQLITE_IOERR_CORRUPTFS",
			"SQLITE_CONSTRAINT",
			"SQLITE_LOCKED",
		]) {
			const operation = () => {
				throw Object.assign(new Error(code), { code });
			};
			expect(() => withCacheFallbackSync("other", operation, () => calls.push("release"))).toThrow(code);
		}
		expect(calls).toHaveLength(4);
	} finally {
		redirect.mockRestore();
	}
});

it("notifies once without private details when the first usable path or both writes fail", async () => {
	const restoreDirs = dirs.__saveDirsForTests();
	const shm = mockSharedMemory();
	const notify = spyOn(logger, "notifyStorageWarning").mockImplementation(() => true);
	const calls: string[] = [];
	const fail = async (file: string) => {
		calls.push(file);
		throw Object.assign(new Error("private detail"), { code: "ENOSPC" });
	};
	try {
		shm.entries.delete(SHM_ROOT);
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = path.join(os.tmpdir(), "omp-cache-notice");
		dirs.__resetDirsFromEnvForTests();
		const persistent = dirs.getTaskAgentsCachePath();
		await expect(withCacheFallback(persistent, fail)).rejects.toThrow("共享内存与个人缓存均不可用");

		const redirect = spyOn(dirs, "intranetFallbackPath").mockReturnValue(persistent);
		try {
			await expect(withCacheFallback("primary", fail)).rejects.toThrow("共享内存与个人缓存均不可用");
		} finally {
			redirect.mockRestore();
		}
		expect(calls).toEqual([persistent, "primary", persistent]);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(notify.mock.calls)).not.toContain("private detail");
	} finally {
		notify.mockRestore();
		shm.restore();
		restoreDirs();
	}
});

it("finds a ready personal cache on storage failure but surfaces a corrupt shared cache", async () => {
	const primary = "shared/ready-cache";
	const fallback = "personal/ready-cache";
	const redirect = spyOn(dirs, "intranetFallbackPath").mockImplementation(file =>
		file === primary ? fallback : undefined,
	);
	const probe = (error: Error) => async (file: string) => {
		if (file === primary) throw error;
		return file === fallback;
	};
	try {
		await expect(
			findReadyCachePath(primary, probe(Object.assign(new Error("shared cache unavailable"), { code: "EIO" }))),
		).resolves.toBe(fallback);
		const corrupt = Object.assign(new Error("malformed cache"), { code: "SQLITE_CORRUPT" });
		await expect(findReadyCachePath(primary, probe(corrupt))).rejects.toBe(corrupt);
	} finally {
		redirect.mockRestore();
	}
});

it("retains the active database when many individual files fall back", () => {
	const redirect = spyOn(dirs, "intranetFallbackPath").mockImplementation(file => "personal/" + file);
	try {
		const full = Object.assign(new Error(), { code: "ENOSPC" });
		const write = (file: string) => {
			if (!file.startsWith("personal/")) throw full;
		};
		withCacheFallbackSync("stats.db", write);
		for (let i = 0; i < 1025; i++) withCacheFallbackSync("item-" + i, write);
		expect(selectedCachePath("stats.db")).toBe("personal/stats.db");
	} finally {
		redirect.mockRestore();
	}
});
