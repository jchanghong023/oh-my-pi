import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { isEnoent, logger, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { LogLevel, RuntimeLogRecord } from "@oh-my-pi/pi-utils/logger";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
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
							caps: state.supportsLogs ? { [DAEMON_RUNTIME_LOGS_CAP]: DAEMON_RUNTIME_LOGS_VERSION } : {},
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
			logger.warn("accepted before backpressure");
			for (let i = 0; i < 64; i++) logger.warn("drop while blocked");
			await client.request({ op: "ping" });
			expect(messages(link)).toEqual([["accepted before backpressure"]]);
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
