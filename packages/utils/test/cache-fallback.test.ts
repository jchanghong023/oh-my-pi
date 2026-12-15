import { expect, it, spyOn } from "bun:test";
import { withCacheFallback, withCacheFallbackSync, selectedCachePath } from "../src/cache-fallback";
import * as dirs from "../src/dirs";
import * as logger from "../src/logger";

it("changes the active cache only after closing the old handle and successfully opening the replacement", () => {
	const path = spyOn(dirs, "intranetFallbackPath").mockReturnValue("personal");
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
		path.mockRestore();
	}
});

it("reports an unavailable pair of cache paths once without logging paths or swallowing errors", async () => {
	const path = spyOn(dirs, "intranetFallbackPath").mockReturnValue("personal");
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	const calls: string[] = [];
	try {
		for (let i = 0; i < 2; i++) {
			await expect(
				withCacheFallback("primary", async file => {
					calls.push(file);
					throw Object.assign(new Error("private detail"), { code: "ENOSPC" });
				}),
			).rejects.toThrow("共享内存与个人缓存均不可用");
		}
		expect(calls).toEqual(["primary", "personal", "primary", "personal"]);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("private detail");
	} finally {
		path.mockRestore();
		warn.mockRestore();
	}
});

it("retains the active database when many individual files fall back", () => {
	const path = spyOn(dirs, "intranetFallbackPath").mockImplementation(file => "personal/" + file);
	try {
		const full = Object.assign(new Error(), { code: "ENOSPC" });
		const write = (file: string) => {
			if (!file.startsWith("personal/")) throw full;
		};
		withCacheFallbackSync("stats.db", write);
		for (let i = 0; i < 1025; i++) withCacheFallbackSync("item-" + i, write);
		expect(selectedCachePath("stats.db")).toBe("personal/stats.db");
	} finally {
		path.mockRestore();
	}
});
