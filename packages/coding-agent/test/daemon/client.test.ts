// Integration tests on isolated daemon endpoints (see test/fixtures/daemon-harness.ts).
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, IpcConnection, IpcServer, Process } from "@oh-my-pi/pi-natives";
import * as offlineRoot from "@oh-my-pi/pi-natives/offline-root";
import * as utils from "@oh-my-pi/pi-utils";
import { procmgr, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { probeSessionLeases, tryAcquireSessionLease } from "../../src/session/lease-client";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "../../src/session/move-control";
import { ProjectMoveBroker } from "../../src/session/project-move-broker";
import { sessionDirForCwd } from "../../src/session/session-paths";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import {
	daemonDbPath,
	daemonEndpoint,
	daemonLaunchClaimPath,
	daemonLockPath,
	daemonStartFailurePath,
	daemonTokenPath,
	daemonTouchEndpoint,
} from "../../src/daemon/paths";
import {
	DAEMON_DEFAULT_DIR_ENV,
	DAEMON_DIR_ENV,
	DAEMON_PROTOCOL_VERSION,
	DAEMON_WORKER_ARG,
	type DaemonCompletionEvent,
	type DaemonRequest,
	type DaemonResults,
	GLOBAL_SCOPE,
	type ProcSpec,
} from "../../src/daemon/protocol";
import type { PerfWindow } from "../../src/perf/protocol";
import { walPath } from "../../src/perf/wal";
import { closeTextPrediction, textPredictionBackend } from "../../src/predict/client";
import { openDaemonTouch } from "../../src/daemon/touch-client";
import { resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import { daemonLockHeld, IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const SHELL = process.platform === "win32" ? procmgr.resolveWindowsShell() : "/bin/sh";
const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
/** Well under the client's 10s start timeout: a backed-off start must not wait it out. */
const START_REJECT_BOUND_MS = 3_000;

let harness: IsolatedDaemon;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	await harness.dispose();
});

/** Read per call: the harness points `OMP_DAEMON_DIR` at its own dir. */
function parentEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name in process.env) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return env;
}

/** Seed pending maintenance in a private stand-in for the default user's directories. */
async function seedDefaultMaintenance() {
	const agentDir = path.join(harness.dir, "agent");
	const judgmentDb = path.join(harness.dir, "judgment.db");
	const env: Record<string, string> = {
		...parentEnv(),
		OMP_CONFIG_ROOT: harness.dir,
		OMP_JUDGMENT_CACHE_DB: judgmentDb,
		PI_CODING_AGENT_DIR: agentDir,
		PI_PROFILE: "",
		OMP_PROFILE: "",
	};
	delete env[DAEMON_DEFAULT_DIR_ENV];
	const at = Date.now();
	const perfWal = walPath(path.join(agentDir, "perf"), process.pid, at);
	const sample: PerfWindow = {
		v: 1,
		pid: process.pid,
		thread: "main",
		build: "test",
		at,
		wallMs: 100,
		busyMs: 1,
		stacks: { startup: 1 },
		stalls: [],
	};
	await Bun.write(perfWal, `${JSON.stringify(sample)}\n`);
	using db = new Database(judgmentDb);
	db.run("CREATE TABLE judgment_vacuum_pending (id INTEGER PRIMARY KEY)");
	return { env, perfWal, judgmentDb };
}

function judgmentMaintenancePending(path: string): boolean {
	using db = new Database(path, { readonly: true });
	db.run("PRAGMA busy_timeout = 200");
	using pending = db.query("SELECT 1 FROM sqlite_schema WHERE name='judgment_vacuum_pending'");
	return pending.get() !== null;
}

async function launchFromProject(project: string, runtimeDir: string, env: Record<string, string>) {
	const child = Bun.spawn([process.execPath, path.join(FIXTURES, "daemon-host-launch.ts")], {
		cwd: project,
		stdout: "pipe",
		stderr: "ignore",
		env,
	});
	const answer = JSON.parse((await new Response(child.stdout).text()).trim()) as {
		pid?: number;
		probe?: string | null;
		error?: string;
	};
	await child.exited;
	if (answer.pid !== undefined) harness.track(answer.pid);
	expect(answer.error).toBeUndefined();
	expect(answer.pid).toEqual(expect.any(Number));
	const probe = await probeDaemon();
	try {
		expect(probe?.welcome.daemon.pid).toBe(answer.pid!);
	} finally {
		probe?.close();
	}
	const launch = (await Bun.file(path.join(runtimeDir, "daemon-launch.json")).json()) as {
		cwd: string;
		probe: string | null;
	};
	expect(await fs.realpath(launch.cwd)).toBe(await fs.realpath(runtimeDir));
	expect(launch.probe).toBeNull();
	return answer.probe;
}

function shProc(script: string): ProcSpec {
	return { application: SHELL, args: ["-c", script], env: parentEnv(), cwd: harness.dir, pty: false };
}

async function client() {
	const connected = await daemonClient();
	harness.track(connected.welcome.daemon.pid);
	return connected;
}

/** Collects a child's stdout and resolves lines as they arrive. */
function lineReader(stream: ReadableStream<Uint8Array>): (what: string) => Promise<string> {
	const lines: string[] = [];
	const decoder = new TextDecoder();
	let buffer = "";
	void (async () => {
		for await (const chunk of stream) {
			const parts = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
			buffer = parts.pop() ?? "";
			lines.push(...parts);
		}
	})().catch(() => {
		// The child was killed mid-read; the next read times out naming what was missing.
	});
	return what => waitFor(() => lines.shift(), what, 30_000);
}

/**
 * An in-process stand-in daemon on the harness endpoint: it welcomes with an older build and answers
 * each `upgrade` with the next scripted reply. After a `reexec: true` it drops the connection and
 * welcomes later clients with this process's own build. It can also drop the old link after welcome.
 */
async function scriptedDaemon(
	replies: Array<DaemonResults["upgrade"]>,
	{
		handoverOnWelcome = false,
		caps = {},
		successorCaps = caps,
	}: {
		handoverOnWelcome?: boolean;
		caps?: Record<string, number>;
		successorCaps?: Record<string, number>;
	} = {},
) {
	let build = "0.0.1+1";
	let upgrades = 0;
	const waiters: Array<{ count: number; resolve: () => void }> = [];
	const connections = new Set<IpcConnection>();
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		connections.add(connection);
		let welcomed = false;
		let predictOpen = false;
		connection.start(
			line => {
				if (!welcomed) {
					welcomed = true;
					connection.send(
						JSON.stringify({
							v: DAEMON_PROTOCOL_VERSION,
							daemon: { pid: process.pid, build, startedAt: 1 },
							caps,
						}),
					);
					if (handoverOnWelcome) {
						handoverOnWelcome = false;
						build = daemonBuildId();
						caps = successorCaps;
						connection.end();
					}
					return;
				}
				const request = JSON.parse(line) as DaemonRequest;
				if (caps.predict === 2 && request.op === "open" && request.kind === "predict") {
					const params = request.params as { modelDir?: unknown } | undefined;
					predictOpen = typeof params?.modelDir === "string";
					const reply = predictOpen
						? { ok: true, result: { unit: { id: "words" }, created: true } }
						: { ok: false, error: "modelDir required" };
					connection.send(JSON.stringify({ id: request.id, ...reply }));
					return;
				}
				if (
					predictOpen &&
					request.op === "call" &&
					request.module === "predict" &&
					request.unit === "words" &&
					request.method === "complete"
				) {
					const result = { result: { ok: true, value: { suffix: "bit", confidence: 1 } } };
					connection.send(JSON.stringify({ id: request.id, ok: true, result }));
					return;
				}
				if (request.op !== "upgrade") {
					connection.send(JSON.stringify({ id: request.id, ok: true, result: { pid: process.pid, build } }));
					return;
				}
				upgrades++;
				const reply = replies.shift() ?? { reexec: false, reason: "not-newer" };
				connection.send(JSON.stringify({ id: request.id, ok: true, result: reply }));
				for (const waiter of waiters.filter(w => w.count <= upgrades)) {
					waiters.splice(waiters.indexOf(waiter), 1);
					waiter.resolve();
				}
				if (reply.reexec) {
					build = daemonBuildId();
					caps = successorCaps;
					connection.end();
				}
			},
			() => connections.delete(connection),
		);
	});
	return {
		get upgrades() {
			return upgrades;
		},
		/** Resolves once `count` upgrade requests arrived in total. */
		upgraded(count: number): Promise<void> {
			if (upgrades >= count) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ count, resolve });
			return promise;
		},
		async close() {
			for (const connection of connections) connection.destroy();
			await server.close();
		},
	};
}

it("a daemon declining a lease handoff does not block saving a session or moving its journal", async () => {
	const old = await scriptedDaemon([{ reexec: false, reason: "busy" }]);
	try {
		const root = await fs.realpath(harness.dir);
		const source = path.join(root, "before");
		const destination = path.join(root, "after");
		await fs.mkdir(source);
		const env = { ...parentEnv(), PI_CODING_AGENT_DIR: path.join(harness.dir, "profile") };
		const writer = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
			const manager = SessionManager.create(process.argv[1]);
			manager.appendCustomEntry("saved-on-old-daemon", { value: 42 });
			await manager.ensureOnDisk();
			await manager.close();
			process.stdout.write(manager.getSessionId());
		`,
				source,
			],
			{ env, stdout: "pipe", stderr: "pipe" },
		);
		const [code, id, errors] = await Promise.all([
			writer.exited,
			new Response(writer.stdout).text(),
			new Response(writer.stderr).text(),
		]);
		expect(code, errors).toBe(0);
		const writerAttempts = old.upgrades;
		expect(writerAttempts).toBeGreaterThan(0);
		const mover = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "../../src/cli.ts"), "mv", source, destination],
			{
				env,
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [moved, stdout, stderr] = await Promise.all([
			mover.exited,
			new Response(mover.stdout).text(),
			new Response(mover.stderr).text(),
		]);
		expect(moved, stderr).toBe(0);
		expect(stdout.trim()).toBe(destination);
		const bucket = sessionDirForCwd(destination, getSessionsDir(env.PI_CODING_AGENT_DIR));
		const file = (await fs.readdir(bucket)).find(name => name.endsWith(`_${id}.jsonl`));
		if (!file) throw new Error(`Moved journal missing for ${id}`);
		expect(await Bun.file(path.join(bucket, file)).text()).toContain("saved-on-old-daemon");
		expect(old.upgrades).toBeGreaterThan(writerAttempts);
	} finally {
		await old.close();
	}
});

it("a lease capability probe uses the successor when an older daemon accepts the handoff", async () => {
	const capability = SESSION_LEASES_CAPABILITY;
	const old = await scriptedDaemon([{ reexec: true }], { successorCaps: { [capability.kind]: capability.version } });
	try {
		const client = await probeDaemon({ strict: true, capability });
		if (!client) throw new Error("Handoff did not yield a lease-capable connection");
		try {
			expect(await client.request({ op: "ping" })).toEqual({ pid: process.pid, build: daemonBuildId() });
			expect(old.upgrades).toBe(1);
		} finally {
			client.close();
		}
	} finally {
		await old.close();
	}
});

describe("standalone SDK host without OMP worker dispatch", () => {
	beforeEach(() => {
		vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
		vi.spyOn(utils, "workerHostEntry").mockReturnValue(null);
	});

	afterEach(() => vi.restoreAllMocks());

	it("does not relaunch the host or claim a daemon launch when tracking is unavailable", async () => {
		expect(() => resolveWorkerSpawnCmd("__omp_worker_js_eval_process")).toThrow(/embedded SDK host/);
		expect(await openDaemonTouch("missing")).toBeUndefined();
		expect(await Bun.file(daemonTokenPath()).exists()).toBe(false);
		await Bun.write(daemonTokenPath(), "stale-token");
		await expect(daemonClient()).rejects.toThrow();
		expect(await Bun.file(daemonLaunchClaimPath()).exists()).toBe(false);
	});

	it("reuses a running daemon without asking it to restart into the host", async () => {
		await Bun.write(daemonTokenPath(), "token");
		const daemon = await scriptedDaemon([]);
		try {
			const connected = await daemonClient();
			expect(await connected.request({ op: "ping" })).toEqual({ pid: process.pid, build: "0.0.1+1" });
			expect(daemon.upgrades).toBe(0);
		} finally {
			await daemon.close();
		}
	});

	it("lets a command proceed when a daemon accepts but never answers the hello", async () => {
		await Bun.write(daemonTokenPath(), "token");
		const connections = new Set<IpcConnection>();
		const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, conn => {
			connections.add(conn);
		});
		try {
			expect(await withTimeout(openDaemonTouch("silent"), 1_000, "tracking blocked the command")).toBeUndefined();
			expect(connections.size).toBe(1);
		} finally {
			for (const conn of connections) conn.destroy();
			await server.close();
		}
	});
});

it("an older daemon that already supports leases is not replaced for a lease probe", async () => {
	const capability = SESSION_LEASES_CAPABILITY;
	const daemon = await scriptedDaemon([], { caps: { [capability.kind]: capability.version } });
	try {
		const client = await probeDaemon({ strict: true, capability });
		if (!client) throw new Error("Compatible daemon not returned");
		try {
			expect(await client.request({ op: "ping" })).toEqual({ pid: process.pid, build: "0.0.1+1" });
			expect(daemon.upgrades).toBe(0);
		} finally {
			client.close();
		}
	} finally {
		await daemon.close();
	}
});

describe("daemon client upgrade deferral", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps word completion working on a busy predict v2 daemon requiring modelDir", async () => {
		const daemon = await scriptedDaemon([{ reexec: false, reason: "busy" }], { caps: { predict: 2 } });
		try {
			expect(await textPredictionBackend("ngram").complete("check the ", "or")).toBe("bit");
			expect(daemon.upgrades).toBe(1);
		} finally {
			closeTextPrediction();
			await closeDaemonClient();
			await daemon.close();
		}
	});

	it("asks a busy daemon again until it upgrades, then talks to the successor", async () => {
		const daemon = await scriptedDaemon([
			// A daemon from before refusal reasons: busy is its only refusal to an older-daemon upgrade.
			{ reexec: false },
			{ reexec: false, reason: "busy" },
			{ reexec: true },
		]);
		vi.useFakeTimers();
		try {
			const connected = await daemonClient();
			expect(daemon.upgrades).toBe(1);
			vi.advanceTimersByTime(5_000);
			await daemon.upgraded(2);
			// Replies arrive in order: once the ping is answered, the client has handled the second refusal.
			await connected.request({ op: "ping" });
			// Backoff: the second refusal doubles the wait.
			vi.advanceTimersByTime(9_999);
			await connected.request({ op: "ping" });
			expect(daemon.upgrades).toBe(2);
			// The accepting daemon drops the link; a reconnect sink makes the client dial the successor.
			const reconnected = Promise.withResolvers<void>();
			const offReconnect = connected.onReconnect(() => reconnected.resolve());
			vi.advanceTimersByTime(1);
			vi.useRealTimers();
			await daemon.upgraded(3);
			await reconnected.promise;
			offReconnect();
			expect(await connected.request({ op: "ping" })).toEqual({ pid: process.pid, build: daemonBuildId() });
			expect(connected.welcome.daemon.build).toBe(daemonBuildId());
			expect(daemon.upgrades).toBe(3);
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});

	it("does not ask again after a not-newer or no-exe refusal", async () => {
		for (const reply of [
			{ reexec: false, reason: "not-newer" },
			{ reexec: false, reason: "no-exe" },
		] as const) {
			const daemon = await scriptedDaemon([reply]);
			vi.useFakeTimers();
			try {
				const connected = await daemonClient();
				vi.advanceTimersByTime(10 * 60_000);
				// The round trip flushes any retry the timers would have sent first.
				await connected.request({ op: "ping" });
				expect(daemon.upgrades).toBe(1);
			} finally {
				vi.useRealTimers();
				await closeDaemonClient();
				await daemon.close();
			}
		}
	});
});

describe("daemon client", () => {
	it("talks to the successor when the old daemon disconnects just after welcome", async () => {
		const daemon = await scriptedDaemon([], { handoverOnWelcome: true });
		const dial = IpcConnection.connect.bind(IpcConnection);
		const connect = vi.spyOn(IpcConnection, "connect").mockImplementationOnce(async (endpoint, options) => {
			const conn = await dial(endpoint, options);
			const start = conn.start.bind(conn);
			// Deliver welcome and EOF in one turn so the old link is already closed before upgrade starts.
			vi.spyOn(conn, "start").mockImplementationOnce((onLine, onClose) => {
				let welcome: string | undefined;
				start(
					line => {
						welcome = line;
					},
					reason => {
						if (welcome !== undefined) onLine(welcome);
						onClose(reason);
					},
				);
			});
			return conn;
		});
		const connected = daemonClient("startup-only");
		try {
			const ping = connected.then(client => client.request({ op: "ping" }));
			expect(await withTimeout(ping, 3_000, "The daemon successor did not answer")).toEqual({
				pid: process.pid,
				build: daemonBuildId(),
			});
		} finally {
			connect.mockRestore();
			void connected.then(
				client => client.close(),
				() => {},
			);
			await daemon.close();
		}
	});

	it("converges two processes that start at once with no daemon on one daemon", async () => {
		const children = [0, 1].map(() =>
			Bun.spawn([process.execPath, path.join(FIXTURES, "daemon-client-pid.ts")], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
				env: parentEnv(),
			}),
		);
		try {
			const readers = children.map(child => lineReader(child.stdout));
			// Both are loaded and waiting before either may dial: the start really races.
			for (const next of readers) expect(await next("child ready")).toBe("ready");
			for (const child of children) {
				child.stdin.write("go\n");
				await child.stdin.flush();
			}
			const answers = await Promise.all(
				readers.map(async next => JSON.parse(await next("daemon pid")) as { pid?: number; error?: string }),
			);
			for (const answer of answers) if (answer.pid !== undefined) harness.track(answer.pid);
			expect(answers.map(answer => answer.error)).toEqual([undefined, undefined]);
			expect(answers[0].pid).toBe(answers[1].pid!);

			const probe = await probeDaemon();
			try {
				expect(probe?.welcome.daemon.pid).toBe(answers[0].pid!);
			} finally {
				probe?.close();
			}
		} finally {
			for (const child of children) child.kill("SIGKILL");
			await Promise.all(children.map(child => child.exited));
		}
	});

	it("uses the parent-resolved endpoint to reject a conflicting session lease", async () => {
		const owner = await client();
		const claim = { profile: path.join(harness.dir, "sessions"), key: "session:shared" };
		expect(await owner.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);

		const savedDefault = process.env[DAEMON_DEFAULT_DIR_ENV];
		delete process.env[DAEMON_DIR_ENV];
		process.env[DAEMON_DEFAULT_DIR_ENV] = harness.dir;
		try {
			// A separately connected client inherited the resolved endpoint rather than the explicit override.
			const contender = await probeDaemon({ capability: SESSION_LEASES_CAPABILITY });
			try {
				expect(await contender?.call(SESSION_LEASES_KIND, "claim", claim)).toBe(false);
				await owner.call(SESSION_LEASES_KIND, "release", claim);
				expect(await contender?.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
			} finally {
				contender?.close();
			}
		} finally {
			process.env[DAEMON_DIR_ENV] = harness.dir;
			if (savedDefault === undefined) delete process.env[DAEMON_DEFAULT_DIR_ENV];
			else process.env[DAEMON_DEFAULT_DIR_ENV] = savedDefault;
		}
	});

	it("starts the daemon with a relative override without maintaining default directories", async () => {
		const { env, perfWal, judgmentDb } = await seedDefaultMaintenance();
		// Re-resolving the basename from the daemon's cwd would point at a nested directory.
		env[DAEMON_DIR_ENV] = path.basename(harness.dir);
		await launchFromProject(path.dirname(harness.dir), harness.dir, env);
		expect(await Bun.file(perfWal).exists()).toBe(true);
		expect(judgmentMaintenancePending(judgmentDb)).toBe(true);
	});

	it("starts the daemon outside the project and maintains default directories", async () => {
		// Holding a project cwd blocks removing it on Windows; its dotenv values would
		// leak to every daemon service (#22264).
		await using project = await TempDir.create("omp-proj-");
		const { env, perfWal, judgmentDb } = await seedDefaultMaintenance();
		delete env[DAEMON_DIR_ENV];
		const defaultRunDir = path.join(harness.dir, "run", "daemon");
		await Bun.write(project.join(".env"), "OMP_DAEMON_LAUNCH_PROBE=from-project-dotenv\n");
		// Probe that same endpoint from the test process, whose own user root is unrelated.
		process.env[DAEMON_DIR_ENV] = defaultRunDir;
		try {
			expect(await launchFromProject(project.path(), defaultRunDir, env)).toBe("from-project-dotenv");
			await waitFor(async () => !(await Bun.file(perfWal).exists()), "startup sampling aggregation", 3_000);
			await waitFor(() => !judgmentMaintenancePending(judgmentDb), "startup judgment maintenance", 3_000);
		} finally {
			try {
				const probe = await probeDaemon();
				if (probe) {
					try {
						await probe.request({ op: "shutdown" });
					} finally {
						probe.close();
					}
				}
				await waitFor(() => !daemonLockHeld(), "default daemon shutdown", 3_000);
			} finally {
				process.env[DAEMON_DIR_ENV] = harness.dir;
			}
		}
	});

	it.skipIf(process.platform === "win32")("starts the daemon outside the spawning process's tree", async () => {
		// PPID-walking tree killers (`pgrep -P`) would otherwise take the shared daemon down with one session (#22618).
		const { pid } = (await client()).welcome.daemon;
		const ppid = Process.fromPid(pid)?.ppid;
		expect(ppid).toBeNumber();
		expect(ppid).not.toBe(process.pid);
	});

	it("rejects a client holding the wrong token at once instead of retrying until the start timeout", async () => {
		const daemonPid = (await client()).welcome.daemon.pid;
		// Keeps the daemon from idling out while the shared client is replaced.
		const keep = (await probeDaemon())!;
		await closeDaemonClient();
		const realToken = await fs.readFile(daemonTokenPath(), "utf8");
		try {
			await fs.writeFile(daemonTokenPath(), "not-the-daemon-token");
			// A retry loop would end in the 10s "did not answer" error instead of the daemon's verdict.
			await expect(daemonClient()).rejects.toThrow(/authentication failed/);
			// Nothing replaced the daemon that refused the token.
			expect((await keep.request({ op: "ping" })).pid).toBe(daemonPid);
		} finally {
			await fs.writeFile(daemonTokenPath(), realToken);
			keep.close();
		}
	});

	it.skipIf(process.platform !== "linux")("uses the same long-directory sockets in ordinary and intranet mode", () => {
		const shared = offlineRoot.resolveCacheRoot(undefined, true);
		if (!shared) return;
		const offline = process.env.OMP_OFFLINE;
		const runtimeDir = process.env[DAEMON_DIR_ENV];
		try {
			process.env[DAEMON_DIR_ENV] = path.join(harness.dir, "long-".repeat(30));
			process.env.OMP_OFFLINE = "0";
			const control = daemonEndpoint();
			const touch = daemonTouchEndpoint();
			expect(path.dirname(control)).toBe(shared);
			expect(path.dirname(touch)).toBe(shared);
			expect(control).not.toBe(touch);

			process.env.OMP_OFFLINE = "1";
			expect(daemonEndpoint()).toBe(control);
			expect(daemonTouchEndpoint()).toBe(touch);
		} finally {
			if (offline === undefined) delete process.env.OMP_OFFLINE;
			else process.env.OMP_OFFLINE = offline;
			if (runtimeDir === undefined) delete process.env[DAEMON_DIR_ENV];
			else process.env[DAEMON_DIR_ENV] = runtimeDir;
		}
	});

	it.skipIf(process.platform !== "linux")("finds a running daemon after shared memory becomes available", async () => {
		const offline = process.env.OMP_OFFLINE;
		const dir = path.join(harness.dir, "long-".repeat(30));
		await fs.mkdir(dir);
		process.env[DAEMON_DIR_ENV] = dir;
		process.env.OMP_OFFLINE = "0";
		try {
			const unavailable = vi.spyOn(offlineRoot, "resolveCacheRoot").mockReturnValue(undefined);
			const old = await scriptedDaemon([]).finally(() => unavailable.mockRestore());
			try {
				const lock = FileLock.tryAcquire(daemonLockPath());
				try {
					expect(lock.acquired).toBe(true);
					const peer = await probeDaemon({ strict: true });
					expect(peer?.welcome.daemon.pid).toBe(process.pid);
					peer?.close();
				} finally {
					lock.release();
				}
			} finally {
				await old.close();
			}
		} finally {
			process.env[DAEMON_DIR_ENV] = harness.dir;
			if (offline === undefined) delete process.env.OMP_OFFLINE;
			else process.env.OMP_OFFLINE = offline;
		}
	});

	it.skipIf(process.platform !== "linux")(
		"does not bypass a locked daemon at a missing long-path socket",
		async () => {
			const dir = path.join(harness.dir, "long-".repeat(30));
			await fs.mkdir(dir);
			process.env[DAEMON_DIR_ENV] = dir;
			const id = Bun.randomUUIDv7();
			const offline = process.env.OMP_OFFLINE;
			process.env.OMP_OFFLINE = "0";
			try {
				const lock = FileLock.tryAcquire(daemonLockPath());
				try {
					expect(lock.acquired).toBe(true);
					expect(() => tryAcquireSessionLease(id)).toThrow(/runtime lock/);
					expect(probeSessionLeases([id])).toEqual({ held: [], unknown: [id] });
					await expect(ProjectMoveBroker.begin(dir)).rejects.toThrow(/runtime lock/);
				} finally {
					lock.release();
				}
				const lease = tryAcquireSessionLease(id);
				lease?.release();
				expect(lease).not.toBeNull();
				expect(await ProjectMoveBroker.begin(dir)).toBeUndefined();
			} finally {
				process.env[DAEMON_DIR_ENV] = harness.dir;
				if (offline === undefined) delete process.env.OMP_OFFLINE;
				else process.env.OMP_OFFLINE = offline;
			}
		},
	);

	it.skipIf(process.platform !== "linux")(
		"rechecks a stale long-path socket when a daemon takes the lock",
		async () => {
			// Just long enough to use the compact socket name, entirely inside the harness.
			const dir = path.join(harness.dir, "x".repeat(97 - Buffer.byteLength(harness.dir)));
			await fs.mkdir(dir);
			process.env[DAEMON_DIR_ENV] = dir;
			try {
				const socket = daemonEndpoint();
				expect(path.dirname(socket)).toBe(dir);
				await fs.writeFile(socket, "");
				const id = Bun.randomUUIDv7();
				expect(probeSessionLeases([id])).toEqual({ held: [], unknown: [] });
				const lock = FileLock.tryAcquire(daemonLockPath());
				try {
					expect(lock.acquired).toBe(true);
					expect(probeSessionLeases([id])).toEqual({ held: [], unknown: [id] });
					expect(() => tryAcquireSessionLease(id)).toThrow(/runtime lock/);
				} finally {
					lock.release();
				}
			} finally {
				process.env[DAEMON_DIR_ENV] = harness.dir;
			}
		},
	);

	it.skipIf(process.platform !== "linux")("keeps local session ownership when no private socket address fits", () => {
		const offline = process.env.OMP_OFFLINE;
		const runtimeDir = process.env[DAEMON_DIR_ENV];
		const unavailable = vi.spyOn(offlineRoot, "resolveCacheRoot").mockReturnValue(undefined);
		try {
			process.env.OMP_OFFLINE = "1";
			process.env[DAEMON_DIR_ENV] = path.join(harness.dir, "long-".repeat(30));
			const id = Bun.randomUUIDv7();
			const lease = tryAcquireSessionLease(id);
			try {
				expect(lease).not.toBeNull();
				expect(tryAcquireSessionLease(id)).toBeNull();
				lease!.assertHeld();
				const other = Bun.randomUUIDv7();
				expect(probeSessionLeases([id, other])).toEqual({ held: [id], unknown: [other] });
			} finally {
				lease?.release();
			}
			const reopened = tryAcquireSessionLease(id);
			try {
				expect(reopened).not.toBeNull();
			} finally {
				reopened?.release();
			}
		} finally {
			unavailable.mockRestore();
			if (offline === undefined) delete process.env.OMP_OFFLINE;
			else process.env.OMP_OFFLINE = offline;
			if (runtimeDir === undefined) delete process.env[DAEMON_DIR_ENV];
			else process.env[DAEMON_DIR_ENV] = runtimeDir;
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports a denied daemon socket without waiting for startup or launching a daemon",
		async () => {
			// Deny the native socket dial while leaving the daemon token readable.
			const blocked = path.join(harness.dir, "blocked");
			await fs.mkdir(blocked);
			await fs.symlink(path.join(blocked, "daemon.sock"), daemonEndpoint());
			await fs.chmod(blocked, 0o000);
			try {
				const startedAt = Date.now();
				await expect(daemonClient("startup-only")).rejects.toMatchObject({ code: "EACCES" });
				expect(Date.now() - startedAt).toBeLessThan(START_REJECT_BOUND_MS);
				expect(await Bun.file(daemonLaunchClaimPath()).exists()).toBe(false);
			} finally {
				await fs.chmod(blocked, 0o700);
			}
		},
	);

	it("reports a daemon that fails to start and backs off instead of respawning it per dial", async () => {
		// A store that is not a database fails every start the same way, before the daemon listens.
		// Everything stays local: no endpoint is ever reachable, so each dial fails at once.
		await Bun.write(daemonDbPath(), "not a sqlite database, not a sqlite database, not a sqlite database");
		await expect(daemonClient()).rejects.toThrow(/omp daemon failed to start at /);
		// Let any daemon still starting from that dial finish failing.
		await waitFor(() => !daemonLockHeld(), "failed daemon exit", 10_000);
		const recorded = await fs.readFile(daemonStartFailurePath(), "utf8");

		// Inside the backoff window a caller fails at once with the recorded diagnostic and spawns nothing.
		const startedAt = Date.now();
		await expect(daemonClient()).rejects.toThrow(/Next start attempt after/);
		expect(Date.now() - startedAt).toBeLessThan(START_REJECT_BOUND_MS);
		expect(daemonLockHeld()).toBe(false);
		expect(await fs.readFile(daemonStartFailurePath(), "utf8")).toBe(recorded);
	});

	// `BUN_OPTIONS=--preload <path>` cannot quote a path with whitespace.
	const launchHangs = it.skipIf(/\s/.test(os.tmpdir()));
	launchHangs("launches no second daemon until a hung one thaws, then joins that one", async () => {
		const pidLog = path.join(harness.dir, "hung-pids");
		const thaw = path.join(harness.dir, "thaw");
		const preload = path.join(harness.dir, "hang.ts");
		await Bun.write(
			preload,
			`import * as fs from "node:fs";
if (process.argv.includes(${JSON.stringify(DAEMON_WORKER_ARG)})) {
	fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");
	while (!fs.existsSync(${JSON.stringify(thaw)})) Bun.sleepSync(25);
}
`,
		);
		const previousOptions = process.env.BUN_OPTIONS;
		process.env.BUN_OPTIONS = `--preload ${preload.replaceAll("\\", "/")}`;
		try {
			const failed = await daemonClient().then(
				() => undefined,
				(error: Error) => error.message,
			);
			const [hung, ...extra] = (await fs.readFile(pidLog, "utf8")).trim().split("\n").map(Number);
			harness.track(hung, ...extra);
			expect(extra).toEqual([]);
			expect(failed).toContain(`Process ${hung} was launched but has not started`);

			await Bun.write(thaw, "");
			expect((await daemonClient()).welcome.daemon.pid).toBe(hung);
			expect((await fs.readFile(pidLog, "utf8")).trim()).toBe(String(hung));
		} finally {
			if (previousOptions === undefined) delete process.env.BUN_OPTIONS;
			else process.env.BUN_OPTIONS = previousOptions;
		}
	});

	it("probeDaemon resolves undefined and starts nothing when no daemon runs", async () => {
		expect(await probeDaemon()).toBeUndefined();
		// No token is created for a daemon that may not exist.
		expect(await Bun.file(daemonTokenPath()).exists()).toBe(false);

		// A token left by an exited daemon: probing dials once and still spawns nothing.
		await fs.writeFile(daemonTokenPath(), "stale-token", { mode: 0o600 });
		expect(await probeDaemon()).toBeUndefined();
		// A spawned daemon would take the lock well within this window.
		const deadline = Date.now() + 1_500;
		while (Date.now() < deadline) {
			expect(daemonLockHeld()).toBe(false);
			await Bun.sleep(50);
		}
	});

	it("rejects an aborted open and releases the lease its late answer grants", async () => {
		const daemon = await client();
		const key = "abort-open";
		const controller = new AbortController();
		const opening = daemon.open(
			{
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key,
				proc: { ...shProc("read line; echo READY; exec sleep 60"), ready: { log: "^READY", timeoutMs: 30_000 } },
				policy: { hold: "leases", idleMs: 0 },
			},
			controller.signal,
		);
		const started = await waitFor(async () => {
			const { units } = await daemon.request({ op: "list", kind: "proc" });
			return units.find(unit => unit.key === key && unit.pids.length > 0);
		}, "unit launch");
		harness.track(...started.pids);
		controller.abort();
		// Not created earlier: Bun's `expect(promise).rejects` drives the event loop until the promise settles.
		await expect(opening).rejects.toThrow(/aborted/);

		// Readiness answers the abandoned open; the client must give the granted lease back.
		await daemon.request({ op: "send", unit: { kind: "proc", scope: GLOBAL_SCOPE, key }, data: "go\n" });
		// This client's connection stays open: only a released lease lets `idleMs: 0` stop the unit.
		await waitFor(async () => {
			const { unit } = await daemon.request({ op: "describe", unit: started.id });
			return unit.state === "exited" || unit.state === "failed";
		}, "the unleased unit to stop");
		await waitFor(() => !isAlive(started.pids[0]), "the unit process to exit");
	});

	it("fires onReconnect and redelivers an unacked completion after the daemon is killed", async () => {
		const daemon = await client();
		const firstPid = daemon.welcome.daemon.pid;
		let reconnects = 0;
		const removeReconnect = daemon.onReconnect(() => {
			reconnects++;
		});
		const deliveries: { event: DaemonCompletionEvent; daemonPid: number }[] = [];
		const removeSink = daemon.onCompletion("owner-reconnect", event => {
			deliveries.push({ event, daemonPid: daemon.welcome.daemon.pid });
			// The first delivery stays unacked.
			if (deliveries.length === 1) throw new Error("sink failed before ack");
		});
		try {
			// Requests on one connection are handled in order: the subscription is in place after this.
			await daemon.request({ op: "ping" });
			// Leased: an unleased `idleMs: 0` unit is stopped as idle at once, and a stopped unit reports no completion.
			const proc = shProc("exit 3");
			await daemon.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "completes", owner: "owner-reconnect", proc });
			await waitFor(() => deliveries.length >= 1, "first completion delivery");
			// Crash the daemon with the completion unacked and no request in flight.
			process.kill(firstPid, "SIGKILL");
			const redelivered = await waitFor(
				() => deliveries.find(delivery => delivery.daemonPid !== firstPid),
				"redelivery from the respawned daemon",
				40_000,
			);
			harness.track(redelivered.daemonPid);
			expect(reconnects).toBeGreaterThanOrEqual(1);
			expect(redelivered.event.completionId).toBe(deliveries[0].event.completionId);
			expect(redelivered.event.unit).toMatchObject({ key: "completes", exitCode: 3 });
		} finally {
			removeSink();
			removeReconnect();
		}
	});

	it("tunnels bytes sent immediately after attach to a proc unit and its output back", async () => {
		const daemon = await client();
		const { unit } = await daemon.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "cat", proc: shProc("exec cat") });
		harness.track(...unit.pids);
		const tunnel = await daemon.attach(unit.id);
		try {
			// Written before any reader is installed on either side.
			tunnel.send("first line\n");
			tunnel.send(new TextEncoder().encode("second line\n"));
			let received = "";
			const decoder = new TextDecoder();
			tunnel.start(
				chunk => {
					received += decoder.decode(chunk, { stream: true });
				},
				() => {},
			);
			await waitFor(() => received.includes("second line\n"), "echoed tunnel bytes");
			expect(received).toBe("first line\nsecond line\n");
		} finally {
			tunnel.close();
		}
	});
});
