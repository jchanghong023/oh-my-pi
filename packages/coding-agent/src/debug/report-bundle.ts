/**
 * Debug report bundle creation.
 *
 * Creates a .tar.gz archive with session data, logs, system info, and optional profiling data.
 */

import { constants, type Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createGunzip } from "node:zlib";
import type { WorkProfile } from "@oh-my-pi/pi-natives";
import { getReportsDir, isEnoent, localDay, logger, spillIdOfFileName } from "@oh-my-pi/pi-utils";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import {
	getConfigRootDir,
	getLogsDir,
	getRegisteredSessionLogsDir,
	getRuntimeLogDirs,
	isCompanyOffline,
} from "@oh-my-pi/pi-utils/dirs";
import { isLegacyRuntimeLog } from "@oh-my-pi/pi-utils/logger/runtime-files";
import { JSONL_SUFFIX } from "../advisor/transcript-names";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";
import { readSessionHeaderId } from "../session/session-loader";
import { resolveInteractiveRootSessionFile } from "../session/session-manager";
import { isSubSessionTranscriptName, listSubSessionFiles } from "../session/sub-sessions";
import { type AgentDebugSnapshot, formatAgentSnapshots, rawSseFileName } from "./agents";
import type { CpuProfile, MemoryStats } from "./profiler";
import { collectSystemInfo, sanitizeEnv } from "./system-info";

const MAX_LOG_LINES = 5000;
/** Byte budget for each report source tail, session summary or viewer page. */
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const LOG_FILE_PATTERN = /^(?:debug|info|warn|error)_(?:omp|daemon)\.log$/;
const INCOMPLETE_LOGS = "Some OMP logs could not be read; these diagnostics may be incomplete.";

export interface ReportBundleOptions {
	/** Session file path */
	sessionFile: string | undefined;
	/** Session identity when a transcript is unavailable. */
	sessionId?: string;
	/** Settings to include */
	settings?: Record<string, unknown>;
	/** CPU profile (for performance reports) */
	cpuProfile?: CpuProfile;
	/** Numeric memory statistics, never raw heap contents */
	memoryStats?: MemoryStats;
	/** Work profile (for work scheduling reports) */
	workProfile?: WorkProfile;
	/** Every agent of the process with its latest request and raw SSE capture (`snapshotAgents` in `./agents`) */
	agents?: readonly AgentDebugSnapshot[];
}

export interface ReportBundleResult {
	path: string;
	files: string[];
}

export interface DebugLogSource {
	getInitialText(): Promise<string>;
	hasOlderLogs(): boolean;
	loadOlderLogs(): Promise<string>;
}

/**
 * Create a debug report bundle.
 *
 * Bundle contents:
 * - session.jsonl: Current session transcript
 * - artifacts/: Current session's artifacts subtree (recursive), including any
 *   subagent session transcripts nested under it
 * - logs.txt: Recent log entries
 * - session-logs.txt: Today's log records of this session and its subagents
 * - system.json: OS, arch, CPU, memory, versions
 * - env.json: Sanitized environment variables
 * - config.json: Resolved settings
 * - profile.cpuprofile: CPU profile (performance report only)
 * - agents.md: Every agent (main, subagents, advisors): status, model, activity, and its latest
 *   provider request's phase, timing, retries and headers
 * - raw-sse/<agent>.txt: Each agent's recent raw provider SSE diagnostics (when captured)
 * - profile.md: Markdown CPU profile (performance report only)
 * - memory.json: Numeric process and heap statistics (memory report only)
 * - work.folded: Work profile folded stacks (work report only)
 * - work.md: Work profile summary (work report only)
 * - work.svg: Work profile flamegraph (work report only)
 */
export async function createReportBundle(options: ReportBundleOptions): Promise<ReportBundleResult> {
	const reportsDir = getReportsDir();
	await fs.mkdir(reportsDir, { recursive: true });

	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const outputPath = path.join(reportsDir, `omp-report-${timestamp}.tar.gz`);

	const data: Record<string, string | Uint8Array> = {};
	const files: string[] = [];

	// Collect system info
	const systemInfo = await collectSystemInfo();
	data["system.json"] = JSON.stringify(systemInfo, null, 2);
	files.push("system.json");

	// Sanitized environment
	data["env.json"] = JSON.stringify(sanitizeEnv(Bun.env as Record<string, string>), null, 2);
	files.push("env.json");

	// Settings/config
	if (options.settings) {
		data["config.json"] = JSON.stringify(options.settings, null, 2);
		files.push("config.json");
	}

	// Every agent's state, latest request and raw provider SSE capture
	if (options.agents && options.agents.length > 0) {
		data["agents.md"] = formatAgentSnapshots(options.agents);
		files.push("agents.md");
		for (const agent of options.agents) {
			if (agent.rawSse === undefined) continue;
			const name = `raw-sse/${rawSseFileName(agent.id)}`;
			data[name] = agent.rawSse;
			files.push(name);
		}
	}

	// Session file
	if (options.sessionFile) {
		try {
			const sessionContent = await Bun.file(options.sessionFile).text();
			data["session.jsonl"] = sessionContent;
			files.push("session.jsonl");
		} catch {
			// Session file might not exist yet
		}

		// Artifacts subtree (same path without .jsonl). Recursing captures the
		// current session's nested subagent transcripts and their artifacts while
		// staying inside this session's own directory — unrelated co-located
		// sessions in the sessions root are never touched (#8648).
		const artifactsDir = options.sessionFile.slice(0, -6);
		await addDirectoryToArchive(data, files, artifactsDir, "artifacts");
	}

	const { sessionFile } = options;
	const registry = AgentRegistry.global();
	// Signal-triggered process reports supply agent snapshots even without a transcript.
	const main =
		!sessionFile && options.sessionId === undefined && options.agents
			? (registry.get(MAIN_AGENT_ID) ?? registry.list().find(ref => ref.kind === "main"))
			: undefined;
	const sessionId = options.sessionId ?? main?.session?.sessionManager.getSessionId();
	const ids = (await diagnosticSessionIds(sessionFile, sessionId, registry)) ?? new Set<string>();
	const { tails, sessionLines } = await collectSameDayLogs(sessionFile, ids);
	if (tails) {
		data["logs.txt"] = tails;
		files.push("logs.txt");
	}
	if (sessionLines) {
		data["session-logs.txt"] = sessionLines;
		files.push("session-logs.txt");
	}

	// CPU profile
	if (options.cpuProfile) {
		data["profile.cpuprofile"] = options.cpuProfile.data;
		files.push("profile.cpuprofile");
		data["profile.md"] = options.cpuProfile.markdown;
		files.push("profile.md");
	}

	// Memory statistics exclude heap contents, which can contain credentials.
	if (options.memoryStats) {
		data["memory.json"] = JSON.stringify(options.memoryStats, null, 2);
		files.push("memory.json");
	}

	// Work profile
	if (options.workProfile) {
		data["work.folded"] = options.workProfile.folded;
		files.push("work.folded");
		data["work.md"] = options.workProfile.summary;
		files.push("work.md");
		if (options.workProfile.svg) {
			data["work.svg"] = options.workProfile.svg;
			files.push("work.svg");
		}
	}

	// Write archive
	await writeArchive(outputPath, "tar.gz", Object.entries(data));

	return { path: outputPath, files };
}

/** Recursively add every file under a directory to the archive. */
async function addDirectoryToArchive(
	data: Record<string, string | Uint8Array>,
	files: string[],
	dirPath: string,
	archivePrefix: string,
): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dirPath, { withFileTypes: true });
	} catch {
		// Directory doesn't exist
		return;
	}
	for (const entry of entries) {
		const entryPath = path.join(dirPath, entry.name);
		const archivePath = `${archivePrefix}/${entry.name}`;
		if (entry.isDirectory()) {
			await addDirectoryToArchive(data, files, entryPath, archivePath);
			continue;
		}
		if (!entry.isFile()) continue;
		try {
			data[archivePath] = await Bun.file(entryPath).text();
			files.push(archivePath);
		} catch {
			// Skip files we can't read
		}
	}
}

/**
 * Ids of the session and its subagents, found the way `/export` finds subagent
 * transcripts, so other JSONL artifacts never pull in an unrelated session.
 */
async function collectSessionIds(
	sessionFile: string | undefined,
	sessionId?: string,
): Promise<Set<string> | undefined> {
	if (!sessionFile) return;
	const ids = new Set<string>();
	const ownId = sessionId ?? (await readSessionHeaderId(sessionFile).catch(() => undefined));
	if (ownId) ids.add(ownId);
	for (const { file } of await listSubSessionFiles(sessionFile).catch(() => [])) {
		const id = await readSessionHeaderId(file).catch(() => undefined);
		if (id !== undefined) ids.add(id);
	}
	return ids;
}

async function listLogFiles(sessionFile: string | undefined): Promise<{ files: Set<string>; incomplete: boolean }> {
	// An embedded file transport opens its first file only when flushed.
	logger.flush();
	const embedded = logger.currentLogFile();
	const files = new Set<string>(embedded ? [embedded] : []);
	let incomplete = false;
	const locations = new Set(
		await getRuntimeLogDirs().catch(() => {
			incomplete = true;
			return [getLogsDir()];
		}),
	);
	if (isCompanyOffline()) {
		const configured = process.env.PI_CODING_AGENT_SESSION_DIR;
		const directories: string[] = [];
		if (sessionFile) {
			const own = path.dirname(path.resolve(sessionFile));
			const interactive = path.dirname(resolveInteractiveRootSessionFile(sessionFile));
			directories.push(own);
			if (interactive !== own) directories.push(interactive);
		} else if (configured) {
			directories.push(path.resolve(configured));
		}
		for (const sessions of directories) {
			try {
				const root = await fs.realpath(sessions);
				const directory = getRegisteredSessionLogsDir(root, getConfigRootDir());
				let entry = root;
				for (const component of path.relative(root, path.dirname(directory)).split(path.sep)) {
					entry = path.join(entry, component);
					if (!(await fs.lstat(entry)).isDirectory()) throw new Error("Invalid registered session log directory");
				}
				locations.add(directory);
			} catch (error) {
				if (!isEnoent(error)) incomplete = true;
			}
		}
	}
	const archives = new Set<string>();
	for (const directory of locations) {
		archives.add(path.join(path.dirname(directory), "logs-legacy"));
	}
	for (const directory of [...locations, ...archives]) {
		try {
			if (!(await fs.lstat(directory)).isDirectory()) {
				incomplete = true;
				continue;
			}
			for await (const entry of await fs.opendir(directory)) {
				if (
					entry.isFile() &&
					(isLegacyRuntimeLog(entry.name) || (!archives.has(directory) && LOG_FILE_PATTERN.test(entry.name)))
				) {
					files.add(path.join(directory, entry.name));
				}
			}
		} catch (error) {
			if (!isEnoent(error)) incomplete = true;
		}
	}
	return { files, incomplete };
}

interface LogPosition {
	time: number;
	file: string;
	offset: number;
}

interface TimedLogLine extends LogPosition {
	line: string;
	bytes: number;
	sessionId: unknown;
}

function compareLogPositions(a: LogPosition, b: LogPosition): number {
	return a.time - b.time || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.offset - b.offset);
}

/** Keep the newest records, even when files contain late or interleaved records. */
class RecentLogLines {
	#lines: TimedLogLine[] = [];
	#bytes = 0;
	// Any record older than one already dropped cannot reach the output.
	#oldest = -Infinity;
	constructor(private readonly maxLines: number) {}

	get hasOlder(): boolean {
		return this.#oldest !== -Infinity;
	}

	add(record: TimedLogLine): void {
		if (record.time < this.#oldest || record.bytes > MAX_LOG_BYTES) return;
		this.#lines.push(record);
		this.#bytes += record.bytes;
		if (this.#bytes > MAX_LOG_BYTES * 2 || this.#lines.length > this.maxLines * 2) this.records();
	}

	records(warning?: string): TimedLogLine[] {
		this.#lines.sort(compareLogPositions);
		const budget = warning ? MAX_LOG_BYTES - Buffer.byteLength(warning) - 1 : MAX_LOG_BYTES;
		let bytes = 0;
		let start = this.#lines.length;
		while (start > 0 && this.#lines.length - start < this.maxLines) {
			const next = bytes + this.#lines[start - 1]!.bytes;
			// Keep the newest record even if the page must omit its warning to fit.
			if (next > budget && start < this.#lines.length) break;
			bytes = next;
			start--;
		}
		if (start > 0) {
			this.#oldest = this.#lines[start - 1]!.time;
			this.#lines.splice(0, start);
		}
		this.#bytes = bytes;
		return this.#lines;
	}
}

/** Scan a snapshot of a file using bounded memory, including pre-upgrade compressed logs. */
async function scanLogFile(
	filePath: string,
	seen: Set<string>,
	accept: (record: TimedLogLine, day: string) => void,
): Promise<boolean> {
	try {
		await using file = await fs.open(
			filePath,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
		const stat = await file.stat();
		if (!stat.isFile()) return false;
		if (!stat.size) return true;
		// A legacy file can be temporarily in both directories during migration.
		const identity = stat.ino ? `${stat.dev}:${stat.ino}` : undefined;
		if (identity && seen.has(identity)) return true;
		if (identity) seen.add(identity);
		const legacy = isLegacyRuntimeLog(path.basename(filePath));
		const input = file.createReadStream({ end: stat.size - 1, autoClose: false });
		const stream = legacy && filePath.endsWith(".gz") ? input.compose(createGunzip()) : input;
		const parts: Buffer[] = [];
		let length = 0;
		let readBytes = 0;
		for await (const chunk of stream as AsyncIterable<Buffer>) {
			for (let start = 0; start < chunk.length;) {
				const newline = chunk.indexOf(10, start);
				const end = newline === -1 ? chunk.length : newline;
				length += end - start;
				if (length >= MAX_LOG_BYTES) parts.length = 0;
				else if (newline === -1) parts.push(chunk.subarray(start, end));
				else if (length > 0) {
					let line: string;
					if (parts.length === 0) line = chunk.toString("utf8", start, end);
					else {
						parts.push(chunk.subarray(start, end));
						line = Buffer.concat(parts, length).toString("utf8");
					}
					const record = parseLogLine(line.trimEnd(), legacy, filePath, readBytes + end);
					if (record) accept(record, localDay(new Date(record.time)));
				}
				if (newline === -1) break;
				parts.length = 0;
				length = 0;
				start = newline + 1;
			}
			readBytes += chunk.length;
		}
		return true;
	} catch (error) {
		return isEnoent(error); // A file can move between listing and opening.
	}
}

function parseLogLine(line: string, legacy: boolean, file: string, offset: number): TimedLogLine | undefined {
	try {
		const record = JSON.parse(line) as { timestamp?: unknown; sessionId?: unknown; acpSessionId?: unknown } | null;
		if (typeof record?.timestamp !== "string") return;
		const time = Date.parse(record.timestamp);
		if (!Number.isFinite(time)) return;
		if (legacy) line = JSON.stringify(record, logger.redactRuntimeLogValue);
		// A protocol handle alone does not identify the persistent transcript.
		// Reserve undefined for genuinely untagged, profile-wide records.
		const sessionId = "sessionId" in record ? record.sessionId : "acpSessionId" in record ? null : undefined;
		return { line, bytes: Buffer.byteLength(line) + 1, time, file, offset, sessionId };
	} catch {
		// A failed write can leave a malformed JSONL record.
	}
}

function logWarnings(incomplete: boolean, storage?: string): string | undefined {
	return incomplete ? (storage ? `${storage}\n${INCOMPLETE_LOGS}` : INCOMPLETE_LOGS) : storage;
}

function logText(records: TimedLogLine[], warning?: string): string {
	const lines = records.map(record => record.line);
	if (warning) lines.unshift(warning);
	return lines.join("\n");
}

/** Profile-wide records are shared; tagged records must belong to the viewed session or its subagents. */
function includesLogRecord(record: TimedLogLine, sessionIds: ReadonlySet<string> | undefined): boolean {
	return (
		!sessionIds ||
		record.sessionId === undefined ||
		(typeof record.sessionId === "string" && sessionIds.has(record.sessionId))
	);
}

async function collectSameDayLogs(
	sessionFile: string | undefined,
	sessionIds: ReadonlySet<string>,
): Promise<{ tails: string; sessionLines: string }> {
	const locations = await listLogFiles(sessionFile);
	let incomplete = locations.incomplete;
	const today = localDay(new Date());
	const tails: TimedLogLine[] = [];
	const session = new RecentLogLines(MAX_LOG_LINES);
	const seen = new Set<string>();
	for (const file of locations.files) {
		const recent = new RecentLogLines(1000);
		const read = await scanLogFile(file, seen, (record, day) => {
			if (day !== today || !includesLogRecord(record, sessionIds)) return;
			recent.add(record);
			if (typeof record.sessionId === "string") session.add(record);
		});
		incomplete ||= !read;
		for (const record of recent.records()) tails.push(record);
	}
	tails.sort((a, b) => a.time - b.time);
	return {
		tails: logText(tails, logWarnings(incomplete, logger.logStorageWarning())),
		sessionLines: logText(session.records()),
	};
}

function liveSessionIds(sessionId: string, registry: AgentRegistryApi): Set<string> {
	const ids = new Set([sessionId]);
	const bySessionKey = new Map<string, { id: string; parentKey?: string; rootId?: string }>();
	for (const ref of registry.list()) {
		const instanceKey = ref.session?.instanceKey ?? ref.detachedSessionIdentity?.instanceKey;
		const id = ref.session?.sessionManager.getSessionId() ?? ref.detachedSessionIdentity?.id;
		if (instanceKey === undefined || id === undefined) continue;
		const rootId = ref.history?.rootSessionId ?? (ref.kind === "main" ? id : undefined);
		bySessionKey.set(instanceKey, { id, parentKey: ref.parentSessionKey, rootId });
		// Root ownership remains accurate even after a nested agent's parent has detached.
		if (rootId === sessionId) ids.add(id);
	}
	// Follow spawners by instance identity, but /new can reuse an instance for a different root.
	for (const { id, parentKey, rootId } of bySessionKey.values()) {
		if (ids.has(id)) continue;
		let key = parentKey;
		while (key) {
			const parent = bySessionKey.get(key);
			if (!parent || (rootId !== undefined && parent.rootId !== undefined && parent.rootId !== rootId)) break;
			if (parent.id === sessionId) {
				ids.add(id);
				break;
			}
			key = parent.parentKey;
		}
	}
	return ids;
}

function diagnosticSessionIds(
	sessionFile: string | undefined,
	sessionId: string | undefined,
	registry: AgentRegistryApi,
) {
	return !sessionFile && sessionId !== undefined
		? liveSessionIds(sessionId, registry)
		: collectSessionIds(sessionFile, sessionId);
}

export async function createDebugLogSource(
	{ sessionFile, sessionId }: { sessionFile?: string; sessionId?: string } = {},
	registry: AgentRegistryApi = AgentRegistry.global(),
): Promise<DebugLogSource> {
	const sessionIds = await diagnosticSessionIds(sessionFile, sessionId, registry);
	const locations = await listLogFiles(sessionFile);
	let older: { day: string; before?: LogPosition } | undefined;
	const readPage = async (target: string, before?: LogPosition, storageWarning?: string): Promise<string> => {
		const recent = new RecentLogLines(MAX_LOG_LINES);
		const seen = new Set<string>();
		let incomplete = locations.incomplete;
		let previous: string | undefined;
		for (const file of locations.files) {
			const read = await scanLogFile(file, seen, (record, day) => {
				if (!includesLogRecord(record, sessionIds)) return;
				if (day === target && (!before || compareLogPositions(record, before) < 0)) recent.add(record);
				else if (day < target && (!previous || day > previous)) previous = day;
			});
			incomplete ||= !read;
		}
		let warning = logWarnings(incomplete, storageWarning);
		const records = recent.records(warning);
		const first = records[0];
		if (first && warning && first.bytes + Buffer.byteLength(warning) + 1 > MAX_LOG_BYTES) warning = undefined;
		if (recent.hasOlder && first) {
			older = { day: target, before: { time: first.time, file: first.file, offset: first.offset } };
		} else {
			older = previous ? { day: previous } : undefined;
		}
		return logText(records, warning);
	};
	return {
		getInitialText: () => readPage(localDay(new Date()), undefined, logger.logStorageWarning()),
		hasOlderLogs: () => older !== undefined,
		loadOlderLogs: async () => (older ? readPage(older.day, older.before) : ""),
	};
}

/** One session artifact directory, `<sessions>/<project>/<session>/`, and when its session was last used. */
interface ArtifactDir {
	path: string;
	/** Newer of the directory's and its transcript's (`<session>.jsonl`) mtime; a resumed session stays fresh. */
	lastUsed: Date;
}

/** Subdirectories of `dir`, skipping dot-entries (locks, markers). Missing or unreadable dirs yield nothing. */
async function subdirectories(dir: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		return entries.filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).map(entry => entry.name);
	} catch {
		return [];
	}
}

/**
 * Session artifact directories under `sessionsDir`. Sessions live in one folder per project
 * (`<project>/<session>.jsonl`), each with its artifact directory beside it (`<project>/<session>/`);
 * project folders and transcripts are never artifacts.
 */
async function listArtifactDirs(sessionsDir: string): Promise<ArtifactDir[]> {
	const dirs: ArtifactDir[] = [];
	for (const project of await subdirectories(sessionsDir)) {
		const projectDir = path.join(sessionsDir, project);
		for (const session of await subdirectories(projectDir)) {
			const dirPath = path.join(projectDir, session);
			let lastUsed: Date;
			try {
				lastUsed = (await fs.stat(dirPath)).mtime;
			} catch {
				continue;
			}
			try {
				const transcriptMtime = (await fs.stat(`${dirPath}.jsonl`)).mtime;
				if (transcriptMtime > lastUsed) lastUsed = transcriptMtime;
			} catch {
				// Orphaned artifacts: the transcript is gone, so the directory's own mtime decides.
			}
			dirs.push({ path: dirPath, lastUsed });
		}
	}
	return dirs;
}

// ArtifactManager.allocatePath wrote <id>.<tool>.log. Match the old reader before b279532036 folded artifact:// into local://.
const LEGACY_SPILL_NAME = /^(\d+)\..*\.log$/;
// The suffixes are from writeArtifact and replaceAfterWindowsRenameFailure, respectively.
const SPILL_UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const SPILL_LEFTOVER_SUFFIX = new RegExp(String.raw`(?:\.tmp-${SPILL_UUID}|\.\d+\.${SPILL_UUID}\.bak)$`);

interface SpillDir {
	directory: string;
	spills: string[];
	pruneBoundary: string;
}

/** State one session's walk fills: its last use. */
interface SessionWalk {
	lastUsed: Date;
}

/**
 * The session folder is a spill root, and so is each child directory beside a regular transcript that subagent
 * discovery reads (`isSubSessionTranscriptName` with the default scope).
 * Every regular `.jsonl` file directly in a spill root can raise the session's last-use date.
 * Compare names exactly: only a child named exactly `LOCAL_ROOT_DIR` (`local`) has the local role. No child
 * with that name, in any case, is a spill root: a clone with that id, or a clone folder on a case-insensitive
 * volume, can share the folder with the session's `local://` root.
 * Only roots look for transcripts and descend into children.
 * Select regular legacy spills at roots and regular `<N>.log` spills in local directories,
 * including write leftovers for both. Never follow symlinked spill directories.
 */
async function* sessionSpillDirs(
	directory: string,
	pruneBoundary: string,
	walk: SessionWalk,
	isSpillRoot: boolean,
	isSpillLocal = false,
): AsyncGenerator<SpillDir> {
	let entries: Dirent[];
	try {
		if (!(await fs.lstat(directory)).isDirectory()) return;
		entries = await fs.readdir(directory, { withFileTypes: true });
	} catch {
		return;
	}

	let transcriptStems: Set<string> | undefined;
	if (isSpillRoot) {
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(JSONL_SUFFIX)) continue;
			if (isSubSessionTranscriptName(entry.name)) {
				(transcriptStems ??= new Set()).add(entry.name.slice(0, -JSONL_SUFFIX.length));
			}
			const mtime = (await fs.stat(path.join(directory, entry.name)).catch(() => undefined))?.mtime;
			if (mtime && mtime > walk.lastUsed) walk.lastUsed = mtime;
		}
	}

	let spills: string[] | undefined;
	for (const entry of entries) {
		if (isSpillRoot && entry.isDirectory()) {
			const name = entry.name;
			const isLocal = name === LOCAL_ROOT_DIR;
			const isRoot = name.toLowerCase() !== LOCAL_ROOT_DIR && (transcriptStems?.has(name) ?? false);
			if (isLocal || isRoot) {
				yield* sessionSpillDirs(path.join(directory, name), pruneBoundary, walk, isRoot, isLocal);
			}
		} else if (entry.isFile()) {
			const name = entry.name.replace(SPILL_LEFTOVER_SUFFIX, "");
			if ((isSpillRoot && LEGACY_SPILL_NAME.test(name)) || (isSpillLocal && spillIdOfFileName(name) !== undefined)) {
				(spills ??= []).push(path.join(directory, entry.name));
			}
		}
	}
	if (spills) yield { directory, spills, pruneBoundary };
}

/** One session's spill directories in its folder, and its last use. */
interface SpillGroup {
	spillDirs: SpillDir[];
	lastUsed: Date;
}

/** Walk one session's folder whole: its spill directories, and its last use with every transcript in its spill roots. */
async function walkSession(dir: ArtifactDir): Promise<SpillGroup> {
	const walk: SessionWalk = { lastUsed: dir.lastUsed };
	const spillDirs = await Array.fromAsync(sessionSpillDirs(dir.path, dir.path, walk, true));
	return { spillDirs, lastUsed: walk.lastUsed };
}

/** Walk the folder of every session in the sessions folder: one group per session, with its spills and its last use. */
async function collectSpillGroups(sessionsDir: string): Promise<SpillGroup[]> {
	const groups: SpillGroup[] = [];
	for (const dir of await listArtifactDirs(sessionsDir)) groups.push(await walkSession(dir));
	return groups;
}

/** Remove `directory`, then each parent that it leaves empty, up to and including the session folder (`pruneBoundary`). */
async function pruneEmptySpillDirs(directory: string, pruneBoundary: string): Promise<void> {
	for (let dir = directory; ; dir = path.dirname(dir)) {
		try {
			await fs.rmdir(dir);
		} catch {
			return;
		}
		if (dir === pruneBoundary) return;
	}
}

/**
 * Count and size spills of any age in the folders of sessions in the sessions folder. The oldest date is the
 * earliest last use among sessions with spills. A session's last use is its newest mtime from its folder, its
 * transcript, or a regular transcript directly in a spill root.
 * Read only the folders of sessions in the sessions folder: read no transcript header and nothing outside the
 * sessions folder. Saved tool outputs in a Windows `%TEMP%/omp-local/<session id>` folder stay: neither counted
 * nor removed.
 */
export async function getArtifactCacheStats(
	sessionsDir: string,
): Promise<{ count: number; totalSize: number; oldestDate: Date | null }> {
	let count = 0;
	let totalSize = 0;
	let oldestDate: Date | null = null;
	for (const { spillDirs, lastUsed } of await collectSpillGroups(sessionsDir)) {
		const previousCount = count;
		for (const { spills } of spillDirs) {
			for (const spill of spills) {
				try {
					const stat = await fs.lstat(spill);
					if (!stat.isFile()) continue;
					count++;
					totalSize += stat.size;
				} catch {
					// Skip files removed or made inaccessible during the scan.
				}
			}
		}
		if (count > previousCount && (!oldestDate || lastUsed < oldestDate)) oldestDate = lastUsed;
	}
	return { count, totalSize, oldestDate };
}

/**
 * Remove and count spills of sessions whose last use is more than `daysOld` days old. A session's last use is
 * the newest mtime of its folder, its transcript, and regular transcripts directly in its spill roots.
 * Read only the folders of sessions in the sessions folder: read no transcript header and nothing outside the
 * sessions folder. Saved tool outputs in a Windows `%TEMP%/omp-local/<session id>` folder stay: neither counted
 * nor removed.
 * Keep other files. Remove only directories the clear leaves empty, up to the session folder.
 */
export async function clearArtifactCache(sessionsDir: string, daysOld: number = 30): Promise<{ removed: number }> {
	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - daysOld);
	let removed = 0;
	for (const { spillDirs, lastUsed } of await collectSpillGroups(sessionsDir)) {
		if (lastUsed >= cutoff) continue;
		const changedDirs: Pick<SpillDir, "directory" | "pruneBoundary">[] = [];
		for (const { directory, spills, pruneBoundary } of spillDirs) {
			const previousCount = removed;
			for (const spill of spills) {
				try {
					await fs.unlink(spill);
					removed++;
				} catch {
					// Skip files that cannot be removed.
				}
			}
			if (removed > previousCount) changedDirs.push({ directory, pruneBoundary });
		}
		for (const { directory, pruneBoundary } of changedDirs) await pruneEmptySpillDirs(directory, pruneBoundary);
	}
	return { removed };
}
