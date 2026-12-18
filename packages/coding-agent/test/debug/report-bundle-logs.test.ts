import * as jsc from "bun:jsc";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { snapshotAgents } from "@oh-my-pi/pi-coding-agent/debug/agents";
import { collectMemoryStats } from "@oh-my-pi/pi-coding-agent/debug/profiler";
import { RawSseDebugBuffer } from "@oh-my-pi/pi-coding-agent/debug/raw-sse-buffer";
import {
	createDebugLogSource,
	createReportBundle,
	type ReportBundleOptions,
} from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import { getConfigRootDir, logger, setAgentDir } from "@oh-my-pi/pi-utils";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

const ENV_NAMES = [
	"PI_CODING_AGENT_DIR",
	"XDG_STATE_HOME",
	"HOME",
	"USERPROFILE",
	"OMP_LOG_LEVEL",
	"OMP_REPORT_TEST_TOKEN",
] as const;
const originalEnv = ENV_NAMES.map(name => process.env[name]);
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

afterEach(async () => {
	logger.setTransports({ file: true });
	vi.restoreAllMocks();
	ENV_NAMES.forEach((name, index) => {
		const value = originalEnv[index];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	});
	setAgentDir(originalEnv[0] ?? fallbackAgentDir);
	if (!originalEnv[0]) delete process.env.PI_CODING_AGENT_DIR;
	await cleanupTempDirs();
});

/**
 * Points the report and logs dirs at a fresh temp root. XDG_STATE_HOME is only honored on Linux/macOS;
 * elsewhere the config root follows the home dir, so redirect that instead, or the bundle lands in the
 * user's real ~/.omp/reports. Use a private log directory rather than the shared Bun test logs.
 */
async function isolatedRoot(): Promise<string> {
	const root = await tempDir("omp-report-");
	if (process.platform === "linux" || process.platform === "darwin") {
		await fs.mkdir(path.join(root, "state", "omp"), { recursive: true });
		process.env.XDG_STATE_HOME = path.join(root, "state");
	} else {
		process.env.HOME = root;
		process.env.USERPROFILE = root;
	}
	setAgentDir(fallbackAgentDir);
	logger.setTransports({ file: false });
	vi.spyOn(dirs, "getRuntimeLogDirs").mockResolvedValue([path.join(root, "logs")]);
	return root;
}

/** Creates a bundle and returns its members by name. */
async function bundle(options: ReportBundleOptions) {
	const result = await createReportBundle(options);
	const members = await new Bun.Archive(await Bun.file(result.path).bytes()).files();
	const text = async (name: string) => (await members.get(name)?.text()) ?? "";
	return { result, members, text };
}

const writeLog = (root: string, name: string, content: string) => Bun.write(path.join(root, "logs", name), content);

function recordTime(hour: number, daysAgo = 0): string {
	const now = new Date();
	return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour).toISOString();
}

function logMessages(text: string): string[] {
	return text ? text.split("\n").map(line => JSON.parse(line).message) : [];
}

describe("report bundle logs", () => {
	it("merges levels, services and PIDs in timestamp order, and only reports the current local day and profile", async () => {
		const root = await isolatedRoot();
		process.env.OMP_REPORT_TEST_TOKEN = "do-not-export-me";
		const line = (message: string, timestamp: string, level: string, pid: number) =>
			`${JSON.stringify({ timestamp, level, pid, message })}\n`;
		await writeLog(root, "error_omp.log", line("fatal in crashed pid", recordTime(12), "error", 4242));
		await writeLog(
			root,
			"info_omp.log",
			line("later invocation", recordTime(13), "info", process.pid) +
				line("previous day", recordTime(23, 1), "info", 4242) +
				line("late arrival", recordTime(0), "info", 1234),
		);
		await writeLog(root, "warn_daemon.log", line("daemon warning", recordTime(11), "warn", 9876));
		await writeLog(root, "omp.2026-01-01.4242.log", line("legacy", recordTime(10), "error", 4242));
		await Bun.write(
			path.join(root, "other-profile", "logs", "error_omp.log"),
			line("another profile", recordTime(10), "error", 7777),
		);

		const { text } = await bundle({ sessionFile: undefined });

		expect(logMessages(await text("logs.txt"))).toEqual([
			"late arrival",
			"daemon warning",
			"fatal in crashed pid",
			"later invocation",
		]);
		expect(JSON.parse(await text("env.json")).OMP_REPORT_TEST_TOKEN).toBe("[REDACTED]");
	});

	it("shows both storage locations together and loads older calendar days across files", async () => {
		const root = await isolatedRoot();
		const fallback = path.join(root, "persistent", "logs");
		vi.spyOn(dirs, "getRuntimeLogDirs").mockResolvedValue([path.join(root, "logs"), fallback]);
		const line = (message: string, hour: number, daysAgo = 0) =>
			`${JSON.stringify({ timestamp: recordTime(hour, daysAgo), level: "warn", message, pid: 4242 })}\n`;
		await writeLog(
			root,
			"warn_omp.log",
			line("before fallback", 12) + line("older first", 11, 1) + line("oldest", 14, 3),
		);
		await Bun.write(path.join(fallback, "warn_omp.log"), line("after fallback", 13) + line("older second", 12, 1));
		const source = await createDebugLogSource();
		expect(logMessages(await source.getInitialText())).toEqual(["before fallback", "after fallback"]);
		expect(source.hasOlderLogs()).toBe(true);
		expect(logMessages(await source.loadOlderLogs())).toEqual(["older first", "older second"]);
		expect(logMessages(await source.loadOlderLogs())).toEqual(["oldest"]);
		expect(source.hasOlderLogs()).toBe(false);
		const { text } = await bundle({ sessionFile: undefined });
		expect(logMessages(await text("logs.txt"))).toEqual(["before fallback", "after fallback"]);
	});

	it("includes this process's records still buffered by the batching file transport", async () => {
		const root = await isolatedRoot();
		process.env.OMP_LOG_LEVEL = "debug";
		logger.setTransports({ console: false, file: path.join(root, "embedded-logs") });
		const marker = `report-buffered-${crypto.randomUUID()}`;
		logger.debug("report bundle buffered probe", { marker });

		const { text } = await bundle({ sessionFile: undefined });

		expect(await text("logs.txt")).toContain(marker);
	});

	it("keeps same-day session and subagent records outside the merged recent tail, but excludes unrelated sessions", async () => {
		const root = await isolatedRoot();
		const sessionFile = path.join(root, "session-main.jsonl");
		await Bun.write(
			sessionFile,
			'{"type":"title","v":1,"title":"t","updatedAt":"2026-01-01T00:00:00.000Z","pad":""}\n' +
				'{"type":"session","version":3,"id":"main-session","cwd":"/"}\n',
		);
		// A header the session loader accepts need not be compactly serialized.
		await Bun.write(
			path.join(root, "session-main", "0-Worker.jsonl"),
			'{"type": "session", "version": 3, "id": "sub-session", "cwd": "/"}\n',
		);
		// A JSONL artifact that is no subagent transcript names a session that is not ours.
		await Bun.write(
			path.join(root, "session-main", "local", "copied.jsonl"),
			'{"type":"session","version":3,"id":"copied-session","cwd":"/"}\n',
		);
		const record = (message: string, sessionId?: string, timestamp = recordTime(12)) =>
			JSON.stringify({ timestamp, level: "warn", pid: 4242, message, ...(sessionId ? { sessionId } : {}) });
		const lines = [
			record("main early", "main-session"),
			record("subagent early", "sub-session"),
			record("other session", "other-session", recordTime(15)),
			record("copied artifact's session", "copied-session", recordTime(15)),
			record("nested only", undefined).replace("}", ',"detail":{"sessionId":"main-session"}}'),
			record("main yesterday", "main-session", recordTime(14, 1)),
			...Array.from({ length: 750 }, (_, i) => record(`filler ${i}`, undefined, recordTime(13))),
			record("main late", "main-session", recordTime(15)),
		];
		await writeLog(root, "warn_omp.log", `${lines.join("\n")}\n`);
		await writeLog(
			root,
			"warn_daemon.log",
			`${Array.from({ length: 750 }, (_, i) => record(`daemon filler ${i}`, undefined, recordTime(14))).join("\n")}\n`,
		);

		const { text } = await bundle({ sessionFile });

		const recent = logMessages(await text("logs.txt"));
		expect(recent).toHaveLength(1000);
		expect(recent.at(-1)).toBe("main late");
		expect(recent).not.toContain("main early");
		expect(recent).not.toContain("other session");
		expect(recent).not.toContain("copied artifact's session");
		expect(logMessages(await text("session-logs.txt"))).toEqual(["main early", "subagent early", "main late"]);
	});

	it("bounds each merged report member by UTF-8 bytes and skips a malformed or oversized record without losing the next", async () => {
		const root = await isolatedRoot();
		const sessionFile = path.join(root, "session-main.jsonl");
		await Bun.write(sessionFile, '{"type":"session","version":3,"id":"main-session","cwd":"/"}\n');
		const record = (message: string, hour: number, pad: string) =>
			JSON.stringify({ timestamp: recordTime(hour), level: "warn", message, sessionId: "main-session", pad });
		const oversized = record("oversized", 14, "x".repeat(3 * 1024 * 1024));
		const older = record("older", 12, "旧".repeat(375_000));
		const newer = record("newer", 13, "新".repeat(375_000));
		const last = record("last", 15, "");
		await writeLog(root, "warn_omp.log", `${oversized}\n${older}\n${last}\n{"torn":`);
		await writeLog(root, "warn_daemon.log", `{malformed}\n${newer}\n`);

		const { text } = await bundle({ sessionFile });

		expect(await text("logs.txt")).toBe(`${newer}\n${last}`);
		expect(await text("session-logs.txt")).toBe(`${newer}\n${last}`);
	});
});

describe("report bundle contents", () => {
	it("exports numeric memory diagnostics without live credentials or runtime type names", async () => {
		await isolatedRoot();
		const credential = `sk-ant-ort01-${crypto.randomUUID()}`;
		vi.spyOn(jsc, "heapStats").mockReturnValue({
			...jsc.heapStats(),
			objectTypeCounts: { [credential]: 1 },
			protectedObjectTypeCounts: { [credential]: 1 },
		});

		const { members } = await bundle({ sessionFile: undefined, memoryStats: collectMemoryStats() });

		expect(members.has("heap.heapsnapshot")).toBe(false);
		const memory = members.get("memory.json");
		if (!memory) throw new Error("Memory report missing numeric diagnostics");
		const stats: { process: Record<string, unknown>; heap: Record<string, unknown> } = await memory.json();
		for (const section of [stats.process, stats.heap]) {
			for (const key in section) expect(Number.isFinite(section[key])).toBe(true);
		}
		expect(stats.process.rss).toBeGreaterThan(0);
		expect(stats.heap.heapSize).toBeGreaterThan(0);
		for (const member of members.values()) expect(await member.text()).not.toContain(credential);
	});

	it("bundles only the current session's subtree, not unrelated co-located sessions", async () => {
		const sessionsDir = path.join(await isolatedRoot(), "sessions");
		const sessionFile = path.join(sessionsDir, "2026-08-15T00-00-00_CURRENT.jsonl");
		const artifactsDir = sessionFile.slice(0, -6);
		const files: Record<string, string> = {
			[sessionFile]: '{"type":"session","id":"CURRENT"}\n',
			[path.join(artifactsDir, "SubTask.jsonl")]: '{"type":"session","id":"SubTask"}\n',
			[path.join(artifactsDir, "SubTask", "NestedTask.jsonl")]: '{"type":"session","id":"NestedTask"}\n',
			[path.join(sessionsDir, "2026-08-10T00-00-00_OTHERA.jsonl")]: '{"type":"session","secret":"private-a"}\n',
			[path.join(sessionsDir, "2026-08-12T00-00-00_OTHERB.jsonl")]: '{"type":"session","secret":"private-b"}\n',
		};
		for (const file in files) await Bun.write(file, files[file]);

		const names = [...(await bundle({ sessionFile })).members.keys()];

		expect(names).toContain("artifacts/SubTask.jsonl");
		expect(names).toContain("artifacts/SubTask/NestedTask.jsonl");
		expect(names.some(name => name.includes("OTHERA") || name.includes("OTHERB"))).toBe(false);
	});

	it("bundles every agent's state, latest request and raw SSE, and names an agent that does not answer", async () => {
		await isolatedRoot();
		const model: Model<"anthropic-messages"> = buildModel({
			id: "claude-test",
			name: "Claude Test",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		});
		const buffer = new RawSseDebugBuffer();
		buffer.recordResponse(
			{ status: 200, requestId: "req_report", headers: {}, metadata: { lastTransport: "sse" } },
			model,
		);
		for (let i = 0; i < 1_001; i++) {
			const data = `{"i":${i}}`;
			buffer.recordEvent({ event: "message_delta", data, raw: ["event: message_delta", `data: ${data}`] }, model);
		}
		const rawSseText = buffer.toRawText();
		expect(rawSseText).toContain(": omp-debug-dropped records=");
		const requests = new RequestMonitor();
		void requests
			.begin(model)
			.instrument({})
			.onResponse?.({ status: 429, headers: { "retry-after": "30" } });
		const live = (rawSse: Promise<string>, monitor = new RequestMonitor()) =>
			({
				activeToolExecutionUpdates: () => [],
				requests: monitor,
				sessionManager: { flush: async () => {} },
				rawSseText: () => rawSse,
				model,
				thinkingLevel: "high",
			}) as unknown as AgentSessionHandle;
		const registry = new AgentRegistry();
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: live(Promise.resolve(rawSseText), requests),
		});
		// A worker that never answers must not hold the report up.
		registry.register({
			id: "Stuck/1",
			displayName: "Stuck",
			kind: "sub",
			parentId: "Main",
			session: live(new Promise(() => {})),
		});
		registry.register({ id: "Done-1", displayName: "Done-1", kind: "sub", session: null, status: "parked" });

		const { result, text } = await bundle({ sessionFile: undefined, agents: await snapshotAgents(registry, 20) });

		expect(result.files.filter(name => name.startsWith("raw-sse/"))).toEqual(["raw-sse/Main.txt"]);
		expect(await text("raw-sse/Main.txt")).toBe(rawSseText);
		const agents = await text("agents.md");
		expect(agents).toContain("- model: anthropic/claude-test");
		expect(agents).toContain("429");
		expect(agents).toContain("retry-after: 30");
		expect(agents).toContain("## Stuck/1 (Stuck)");
		expect(agents).toContain("- unreadable: raw SSE read: no answer within 20 ms");
		expect(agents).toMatch(/## Done-1\n\n- kind: sub\n- status: parked/);
	});
});
