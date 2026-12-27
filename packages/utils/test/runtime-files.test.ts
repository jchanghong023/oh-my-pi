import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import * as dirs from "../src/dirs";
import type { LogLevel, RuntimeLogRecord } from "../src/logger";
import { RuntimeLogFiles } from "../src/logger/runtime-files";

const MiB = 1024 * 1024;
const source = { offline: false };
const levels = ["debug", "info", "warn", "error"] as const;
const services = ["omp", "daemon"] as const;

function record(level: LogLevel, message: string, pid = 123, timestamp = "2026-12-17T04:00:00"): RuntimeLogRecord {
	return { level, line: JSON.stringify({ level, message, pid, timestamp }) };
}

function sized(level: LogLevel, bytes: number, marker: string): RuntimeLogRecord {
	const head = record(level, marker);
	return record(level, marker + "x".repeat(bytes - 1 - Buffer.byteLength(head.line)));
}

function storageError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(code), { code });
}

interface StoredRecord {
	message: string;
	pid: number;
	timestamp: string;
	level: LogLevel;
	sessionId?: string;
	truncated?: boolean;
}

function readRecords(file: string): Promise<StoredRecord[]> {
	return fs.readFile(file, "utf8").then(text =>
		text
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line)),
	);
}

describe("runtime log files", () => {
	let root: string;
	let directory: string;
	let file: string;
	let files: RuntimeLogFiles;
	let failures: number;
	let resolver: Mock<typeof dirs.runtimeLogPaths>;
	const onFailure = () => {
		failures++;
	};

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-files-"));
		directory = path.join(root, "logs");
		file = path.join(directory, "info_omp.log");
		files = new RuntimeLogFiles();
		failures = 0;
		resolver = spyOn(dirs, "runtimeLogPaths").mockImplementation(async () => ({ directory }));
	});

	afterEach(async () => {
		resolver.mockRestore();
		await fs.rm(root, { recursive: true, force: true });
	});

	it("leaves an exactly-full file alone and repeatedly keeps the newest complete records", async () => {
		const logs = ["one", "two", "three", "four"].map(marker => sized("info", 10 * MiB, marker));
		files.write(source, "omp", logs.slice(0, 2), onFailure);
		await files.drain();
		expect((await fs.stat(file)).size).toBe(20 * MiB);
		expect((await readRecords(file)).map(log => log.message.slice(0, 3))).toEqual(["one", "two"]);
		for (const log of logs.slice(2)) {
			files.write(source, "omp", [log], onFailure);
			await files.drain();
		}
		expect((await fs.stat(file)).size).toBe(20 * MiB);
		expect((await readRecords(file)).map(log => log.message.slice(0, 5))).toEqual(["three", "fourx"]);
		expect(await fs.readdir(directory)).toEqual(["info_omp.log"]);
		expect(failures).toBe(0);
	});

	it("counts complete records that fit in the batch before retaining the rotation tail", async () => {
		const fits = sized("info", MiB, "fits");
		const overflow = record("info", "overflow");
		const old = sized("info", 10 * MiB, "old");
		const stays = sized("info", 9 * MiB, "stays");
		await fs.mkdir(directory);
		await Bun.write(file, `${old.line}\n${stays.line}\n`);
		files.write(source, "omp", [fits, overflow], onFailure);
		await files.drain();
		expect((await fs.stat(file)).size).toBe(10 * MiB + Buffer.byteLength(overflow.line) + 1);
		expect((await readRecords(file)).map(log => log.message.slice(0, 8).replace(/x+$/, ""))).toEqual([
			"stays",
			"fits",
			"overflow",
		]);
		expect(failures).toBe(0);
	});

	it("reclaims a dead local owner's abandoned rotation without removing current logs or an active rotation", async () => {
		const dead = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore" });
		await dead.exited;
		const host = Bun.hash(os.hostname()).toString(16);
		const temp = (owner: number) => `${file}.rotate-${host}-${owner}-${crypto.randomUUID()}.tmp`;
		const abandoned = temp(dead.pid);
		const active = temp(process.pid);
		const unowned = `${file}.${crypto.randomUUID()}.tmp`;
		await Promise.all([abandoned, active, unowned].map(candidate => Bun.write(candidate, "scratch")));
		files.write(source, "omp", [record("info", "diagnostic")], onFailure);
		await files.drain();
		expect((await fs.readdir(directory)).sort()).toEqual(
			[file, active, unowned].map(candidate => path.basename(candidate)).sort(),
		);
		expect((await readRecords(file)).map(log => log.message)).toEqual(["diagnostic"]);
	});

	it("compacts when just one byte over, dropping the first line when the tail starts inside Chinese text", async () => {
		const incoming = record("info", "new");
		const newest = record("info", "完整");
		const newestBytes = Buffer.byteLength(newest.line) + 1;
		const incomingBytes = Buffer.byteLength(incoming.line) + 1;
		const desired = 20 * MiB - incomingBytes + 1;
		const head = record("info", "");
		const messageStart = head.line.indexOf('"message":"') + '"message":"'.length;
		const firstBytes = desired - 10 * MiB - messageStart - 1;
		const prefix = sized("info", firstBytes, "first");
		// Start the size-limited suffix on the second byte of 中 in the next line.
		const middle = sized("info", desired - firstBytes - newestBytes, "中文");
		await fs.mkdir(directory);
		await fs.writeFile(file, `${prefix.line}\n${middle.line}\n${newest.line}\n`);
		files.write(source, "omp", [incoming], onFailure);
		await files.drain();
		expect((await readRecords(file)).map(log => log.message)).toEqual(["完整", "new"]);
		expect((await fs.stat(file)).size).toBe(newestBytes + incomingBytes);
	});

	it("writes an oversized event as one marked JSON record without splitting a surrogate pair", async () => {
		const message = "x".repeat(64 * 1024 - 1) + "\u{20000}" + "中".repeat(4 * MiB);
		const line = JSON.stringify({ level: "info", message, pid: 42, timestamp: "yesterday", sessionId: "abc" });
		files.write(source, "omp", [{ level: "info", line }, record("info", "next")], onFailure);
		await files.drain();
		const [truncated, next] = await readRecords(file);
		expect(truncated).toEqual({
			level: "info",
			pid: 42,
			timestamp: "yesterday",
			sessionId: "abc",
			message: "x".repeat(64 * 1024 - 1),
			truncated: true,
		});
		expect(next?.message).toBe("next");
	});

	it("finishes repeated short appends and repairs a partial final record left by a crash", async () => {
		await fs.mkdir(directory);
		await fs.writeFile(file, `${record("info", "prior").line}\n{"lost":`);
		const open = fs.open.bind(fs);
		const hook = spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
			const handle = await open(target, flags, mode);
			const write = handle.write.bind(handle);
			handle.write = ((buffer: Buffer, offset: number, length: number, position: number) =>
				write(buffer, offset, Math.min(length, 7), position)) as typeof handle.write;
			return handle;
		});
		try {
			files.write(source, "omp", [record("info", "短写"), record("info", "after")], onFailure);
			await files.drain();
			expect((await readRecords(file)).map(log => log.message)).toEqual(["prior", "短写", "after"]);
			expect(failures).toBe(0);
		} finally {
			hook.mockRestore();
		}
	});

	it("falls back after a zero-progress short append without replaying committed lines", async () => {
		const fallback = path.join(root, "fallback");
		resolver.mockImplementation(async () => ({ directory, fallback }));
		const committed = record("info", "primary");
		const unfinished = record("info", "unfinished");
		const bytes = Buffer.byteLength(committed.line) + 4;
		const open = fs.open.bind(fs);
		const hook = spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
			const handle = await open(target, flags, mode);
			if (target !== file) return handle;
			const write = handle.write.bind(handle);
			handle.write = (async (buffer: Buffer, offset: number, length: number, position: number) =>
				offset === 0
					? write(buffer, offset, Math.min(length, bytes), position)
					: { bytesWritten: 0, buffer }) as typeof handle.write;
			return handle;
		});
		try {
			files.write({ offline: true }, "omp", [committed, unfinished], onFailure);
			await files.drain();
			files.write({ offline: true }, "omp", [record("info", "later")], onFailure);
			await files.drain();
			expect(await fs.readFile(file, "utf8")).toBe(`${committed.line}\n`);
			expect((await readRecords(path.join(fallback, "info_omp.log"))).map(log => log.message)).toEqual([
				"unfinished",
				"later",
			]);
			expect(failures).toBe(0);
		} finally {
			hook.mockRestore();
		}
	});

	it("keeps logs out of another profile after failover", async () => {
		const persistent = path.join(root, "profiles", "red", "logs");
		const healthy = path.join(root, "shm", "profiles", "blue", "logs");
		await fs.writeFile(directory, "red shared memory destination is unavailable");
		resolver.mockImplementation(async ({ profile }) =>
			profile === "red" ? { directory, fallback: persistent } : { directory: healthy },
		);
		const red = { offline: true, profile: "red" };
		const blue = { offline: true, profile: "blue" };
		files.write(red, "omp", [record("warn", "red first")], onFailure);
		await files.drain();
		files.write(blue, "omp", [record("warn", "blue")], onFailure);
		files.write(red, "omp", [record("warn", "red next")], onFailure);
		await files.drain();

		expect((await readRecords(path.join(persistent, "warn_omp.log"))).map(log => log.message)).toEqual([
			"red first",
			"red next",
		]);
		expect((await readRecords(path.join(healthy, "warn_omp.log"))).map(log => log.message)).toEqual(["blue"]);
		expect(failures).toBe(0);
	});

	it("preserves the original when the compaction temp write fails", async () => {
		const existing = sized("info", 10 * MiB, "existing");
		files.write(source, "omp", [existing, existing], onFailure);
		await files.drain();
		const before = await fs.readFile(file);
		const open = fs.open.bind(fs);
		const hook = spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
			const handle = await open(target, flags, mode);
			if (String(target).endsWith(".tmp")) {
				const write = handle.write.bind(handle);
				handle.write = ((buffer: Buffer, offset: number, _length: number, position: number) => {
					if (offset > 0) throw storageError("ENOSPC");
					return write(buffer, offset, 13, position);
				}) as typeof handle.write;
			}
			return handle;
		});
		try {
			files.write(source, "omp", [record("info", "not committed")], onFailure);
			await files.drain();
			expect((await fs.readFile(file)).equals(before)).toBe(true);
			expect(await fs.readdir(directory)).toEqual(["info_omp.log"]);
			expect(failures).toBe(1);
		} finally {
			hook.mockRestore();
		}
	});

	it("falls back with only new records after a failed atomic replacement", async () => {
		const fallback = path.join(root, "persistent", "logs");
		resolver.mockImplementation(async () => ({ directory, fallback }));
		const full = sized("info", 10 * MiB, "existing");
		files.write({ offline: true }, "omp", [full, full], onFailure);
		await files.drain();
		const before = await fs.readFile(file);
		const rename = spyOn(fs, "rename").mockRejectedValue(storageError("ENOSPC"));
		try {
			const incoming = record("info", "new");
			files.write({ offline: true }, "omp", [incoming], onFailure);
			await files.drain();
			expect(await fs.readFile(path.join(fallback, "info_omp.log"), "utf8")).toBe(`${incoming.line}\n`);
			expect((await fs.readFile(file)).equals(before)).toBe(true);
			expect(await fs.readdir(directory)).toEqual(["info_omp.log"]);
			expect(failures).toBe(0);
		} finally {
			rename.mockRestore();
		}
	});

	it("isolates a hung file, drops queued debug before error, and never lets two lanes write one file concurrently", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const completed = (["info", "warn", "error"] as const).map(level => ({
			target: path.join(directory, `${level}_omp.log`),
			done: Promise.withResolvers<void>(),
		}));
		let debugOpens = 0;
		const open = fs.open.bind(fs);
		const hook = spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
			if (target === path.join(directory, "debug_omp.log")) {
				debugOpens++;
				entered.resolve();
				await release.promise;
			}
			const handle = await open(target, flags, mode);
			const gate = completed.find(item => item.target === target);
			if (gate) {
				const close = handle.close.bind(handle);
				handle.close = async () => {
					await close();
					gate.done.resolve();
				};
			}
			return handle;
		});
		try {
			files.write(source, "omp", [sized("debug", 10 * MiB, "started")], onFailure);
			await entered.promise;
			files.write(source, "omp", [sized("debug", 10 * MiB, "discard")], onFailure);
			files.write(source, "omp", [sized("info", 5 * MiB, "info")], onFailure);
			files.write(source, "omp", [sized("warn", 10 * MiB, "warn")], onFailure);
			files.write(source, "omp", [sized("error", 10 * MiB, "error")], onFailure);
			await Promise.all(completed.map(item => item.done.promise));
			expect((await readRecords(path.join(directory, "error_omp.log")))[0]?.message.startsWith("error")).toBe(true);
			files.write({ offline: true }, "omp", [record("debug", "same file from another lane")], onFailure);
			// Let the second lane resolve the same destination before unblocking the first.
			await setImmediate();
			expect(debugOpens).toBe(1);
		} finally {
			release.resolve();
			await files.drain();
			hook.mockRestore();
		}
		expect((await readRecords(path.join(directory, "debug_omp.log"))).map(log => log.message.slice(0, 7))).toEqual([
			"started",
			"same fi",
		]);
	});

	it("files from different processes and days use the same eight names after restart, archiving only inactive legacy files", async () => {
		const active = Bun.spawn([process.execPath, "-e", "await new Response(Bun.stdin.stream()).text()"], {
			stdin: "pipe",
			stdout: "ignore",
		});
		const exited = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore" });
		try {
			await exited.exited;
			const archive = path.join(root, "logs-legacy");
			await fs.mkdir(directory);
			await fs.mkdir(archive);
			const activeLog = `omp.2026-12-17.${active.pid}.log`;
			const activeAudit = `.omp.${active.pid}-audit.json`;
			const inactive = `omp.2026-12-17.${exited.pid}.log.2`;
			const inactiveAudit = `.omp.${exited.pid}-audit.json`;
			const conflict = `omp.2026-12-16.${exited.pid}.log`;
			const oldShared = "omp.2000-01-01.log.1.gz";
			const oldAudit = ".abcdef0123456789-audit.json";
			const freshShared = "omp.2000-01-02.log";
			for (const name of [
				activeLog,
				activeAudit,
				inactive,
				inactiveAudit,
				conflict,
				oldShared,
				oldAudit,
				freshShared,
				"request.json",
			]) {
				await fs.writeFile(path.join(directory, name), name);
			}
			for (const name of [oldShared, oldAudit]) await fs.utimes(path.join(directory, name), 1, 1);
			await fs.writeFile(path.join(archive, conflict), "do not overwrite");
			for (const service of services)
				files.write(
					source,
					service,
					levels.map(level => record(level, "day 1", active.pid)),
					onFailure,
				);
			await files.drain();
			expect((await fs.readdir(archive)).sort()).toEqual(
				[inactive, inactiveAudit, conflict, oldShared, oldAudit].sort(),
			);
			expect(await fs.readFile(path.join(archive, conflict), "utf8")).toBe("do not overwrite");
			expect(await fs.readFile(path.join(directory, conflict), "utf8")).toBe(conflict);
			expect(await fs.readFile(path.join(directory, activeLog), "utf8")).toBe(activeLog);
			expect(await fs.readFile(path.join(directory, activeAudit), "utf8")).toBe(activeAudit);
			await active.stdin.end();
			await active.exited;
			files = new RuntimeLogFiles();
			for (const service of services) {
				files.write(
					source,
					service,
					levels.map(level => record(level, "day 2", exited.pid, "2026-12-18T04:00:00")),
					onFailure,
				);
			}
			await files.drain();
			const names = services.flatMap(service => levels.map(level => `${level}_${service}.log`));
			expect((await fs.readdir(directory)).sort()).toEqual([...names, conflict, freshShared, "request.json"].sort());
			expect(await fs.readFile(path.join(archive, activeLog), "utf8")).toBe(activeLog);
			for (const name of names) {
				const logs = await readRecords(path.join(directory, name));
				expect(logs.map(log => [log.message, log.pid])).toEqual([
					["day 1", active.pid],
					["day 2", exited.pid],
				]);
			}
		} finally {
			if (active.exitCode === null) active.kill();
			await active.exited;
		}
	});

	it.skipIf(process.platform === "win32")("does not append through a symlinked runtime filename", async () => {
		await fs.mkdir(directory);
		const outside = path.join(root, "outside");
		await fs.writeFile(outside, "unchanged");
		await fs.symlink(outside, file);
		files.write(source, "omp", [record("info", "blocked")], onFailure);
		await files.drain();
		expect(await fs.readFile(outside, "utf8")).toBe("unchanged");
		expect(failures).toBe(1);
	});
});
