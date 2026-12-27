import { Database } from "bun:sqlite";
import { expect, it, vi } from "bun:test";
import type { JudgmentRequest } from "@oh-my-pi/pi-ai";
import { tokenUsage } from "@oh-my-pi/pi-ai/judgment/types";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { JudgmentCache } from "../src/judgment/cache";
import { StartupCache } from "../src/modes/interactive/startup-cache";
import { DerivedCache } from "../src/utils/derived-cache";

it("opens a persistent composer cache when the primary directory cannot be created", async () => {
	await using dir = await TempDir.create();
	await Bun.write(dir.join("blocked"), "file");
	const primary = dir.join("blocked", "composer.db");
	const fallback = dir.join("agent", "cache", "composer.db");
	const redirect = vi
		.spyOn(dirs, "intranetFallbackPath")
		.mockImplementation(file => (file === primary ? fallback : undefined));
	try {
		const cache = StartupCache.open(primary);
		cache.writeAppearance("/project", "light");
		cache.close();
		const reopened = StartupCache.open(fallback);
		expect(reopened.read("/project").appearance).toBe("light");
		reopened.close();
	} finally {
		redirect.mockRestore();
	}
});

it("retries a safe cache write on the persistent store when the active store becomes read-only", () => {
	using dir = TempDir.createSync();
	const primary = dir.join("shared.db");
	const fallback = dir.join("personal.db");
	const redirect = vi
		.spyOn(dirs, "intranetFallbackPath")
		.mockImplementation(file => (file === primary ? fallback : undefined));
	try {
		const cache = new DerivedCache(primary, file => {
			const db = new Database(file);
			db.run("CREATE TABLE IF NOT EXISTS artifacts (name TEXT NOT NULL)");
			return db;
		});
		try {
			cache.run(db => db.run("INSERT INTO artifacts VALUES (?)", ["shared entry"]));
			cache.run(db => db.run("PRAGMA query_only = ON"));
			cache.run(db => db.run("INSERT INTO artifacts VALUES (?)", ["personal entry"]));
			expect(cache.run(db => db.query("SELECT name FROM artifacts").all())).toEqual([{ name: "personal entry" }]);
		} finally {
			cache.close();
		}
	} finally {
		redirect.mockRestore();
	}
});

it("switches a live judgment cache without duplicating billed usage after a commit", () => {
	using dir = TempDir.createSync();
	const primary = dir.join("primary.db");
	const fallback = dir.join("fallback.db");
	const request: JudgmentRequest = { state: "text", questions: { a: { type: "noul", instructions: "A?" } } };
	const result = {
		api: "typesafe",
		provider: "p",
		model: "m",
		answers: { a: { type: "noul" as const, noul: 0.7 } },
		usage: tokenUsage(10, 1),
	};
	const cache = JudgmentCache.open(primary);
	const cached = cache.lookup("m", request);
	const redirect = vi
		.spyOn(dirs, "intranetFallbackPath")
		.mockImplementation(file => (file === primary ? fallback : undefined));
	const run = Database.prototype.run;
	// The first PRAGMA installs the write timeout; the second restores it after COMMIT.
	const fault = vi
		.spyOn(Database.prototype, "run")
		.mockImplementationOnce(run)
		.mockImplementationOnce(() => {
			throw Object.assign(new Error("full"), { code: "SQLITE_FULL" });
		});
	try {
		cache.record("m", cached, request.questions, result);
		expect(cache.lookup("m", request).answers).toEqual({});
		cache.record("m", cached, request.questions, result);
		expect(cache.lookup("m", request).answers).toEqual(result.answers);
	} finally {
		fault.mockRestore();
		redirect.mockRestore();
		cache.close();
	}
	for (const file of [primary, fallback]) {
		using db = new Database(file, { readonly: true });
		expect(db.query("SELECT count(*) AS n FROM judgment_usage").get()).toEqual({ n: 1 });
	}
});
