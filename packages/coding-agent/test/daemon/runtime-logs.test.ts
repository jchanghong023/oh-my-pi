import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { isEnoent, logger, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	getAgentDir,
	getCustomSessionFilesDir,
	getRegisteredSessionLogsDir,
	getSessionsDir,
	hashPath,
	setAgentDir,
} from "@oh-my-pi/pi-utils/dirs";
import type { LogLevel, RuntimeLogRecord } from "@oh-my-pi/pi-utils/logger";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	DAEMON_REGISTERED_LOG_SESSIONS_CAP,
	DAEMON_RUNTIME_LOGS_CAP,
	DAEMON_RUNTIME_LOGS_MAX_FRAME_BYTES,
	DAEMON_RUNTIME_LOGS_PREFIX,
	DAEMON_RUNTIME_LOGS_VERSION,
	type DaemonHello,
} from "../../src/daemon/protocol";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { type DaemonConn, TestDaemon, until } from "../fixtures/daemon-proc-harness";

function record(level: LogLevel, message: string, pid = process.pid): RuntimeLogRecord {
	const timestamp = new Date().toISOString();
	return { level, line: JSON.stringify({ level, message, pid, timestamp, sessionId: "sample-session" }) };
}

function batch(conn: DaemonConn, ...records: RuntimeLogRecord[]): void {
	conn.sendFrame(DAEMON_RUNTIME_LOGS_PREFIX + JSON.stringify(records));
}

async function logLines(file: string): Promise<string[]> {
	return fs.readFile(file, "utf8").then(
		text => text.trimEnd().split("\n"),
		error => {
			if (isEnoent(error)) return [];
			throw error;
		},
	);
}

function daemonEnv(root: TempDir, level = "warn"): Record<string, string> {
	return { OMP_CONFIG_ROOT: root.path(), PI_TEST_RUNTIME: "", OMP_LOG_LEVEL: level, OMP_OFFLINE: "0" };
}

async function persistentTempBase(): Promise<string> {
	const temp = os.tmpdir();
	if (process.platform !== "linux") return temp;
	// Intranet error logs intentionally reject tmpfs, which may host the OS temp directory.
	for (const base of [temp, os.homedir(), process.cwd()]) {
		const stats = await fs.statfs(base).catch(error => {
			if (!isEnoent(error)) throw error;
		});
		if (stats && stats.type !== 0x01021994) return base;
	}
	throw new Error("Registered-session log test requires a non-tmpfs volume");
}

test("routes level, sender PID and session to only the profile bound in the daemon hello", async () => {
	await using root = await TempDir.create("omp-log-wire");
	const { daemon, conn } = await TestDaemon.start({ env: daemonEnv(root) });
	try {
		const alpha = await daemon.connect({ offline: false, profile: "alpha" });
		const beta = await daemon.connect({ offline: false, profile: "beta" });
		const traversal = await daemon.connect({ offline: false, profile: "../escape" });
		const arbitraryPath = await daemon.connect({ offline: false, profile: "escape", path: root.path() });
		batch(conn, record("info", "no logging identity"));
		batch(traversal, record("info", "traversal"));
		batch(arbitraryPath, record("info", "raw path"));
		batch(alpha, record("info", "spoofed PID", process.pid + 1));
		batch(alpha, { ...record("error", "mismatched level"), level: "info" });
		batch(alpha, { level: "info", line: "{}\n{}" });
		const huge = DAEMON_RUNTIME_LOGS_PREFIX + JSON.stringify([record("info", "中".repeat(90_000))]);
		expect(huge.length).toBeLessThan(DAEMON_RUNTIME_LOGS_MAX_FRAME_BYTES);
		expect(Buffer.byteLength(huge)).toBeGreaterThan(DAEMON_RUNTIME_LOGS_MAX_FRAME_BYTES);
		alpha.sendFrame(huge);

		const first = record("info", "alpha");
		const second = record("info", "beta");
		// Daemon's own threshold is warn; receiving must not re-filter sender records.
		batch(alpha, first);
		batch(beta, second);
		await Promise.all([conn, alpha, beta, traversal, arbitraryPath].map(client => client.request({ op: "ping" })));
		const observed = await until(
			async () => {
				const a = await logLines(root.join("profiles", "alpha", "logs", "info_omp.log"));
				const b = await logLines(root.join("profiles", "beta", "logs", "info_omp.log"));
				if (a.includes(first.line) && b.includes(second.line)) return { a, b };
			},
			"both profile logs",
			2_000,
		);
		expect(observed).toEqual({ a: [first.line], b: [second.line] });
		expect(await logLines(root.join("logs", "info_omp.log"))).toEqual([]);
		expect((await fs.readdir(root.join("profiles"))).sort()).toEqual(["alpha", "beta"]);
		expect(await fs.readdir(root.path())).not.toContain("escape");
	} finally {
		await daemon.dispose();
	}
}, 10_000);

test("routes registered custom-session errors without trusting arbitrary paths or other profiles' markers", async () => {
	const base = await persistentTempBase();
	await using root = await TempDir.create(path.join(base, "omp-custom-log"));
	const daemonAgentDir = root.join("daemon-agent");
	const { daemon } = await TestDaemon.start({
		env: { ...daemonEnv(root), PI_CODING_AGENT_DIR: daemonAgentDir, OMP_PROFILE: "", PI_PROFILE: "" },
	});
	const file = root.join("selected-session", "chat.jsonl");
	const orphan = root.join("unregistered", "chat.jsonl");
	const token = (target: string) => ({
		key: hashPath(target),
		digest: Bun.CryptoHasher.hash("sha256", target, "hex"),
	});
	const route = (source: DaemonConn, location: string, message: string) => {
		const line = record("error", message);
		source.sendFrame(DAEMON_RUNTIME_LOGS_PREFIX + JSON.stringify({ records: [line], session: token(location) }));
		return line.line;
	};
	try {
		await Bun.write(file, '{"type":"session","id":"chat"}\n');
		await Bun.write(root.join("profiles", "alpha", "agent", "custom-session-files", token(file).key), file);
		await Bun.write(root.join("profiles", "alpha", "logs"), "unusable config log directory");
		const alpha = await daemon.connect({ offline: true, profile: "alpha" });
		const beta = await daemon.connect({ offline: true, profile: "beta" });
		const expected = route(alpha, file, "registered");
		route(beta, file, "wrong profile");
		route(alpha, orphan, "unregistered");
		for (const source of [alpha, beta]) {
			await source.event(event => event.ev === "runtime-log-storage-failed", "invalid session location", 2_000);
		}
		const logFile = path.join(
			getRegisteredSessionLogsDir(path.dirname(file), root.join("profiles", "alpha")),
			"error_omp.log",
		);
		const saved = await until(
			async () => {
				const lines = await logLines(logFile);
				if (lines.includes(expected)) return lines;
			},
			"custom session log",
			2_000,
		);
		expect(saved).toEqual([expected]);
		expect(await logLines(root.join("profiles", "beta", "logs", "error_omp.log"))).toEqual([]);
		expect(await Bun.file(orphan).exists()).toBe(false);

		// When the daemon can't verify a different agent directory's marker,
		// it must report lost diagnostics rather than write to its own disk.
		const agentDir = root.join("another-agent");
		const managed = path.join(agentDir, "sessions", "project", "chat.jsonl");
		await Bun.write(managed, '{"type":"session","id":"managed"}\n');
		const sessionPaths = path.resolve(import.meta.dir, "../../src/session/session-paths.ts");
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { writeTerminalBreadcrumb } from ${JSON.stringify(sessionPaths)};
				 writeTerminalBreadcrumb(${JSON.stringify(root.path())}, ${JSON.stringify(managed)});`,
			],
			{
				env: {
					...process.env,
					...daemonEnv(root),
					OMP_OFFLINE: "1",
					OMP_PROFILE: "",
					PI_PROFILE: "",
					PI_CODING_AGENT_DIR: agentDir,
				},
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect(exit, stderr).toBe(0);
		const actual = await daemon.connect({ offline: true });
		route(actual, managed, "registered under another agent dir");
		await actual.event(event => event.ev === "runtime-log-storage-failed", "unverifiable agent directory", 2_000);
		expect(await logLines(root.join("logs", "error_omp.log"))).toEqual([]);

		// A second daemon can use the same profile name and session directory without
		// reading or writing the first daemon's runtime log.
		await using other = await TempDir.create(path.join(base, "omp-custom-log-other"));
		const second = await TestDaemon.start({ env: daemonEnv(other) });
		try {
			const config = other.join("profiles", "alpha");
			await Bun.write(path.join(config, "agent", "custom-session-files", token(file).key), file);
			await fs.mkdir(path.join(config, "logs", "error_omp.log"), { recursive: true });
			const client = await second.daemon.connect({ offline: true, profile: "alpha" });
			const otherExpected = route(client, file, "same profile name, different configuration");
			const otherLog = path.join(getRegisteredSessionLogsDir(path.dirname(file), config), "error_omp.log");
			const otherSaved = await until(
				async () => {
					const lines = await logLines(otherLog);
					if (lines.includes(otherExpected)) return lines;
				},
				"second configuration's log",
				2_000,
			);
			expect(otherSaved).toEqual([otherExpected]);
			expect(await logLines(logFile)).toEqual([expected]);
		} finally {
			await second.daemon.dispose();
		}
	} finally {
		await daemon.dispose();
	}
}, 10_000);

test("a stalled log volume does not wait on control requests or other profiles, and storage warnings are scoped", async () => {
	await using root = await TempDir.create("omp-log-stall");
	const { daemon, conn } = await TestDaemon.start({
		env: daemonEnv(root, "debug"),
		preload: path.join(import.meta.dir, "..", "fixtures", "daemon-log-stall.ts"),
	});
	try {
		const stalled = await daemon.connect({ offline: true, profile: "stalled" });
		const healthy = await daemon.connect({ offline: false, profile: "healthy" });
		const broken = await daemon.connect({ offline: false, profile: "broken" });
		await fs.mkdir(root.join("profiles", "broken"), { recursive: true });
		await fs.writeFile(root.join("profiles", "broken", "logs"), "not a directory");
		batch(stalled, record("error", "stalled error"));
		await until(
			async () => (await Bun.file(root.join("storage-stalled")).exists()) || undefined,
			"disk stall",
			2_000,
		);
		const clean = record("warn", "healthy profile");
		batch(healthy, clean);
		batch(broken, record("warn", "broken profile"));
		const pings = await withTimeout(
			Promise.all([conn, stalled, healthy, broken].map(client => client.request({ op: "ping" }))),
			1_000,
			"log disk blocked daemon control",
		);
		expect(pings.map(({ pid }) => pid)).toEqual(Array(4).fill(daemon.pid));
		await broken.event(event => event.ev === "runtime-log-storage-failed", "storage failure notification", 2_000);
		const otherFiles = await until(
			async () => {
				const sent = await logLines(root.join("profiles", "healthy", "logs", "warn_omp.log"));
				const own = await logLines(root.join("logs", "debug_daemon.log"));
				if (sent.length && own.some(line => line.includes("omp daemon listening"))) return sent;
			},
			"healthy profile and daemon's own log",
			2_500,
		);
		expect(otherFiles).toEqual([clean.line]);
		expect(healthy.events).not.toContainEqual({ ev: "runtime-log-storage-failed" });
		expect(stalled.events).not.toContainEqual({ ev: "runtime-log-storage-failed" });
		await conn.request({ op: "shutdown" });
		expect(await withTimeout(daemon.exited, 1_000, "daemon shutdown waited on pending log writes")).toBe(0);
	} finally {
		await daemon.dispose();
	}
}, 10_000);

type CapturedLink = { conn: IpcConnection; hello: DaemonHello; frames: string[] };

async function captureBatches(run: (state: { links: CapturedLink[]; supportsLogs: boolean }) => Promise<void>) {
	await using _harness = await IsolatedDaemon.create();
	await fs.writeFile(daemonTokenPath(), "runtime-log-test-token");
	const beforeLevel = process.env.OMP_LOG_LEVEL;
	const state = { links: [] as CapturedLink[], supportsLogs: true };
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, conn => {
		let link: CapturedLink | undefined;
		conn.start(
			line => {
				if (!link) {
					link = { conn, hello: JSON.parse(line) as DaemonHello, frames: [] };
					state.links.push(link);
					conn.send(
						JSON.stringify({
							v: DAEMON_PROTOCOL_VERSION,
							daemon: { pid: process.pid, build: daemonBuildId(), startedAt: 1 },
							caps: state.supportsLogs
								? {
										[DAEMON_RUNTIME_LOGS_CAP]: DAEMON_RUNTIME_LOGS_VERSION,
										[DAEMON_REGISTERED_LOG_SESSIONS_CAP]: 1,
									}
								: {},
						}),
					);
				} else if (line.startsWith(DAEMON_RUNTIME_LOGS_PREFIX)) {
					link.frames.push(line);
				} else {
					const request = JSON.parse(line) as { id: string; op: string };
					conn.send(JSON.stringify({ id: request.id, ok: request.op === "ping", result: { pid: process.pid } }));
				}
			},
			() => {},
		);
	});
	try {
		process.env.OMP_LOG_LEVEL = "info";
		logger.beginStartupLogging();
		await run(state);
	} finally {
		await closeDaemonClient();
		for (const { conn } of state.links) conn.destroy();
		await server.close();
		logger.setStorageWarningHandler(undefined);
		logger.setTransports({});
		if (beforeLevel === undefined) delete process.env.OMP_LOG_LEVEL;
		else process.env.OMP_LOG_LEVEL = beforeLevel;
	}
}

function messages(link: CapturedLink): string[][] {
	return link.frames.map(frame => {
		const records = JSON.parse(frame.slice(DAEMON_RUNTIME_LOGS_PREFIX.length)) as RuntimeLogRecord[];
		return records.map(({ line }) => {
			const { message }: { message: string } = JSON.parse(line);
			return message;
		});
	});
}

test("negotiates only on the shared connection, batches by level and discards pending logs on disconnect", async () => {
	await captureBatches(async state => {
		const startup = await daemonClient("startup-only");
		try {
			logger.startRuntimeLogging();
			logger.warn("startup-only must not activate logging");
			await startup.request({ op: "ping" });
			expect(state.links[0].frames).toEqual([]);
			expect(state.links[0].hello.client.logSource).toBeUndefined();
		} finally {
			startup.close();
		}
		state.supportsLogs = false;
		const client = await daemonClient();
		logger.warn("no capability");
		await client.request({ op: "ping" });
		expect(state.links[1].frames).toEqual([]);

		async function reconnect() {
			const { promise, resolve } = Promise.withResolvers<void>();
			const off = client.onReconnect(resolve);
			try {
				state.links.at(-1)!.conn.destroy();
				await withTimeout(promise, 1_500, "shared daemon client did not reconnect");
			} finally {
				off();
			}
		}
		state.supportsLogs = true;
		await reconnect();
		const connected = state.links.at(-1)!;
		logger.debug("filtered debug");
		logger.info("buffered info");
		await client.request({ op: "ping" });
		expect(connected.frames).toEqual([]);
		logger.warn("immediate warning");
		await client.request({ op: "ping" });
		expect(messages(connected)).toEqual([["buffered info", "immediate warning"]]);

		logger.info("never replay this");
		await reconnect();
		logger.error("new after reconnect");
		await client.request({ op: "ping" });
		expect(messages(state.links.at(-1)!)).toEqual([["new after reconnect"]]);
	});
});

test("sends a scoped error with its own transcript reference during overlapping session work", async () => {
	await captureBatches(async state => {
		const previous = process.env.OMP_OFFLINE;
		process.env.OMP_OFFLINE = "1";
		await using root = await TempDir.create("omp-log-scope");
		const previousAgent = getAgentDir();
		setAgentDir(root.path());
		const foreground = path.join(getSessionsDir(), "private", "foreground.jsonl");
		const background = path.join(getSessionsDir(), "private", "background.jsonl");
		logger.setRuntimeLogSessionFile(() => foreground);
		try {
			const client = await daemonClient();
			logger.startRuntimeLogging();
			const frames = state.links[0].frames;
			const directory = getCustomSessionFilesDir();
			await fs.writeFile(directory, "blocked");
			logger.error("unregistered");
			await until(() => frames.length || undefined, "failed registration still sends once", 2_000);
			expect(frames.shift()).toContain("unregistered");
			await fs.unlink(directory);
			const pending = logger.withRuntimeLogSessionFile(
				() => background,
				() => Promise.resolve().then(() => logger.error("background session error")),
			);
			logger.error("foreground session error");
			await pending;
			logger.setRuntimeLogSessionFile(undefined);
			logger.error("default profile error");
			await client.request({ op: "ping" });
			await until(() => (frames.length === 3 ? true : undefined), "scoped log frames", 2_000);
			const bodies = frames.map(frame => JSON.parse(frame.slice(DAEMON_RUNTIME_LOGS_PREFIX.length)));
			for (const [file, message] of [
				[foreground, "foreground session error"],
				[background, "background session error"],
			] as const) {
				expect(await fs.readFile(path.join(directory, hashPath(file)), "utf8")).toBe(file);
				expect(frames.join("")).not.toContain(file);
				const scoped = bodies.find(body => body.session?.key === hashPath(file));
				expect(scoped.session).toEqual({
					key: hashPath(file),
					digest: Bun.CryptoHasher.hash("sha256", file, "hex"),
				});
				expect(JSON.parse(scoped.records[0].line).message).toBe(message);
			}
			const profile = bodies.find(Array.isArray);
			expect(profile).toBeDefined();
			expect(JSON.parse(profile![0].line).message).toBe("default profile error");
		} finally {
			logger.setRuntimeLogSessionFile(undefined);
			setAgentDir(previousAgent);
			if (previous === undefined) delete process.env.OMP_OFFLINE;
			else process.env.OMP_OFFLINE = previous;
		}
	});
});

test("bounds congested wire writes and reports daemon storage loss once without logging it back", async () => {
	await captureBatches(async state => {
		const client = await daemonClient();
		logger.startRuntimeLogging();
		const link = state.links[0];
		const drained = Promise.withResolvers<void>();
		const send = IpcConnection.prototype.send;
		const writeSpy = spyOn(IpcConnection.prototype, "send").mockImplementation(function (this: IpcConnection, frame) {
			const accepted = send.call(this, frame);
			return typeof frame === "string" && frame.startsWith(DAEMON_RUNTIME_LOGS_PREFIX) ? false : accepted;
		});
		const drainSpy = spyOn(IpcConnection.prototype, "drained").mockReturnValue(drained.promise);
		try {
			logger.info("accepted before backpressure");
			logger.flush();
			logger.info("discard low priority from mixed batch");
			logger.warn("reserved warning");
			for (let i = 0; i < 64; i++) logger.warn("drop while blocked");
			logger.error("reserved error");
			logger.error("drop after reserve");
			await client.request({ op: "ping" });
			expect(messages(link)).toEqual([["accepted before backpressure"], ["reserved warning"], ["reserved error"]]);
		} finally {
			writeSpy.mockRestore();
			drainSpy.mockRestore();
			drained.resolve();
		}
		const before = link.frames.length;
		const notices: string[] = [];
		logger.setStorageWarningHandler(message => notices.push(message));
		link.conn.send(JSON.stringify({ ev: "runtime-log-storage-failed" }));
		link.conn.send(JSON.stringify({ ev: "runtime-log-storage-failed" }));
		await client.request({ op: "ping" });
		expect(notices).toHaveLength(1);
		expect(link.frames).toHaveLength(before);
		logger.warn("after drain");
		await client.request({ op: "ping" });
		expect(messages(link).at(-1)).toEqual(["after drain"]);
	});
});
