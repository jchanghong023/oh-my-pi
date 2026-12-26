/**
 * Aggregates token-savings data for the Gain dashboard.
 *
 * Sources:
 *   1. Imaged tool results: snapcompact-savings.jsonl (a missing file is zero records)
 *   2. Snapcompact compactions: the `snapcompact_compactions` table the session sync fills
 */

import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getConfigRootDir,
	getSessionsDir,
	getSnapcompactSavingsJournalReadPaths,
	isEnoent,
	logger,
	parseJsonlLenient,
	pathIsWithinLexical,
	relativePathWithinNormalizedRoot,
} from "@oh-my-pi/pi-utils";
import { format } from "@oh-my-pi/pi-utils/dates";
import { getTimeRangeConfig } from "./aggregator";
import { initDb } from "./db";
import { isExcludedTranscriptPath } from "./parser";
import type { GainDashboardStats, GainSourceTotals, GainTimeSeriesPoint } from "./shared-types";

const BYTES_PER_TOKEN_ESTIMATE = 4;
const SQLITE_VARIABLE_CHUNK_SIZE = 500;

// Paths that carry no dashboard signal — temp/internal locations.
const TEMP_PATH_RE = /(?:^|\/)(?:T|tmp|pi-bash-exec|omp-bash-exec|pi-bash-detach)(?:\/|$)|^\/var\/folders(?:\/|$)/;

// ---------------------------------------------------------------------------
// Project-match helper
// ---------------------------------------------------------------------------

function canonicalProjectPath(p: string): string {
	const normalized = p.replaceAll("\\", "/").replace(/\/+$/u, "");
	return normalized || "/";
}

/** True when `candidate` exactly equals `parent` or is a separator-bounded sub-path. */
function isSameOrSubPath(candidate: string, parent: string): boolean {
	const normalizedCandidate = canonicalProjectPath(candidate);
	const normalizedParent = canonicalProjectPath(parent);
	return normalizedCandidate === normalizedParent || normalizedCandidate.startsWith(`${normalizedParent}/`);
}

/**
 * True when `cwd` (or its normalized project root) exactly equals `project`
 * or is a direct sub-path of it.
 *
 * Normalization is applied so that a cwd of `/repo/.worktrees/lane/src`
 * matches a project root of `/repo` — the selector shows normalized roots, so
 * the filter must compare apples-to-apples.
 */
function matchesProject(cwd: string | undefined, project: string): boolean {
	if (!cwd) return false;
	const normalizedCwd = normalizeProjectPath(cwd) ?? canonicalProjectPath(cwd);
	const normalizedProject = normalizeProjectPath(project) ?? canonicalProjectPath(project);
	return isSameOrSubPath(normalizedCwd, normalizedProject) || isSameOrSubPath(cwd, normalizedProject);
}

// ---------------------------------------------------------------------------
// Project normalization & deduplication
// ---------------------------------------------------------------------------

/**
 * Collapse conventional worktree sub-paths to their logical project root.
 *
 * Rules are generic: omp internal wt paths are dropped; conventional worktree
 * suffixes (`.wt/`, `-wt/`, `.worktrees/`, `-worktrees/`) are stripped. No
 * author-specific IDE or tool paths are baked in.
 *
 * Returns null to drop temp/internal paths entirely.
 */
export function normalizeProjectPath(p: string): string | null {
	const clean = canonicalProjectPath(p);
	if (TEMP_PATH_RE.test(clean)) return null;
	if (/\/\.omp\/wt\//u.test(clean)) return null;

	const worktreePatterns = [
		/^(.+)\/\.wt\/[^/]+(?:\/.*)?$/u,
		/^(.+)\/\.worktrees\/[^/]+(?:\/.*)?$/u,
		/^(.+)-wt\/[^/]+(?:\/.*)?$/u,
		/^(.+)-worktrees\/[^/]+(?:\/.*)?$/u,
		/^(.+)\.wt\/[^/]+(?:\/.*)?$/u,
	];
	for (const pattern of worktreePatterns) {
		const match = clean.match(pattern);
		if (match?.[1]) return canonicalProjectPath(match[1]);
	}

	return clean;
}

/**
 * Given a raw set of paths, normalize worktree paths and remove sub-paths
 * that are already covered by a shorter parent at depth ≥ 4.
 * Returns a sorted, deduped list of meaningful project roots.
 */
export function dedupeProjects(rawPaths: Set<string>): string[] {
	const normalized = new Set<string>();
	for (const p of rawPaths) {
		const n = normalizeProjectPath(p);
		if (n) normalized.add(n);
	}
	const sorted = Array.from(normalized).sort();
	return sorted.filter(p => {
		return !sorted.some(
			other =>
				other !== p &&
				other.length < p.length &&
				isSameOrSubPath(p, other) &&
				other.split("/").filter(Boolean).length >= 4,
		);
	});
}

// ---------------------------------------------------------------------------
// Snapcompact record schema
// ---------------------------------------------------------------------------

interface SnapcompactRecord {
	ts: number; // epoch ms
	session: string;
	provider: string;
	model: string;
	toolCallId: string;
	savedTokens: number;
}

interface SnapcompactSets {
	records: SnapcompactRecord[];
	projects: Set<string>;
}

async function readProjectsBySession(sessions: readonly string[]): Promise<Map<string, Set<string>>> {
	const uniqueSessions = Array.from(new Set(sessions.filter(Boolean)));
	const projectsBySession = new Map<string, Set<string>>();
	if (uniqueSessions.length === 0) return projectsBySession;

	const database = await initDb();
	for (let i = 0; i < uniqueSessions.length; i += SQLITE_VARIABLE_CHUNK_SIZE) {
		const chunk = uniqueSessions.slice(i, i + SQLITE_VARIABLE_CHUNK_SIZE);
		const placeholders = chunk.map(() => "?").join(",");
		const rows = database
			.prepare(`SELECT DISTINCT session_file, folder FROM messages WHERE session_file IN (${placeholders})`)
			.all(...chunk) as Array<{ session_file: string; folder: string }>;
		for (const row of rows) {
			if (!row.folder) continue;
			let projects = projectsBySession.get(row.session_file);
			if (!projects) {
				projects = new Set<string>();
				projectsBySession.set(row.session_file, projects);
			}
			projects.add(row.folder);
		}
	}
	return projectsBySession;
}

interface SnapcompactCache {
	key: string;
	records: SnapcompactRecord[];
}

const snapcompactCache = new Map<string, SnapcompactCache>();

async function readSnapcompactJournal(filePath: string, legacyShared = false): Promise<SnapcompactRecord[]> {
	let stat: Stats;
	try {
		stat = await (legacyShared ? fs.lstat(filePath) : fs.stat(filePath));
		if (legacyShared && !stat.isFile()) return [];
	} catch (err) {
		if (isEnoent(err)) return [];
		logger.debug("gain-aggregator: failed to stat snapcompact-savings.jsonl", { err: String(err) });
		return [];
	}

	const cacheKey = `${filePath}:${stat.mtimeMs}:${stat.size}`;
	let parsed: SnapcompactRecord[];
	const cached = snapcompactCache.get(filePath);
	if (cached?.key === cacheKey) {
		parsed = cached.records;
	} else {
		let text: string;
		try {
			text = await Bun.file(filePath).text();
		} catch (readErr) {
			if (isEnoent(readErr)) return [];
			logger.debug("gain-aggregator: failed to read snapcompact-savings.jsonl", { err: String(readErr) });
			return [];
		}

		parsed = parseJsonlLenient<SnapcompactRecord>(text);
		snapcompactCache.set(filePath, { key: cacheKey, records: parsed });
	}

	return parsed;
}

async function* ownedLegacyRecords(filePath: string, cutoff: number | null): AsyncGenerator<SnapcompactRecord> {
	const root = getSessionsDir();
	// An external override may deliberately be shared by different config roots.
	if (!pathIsWithinLexical(getConfigRootDir(), root)) return;
	const records = await readSnapcompactJournal(filePath, true);
	if (records.length === 0) return;
	const realRoot = await fs.realpath(root).catch(() => undefined);
	if (realRoot === undefined) return;

	const ownership = new Map<string, boolean>();
	for (const rec of records) {
		const session = rec?.session;
		if (typeof session !== "string" || !path.isAbsolute(session) || !session.endsWith(".jsonl")) continue;
		if (cutoff !== null && !(rec.ts >= cutoff)) continue;
		let owned = ownership.get(session);
		if (owned === undefined) {
			const relative = relativePathWithinNormalizedRoot(root, session);
			owned = false;
			if (relative && !isExcludedTranscriptPath(relative)) {
				try {
					owned = (await fs.lstat(session)).isFile() && pathIsWithinLexical(realRoot, await fs.realpath(session));
				} catch {
					// A missing, unreadable, or unresolvable transcript cannot establish ownership.
				}
			}
			ownership.set(session, owned);
		}
		if (owned) yield rec;
	}
}

async function readSnapcompactRecords(cutoff: number | null, project: string | null): Promise<SnapcompactSets> {
	const seen = new Set<string>();
	const deduped: SnapcompactRecord[] = [];
	const include = (rec: SnapcompactRecord) => {
		const key = `${rec.session}:${rec.toolCallId}`;
		if (seen.has(key)) return;
		seen.add(key);
		deduped.push(rec);
	};
	const { journals, legacyShared } = getSnapcompactSavingsJournalReadPaths();
	for (const filePath of journals) {
		for (const rec of await readSnapcompactJournal(filePath)) {
			if (cutoff === null || rec.ts >= cutoff) include(rec);
		}
	}
	if (legacyShared) {
		for await (const rec of ownedLegacyRecords(legacyShared, cutoff)) include(rec);
	}
	const projectsBySession = await readProjectsBySession(deduped.map(rec => rec.session));
	const projects = new Set<string>();
	const records: SnapcompactRecord[] = [];
	for (const rec of deduped) {
		const sessionProjects = projectsBySession.get(rec.session);
		if (sessionProjects) {
			for (const sessionProject of sessionProjects) projects.add(sessionProject);
		}
		if (project !== null) {
			if (
				!sessionProjects ||
				!Array.from(sessionProjects).some(sessionProject => matchesProject(sessionProject, project))
			) {
				continue;
			}
		}
		records.push(rec);
	}

	return { records, projects };
}

interface CompactionRow {
	folder: string;
	timestamp: number;
	tokens_before: number;
	tokens_after: number;
}

async function readSnapcompactCompactions(
	cutoff: number | null,
	project: string | null,
): Promise<{ rows: CompactionRow[]; projects: Set<string> }> {
	const database = await initDb();
	const rows = database
		.query<CompactionRow, [number]>(
			"SELECT folder, timestamp, tokens_before, tokens_after FROM snapcompact_compactions WHERE timestamp >= ?",
		)
		.all(cutoff ?? 0);
	const projects = new Set(rows.map(row => row.folder));
	return { rows: project === null ? rows : rows.filter(row => matchesProject(row.folder, project)), projects };
}

// ---------------------------------------------------------------------------
// Aggregation helpers
// ---------------------------------------------------------------------------

function emptyTotals(): GainSourceTotals {
	return {
		savedTokens: 0,
		savedBytes: 0,
		hits: 0,
		outputBytes: 0,
		originalBytes: 0,
		reductionPercent: null,
	};
}

// ---------------------------------------------------------------------------
// Main aggregation function
// ---------------------------------------------------------------------------

export async function getGainDashboardStats(
	range?: string | null,
	project?: string | null,
): Promise<GainDashboardStats> {
	const { cutoff: effectiveCutoff } = getTimeRangeConfig(range);
	const effectiveProject: string | null = project?.trim() || null;

	const toolResultSets = await readSnapcompactRecords(effectiveCutoff, effectiveProject);
	const compactionSets = await readSnapcompactCompactions(effectiveCutoff, effectiveProject);

	const toolResults = emptyTotals();
	const compaction = emptyTotals();
	const timeMap = new Map<string, { snapcompact: number; compaction: number }>();
	const bucketFor = (epochMs: number) => {
		// Local calendar day, matching the dashboard's local day buckets.
		const date = format(epochMs, "yyyy-MM-dd");
		let bucket = timeMap.get(date);
		if (!bucket) {
			bucket = { snapcompact: 0, compaction: 0 };
			timeMap.set(date, bucket);
		}
		return bucket;
	};

	// The journal records no original size, so imaged tool results leave reductionPercent null.
	for (const rec of toolResultSets.records) {
		toolResults.savedTokens += rec.savedTokens;
		toolResults.savedBytes += rec.savedTokens * BYTES_PER_TOKEN_ESTIMATE;
		toolResults.hits += 1;
		bucketFor(rec.ts).snapcompact += rec.savedTokens;
	}

	// A compaction whose estimate did not shrink kept nothing out of context.
	for (const row of compactionSets.rows) {
		const saved = Math.max(0, row.tokens_before - row.tokens_after);
		compaction.savedTokens += saved;
		compaction.savedBytes += saved * BYTES_PER_TOKEN_ESTIMATE;
		compaction.originalBytes += row.tokens_before * BYTES_PER_TOKEN_ESTIMATE;
		compaction.hits += 1;
		bucketFor(row.timestamp).compaction += saved;
	}
	compaction.outputBytes = compaction.originalBytes - compaction.savedBytes;
	compaction.reductionPercent = compaction.originalBytes > 0 ? compaction.savedBytes / compaction.originalBytes : null;

	// The overall reduction is known only while every hit has a known original size.
	const overall: GainSourceTotals = {
		savedTokens: toolResults.savedTokens + compaction.savedTokens,
		savedBytes: toolResults.savedBytes + compaction.savedBytes,
		hits: toolResults.hits + compaction.hits,
		outputBytes: toolResults.hits === 0 ? compaction.outputBytes : 0,
		originalBytes: toolResults.hits === 0 ? compaction.originalBytes : 0,
		reductionPercent: toolResults.hits === 0 ? compaction.reductionPercent : null,
	};

	const timeSeries: GainTimeSeriesPoint[] = Array.from(timeMap.entries())
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([date, bucket]) => ({
			date,
			snapcompact: bucket.snapcompact,
			compaction: bucket.compaction,
			total: bucket.snapcompact + bucket.compaction,
		}));

	const projects = dedupeProjects(new Set([...toolResultSets.projects, ...compactionSets.projects]));

	return {
		overall,
		bySource: { snapcompact: toolResults, compaction },
		timeSeries,
		project: effectiveProject,
		projects,
	};
}
