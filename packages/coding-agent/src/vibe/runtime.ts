import {
	type VibeSessionState,
	type VibeScreenSnapshot,
	type VibeSpawnOutcome,
	type VibeSendOutcome,
	type VibeKillOutcome,
	type VibeWaitOutcome,
} from "../tools/details/vibe";
/**
 * Vibe mode worker-session runtime.
 *
 * Owns the persistent, addressable worker sessions ("CLIs") the vibe director
 * drives. Each worker is a real task-executor subagent with full tool access:
 * spawned once through {@link runSubprocess} (keep-alive), continued
 * turn-by-turn through {@link runSubagentFollowUpTurn}. Between turns the
 * worker lives in the AgentRegistry / AgentLifecycleManager as an adopted idle
 * agent (TTL park + JSONL revive), so its conversation context survives across
 * turns and even across parking.
 *
 * Every turn runs as an AsyncJobManager job, so a completed turn self-delivers
 * into the director's conversation exactly like an async `task` result, and
 * `vibe_wait` can block on the first settling turn with `hub`-wait semantics.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger, prompt, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi, AsyncJobRunResult } from "../async/job-manager";
import { validateAgentAccountPools } from "../config/account-pools";
import { resolveAgentModelSelection } from "../config/model-resolver";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { registerArtifactsDir } from "../internal-urls/registry-helpers";
import { MCPManager } from "../mcp/manager";
import vibeTurnResultTemplate from "../prompts/tools/vibe-turn-result.md" with { type: "text" };
import { AgentLifecycleManager, type PersistedSubagentReviverFactory } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, agentTranscriptStorage, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { SessionManager, SessionPersistenceIndeterminateError } from "../session/session-manager";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { getBundledAgent, getBundledSolutionReviewer } from "../task/agents";
import { isCompletionProbeEnabled } from "../task/completion-probe";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess, softRequestBudgetFor } from "../task/executor";
import { type AgentLaunch, AgentOutputManager, allocateLaunch } from "../task/output-manager";
import { spawnRootSessionId } from "../task/root-session";
import { type AgentDefinition } from "../task/types";
import { type AgentProgress, oneLineLabel, type SingleResult } from "../task/task-details";
import type { ToolSession } from "../tools";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { cfgToolsMaxTimeout } from "../tools/settings";
import { ToolError } from "../tools/tool-errors";
import { calculateTokensPerSecond } from "../utils/token-rate";

import {
	parseLifecycleEvent,
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	VIBE_LIFECYCLE_VERSION,
	type VibeLifecycleBase,
	type VibeLifecycleEvent,
	type VibeSpawnLifecycleEvent,
	type VibeTombstoneReason,
} from "./lifecycle";
import { type VibeCli } from "../tools/details/vibe";

import {
	cfgTaskAgentAccountPools,
	cfgTaskAgentIdleTtlMs,
	cfgTaskAgentModelOverrides,
	cfgTaskMaxRuntimeMs,
} from "../task/settings";
/**
 * CLI flavor → bundled agent type. This IS the model-tier mapping: `sonic`
 * carries `model: "@smol"` (the configured fast/low-latency role) and `task`
 * carries `model: "@task"` (inherits the session's strong model).
 * Resolution goes through {@link resolveAgentModelSelection} exactly like a
 * `task` spawn, so `task.agentModelOverrides` and model-role settings apply.
 */
export const VIBE_CLI_AGENT: Record<VibeCli, string> = {
	fast: "sonic",
	good: "task",
	scan: "scan",
	scout: "scout",
	reviewer: "reviewer",
	tester: "tester",
};

function reviewerOutput(record: VibeRecord) {
	return record.cli === "reviewer"
		? { outputSchema: record.agent.output, outputSchemaSource: "agent" as const }
		: undefined;
}

/** One completed tool call in the per-turn activity trace. */
interface VibeTraceEntry {
	tool: string;
	args: string;
	endMs: number;
}

/** Cap on trace entries retained per turn (the run monitor keeps 5; we widen the window). */
const TURN_TRACE_CAP = 40;
/** Cap on a single rendered trace line. */
const TRACE_LINE_MAX = 120;
/** Default `vibe_wait` windows with and without explicit session IDs (ms). */
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_NAMED_WAIT_TIMEOUT_MS = 10 * 60 * 1_000;
/** Response text cap inside a delivered turn result; full output stays at agent://<id>. */
const RESPONSE_PREVIEW_MAX = 6000;
/** Grace period for Vibe cancellation/release cleanup before teardown detaches (ms). */
const VIBE_TEARDOWN_GRACE_MS = 5_000;

export interface VibeOwnerScope {
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
	/** Instance identity for in-memory parents, whose session IDs may be reused. */
	parentSessionKey?: string;
}

export interface VibeParentSession {
	getAgentId?: () => string | null;
	getSessionId?: () => string | null;
	getSessionFile: () => string | null;
	sessionManager?: ToolSession["sessionManager"] &
		Partial<
			Pick<
				SessionManager,
				"appendModeChange" | "appendEntriesAtomically" | "recoverPersistenceFromCurrentState" | "getStorage"
			>
		>;
	asyncJobManager?: AsyncJobManagerApi;
	settings: ToolSession["settings"];
	getActiveModelString?: () => string | undefined;
	/** Runtime instance identity of the host; distinguishes in-memory parents and rebinds revived workers. */
	parentSessionKey?: string;
	getAgentSession?: ToolSession["getAgentSession"];
	getModelString?: () => string | undefined;
}

interface VibeRestoreCandidate {
	spawn: VibeSpawnLifecycleEvent;
	turnCount: number;
	lastActivityAt: number;
	inFlight: boolean;
	tombstoneReason?: VibeTombstoneReason;
}

interface ResolvedVibeWorker {
	agent: AgentDefinition;
	modelOverride?: string | string[];
	/** Pre-expansion role alias behind {@link modelOverride}, when the worker agent named one. */
	modelRole?: string;
}

interface VibeTurn {
	jobId: string;
	message: string;
	startedAt: number;
	/** Trace of tool calls completed during this turn, oldest first. */
	trace: VibeTraceEntry[];
	/** Total completed tool calls (trace may be narrower than this). */
	toolCount: number;
	/** The run returned but the worker still streams a continuation; `vibe_send` queues instead of steering. */
	settling?: boolean;
	/** Latest completion self-estimate (0–100) of this turn; see `AgentProgress.completionPercent`. */
	completionPercent?: number;
	/** Stage line from the same probe reply as {@link completionPercent}. */
	stage?: string;
}

interface VibeRecord {
	id: string;
	cli: VibeCli;
	/** First-turn tool policy; revival uses the tool policy recorded by the executor. */
	documentWorker?: "research" | "review";
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
	parentSessionKey?: string;
	childSessionFile?: string;
	sessionStorage?: SessionStorage;
	agent: AgentDefinition;
	modelOverride?: string | string[];
	/** Pre-expansion role alias behind {@link modelOverride}, when the worker agent named one. */
	modelRole?: string;
	state: VibeSessionState;
	createdAt: number;
	lastActivityAt: number;
	/** One-line gist of the latest activity (intent, tool, or result preview). */
	lastActivity?: string;
	/** Resolved model display string once known. */
	resolvedModel?: string;
	turn?: VibeTurn;
	/** Live view of the in-flight turn (current tool, intent, streamed text tail). */
	live?: {
		currentTool?: string;
		currentToolArgs?: string;
		lastIntent?: string;
		/** Latest streamed assistant text lines, oldest first. */
		outputTail: string[];
	};
	/** Job id of the most recently settled turn (wait snapshots after settle). */
	lastJobId?: string;
	/** Messages awaiting the next turn, in arrival order. */
	queue: string[];
	queuedTurn?: {
		tryStart: () => void;
		unsubscribe: () => void;
		waiters?: Set<(jobId?: string) => void>;
	};
	turnCount: number;
	killed: boolean;
	/** True while a parent switch is detaching this process-local record without terminating it. */
	suspended: boolean;
	/** True only after a terminal lifecycle event has durably flushed. */
	terminalPersisted: boolean;
}

type VibeTeardownStatus = "pending" | "settled" | "failed";

interface TrackedVibeTeardown {
	promise: Promise<void>;
	status: () => VibeTeardownStatus;
}

/** Observe cleanup without propagating a detached late rejection. */
function trackVibeTeardown(promise: Promise<unknown>, onError: (error: unknown) => void): TrackedVibeTeardown {
	let status: VibeTeardownStatus = "pending";
	return {
		promise: promise.then(
			() => {
				status = "settled";
			},
			error => {
				status = "failed";
				onError(error);
			},
		),
		status: () => status,
	};
}

/** Wait for cleanup only until the caller's shared absolute deadline. */
async function waitForVibeTeardown(tasks: readonly TrackedVibeTeardown[], deadline: number): Promise<boolean> {
	if (tasks.every(task => task.status() !== "pending")) return true;
	const remainingMs = deadline - Date.now();
	if (remainingMs <= 0) return false;
	const timeout = Promise.withResolvers<void>();
	const timer = setTimeout(timeout.resolve, remainingMs);
	timer.unref?.();
	try {
		return await Promise.race([
			Promise.allSettled(tasks.map(task => task.promise)).then(() => true),
			timeout.promise.then(() => false),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Normalize a text fragment to one bounded roster/trace line. */
function firstLine(text: string, max = 100): string {
	return oneLineLabel(text, max);
}

function scopeKey(scope: VibeOwnerScope, id: string): string {
	return `${scope.parentSessionId}\0${scope.parentSessionFile ?? scope.parentSessionKey ?? ""}\0${scope.ownerId}\0${id}`;
}

function matchesScope(candidate: VibeOwnerScope, scope: VibeOwnerScope): boolean {
	return (
		candidate.ownerId === scope.ownerId &&
		candidate.parentSessionId === scope.parentSessionId &&
		candidate.parentSessionFile === scope.parentSessionFile &&
		(scope.parentSessionFile !== null || candidate.parentSessionKey === scope.parentSessionKey)
	);
}
/** Merge the monitor's rolling `recentTools` window (newest first) into the per-turn trace (oldest first). */
function mergeTrace(turn: VibeTurn, progress: AgentProgress): void {
	turn.toolCount = progress.toolCount;
	for (let i = progress.recentTools.length - 1; i >= 0; i--) {
		const entry = progress.recentTools[i];
		if (turn.trace.some(seen => seen.endMs === entry.endMs && seen.tool === entry.tool && seen.args === entry.args)) {
			continue;
		}
		turn.trace.push({ tool: entry.tool, args: entry.args, endMs: entry.endMs });
		if (turn.trace.length > TURN_TRACE_CAP) turn.trace.shift();
	}
}

/** Thrown from a turn job body so the job manager marks the job failed while carrying the formatted result. */
export class VibeTurnError extends Error {}

/**
 * Process-global registry of vibe worker sessions, scoped by both owner agent
 * id and stable parent session id. Persisted lifecycle events rebuild idle
 * records after a process restart; live turn jobs remain process-local.
 */
export class VibeSessionRegistry {
	static #global: VibeSessionRegistry | undefined;

	static global(): VibeSessionRegistry {
		if (!VibeSessionRegistry.#global) {
			VibeSessionRegistry.#global = new VibeSessionRegistry();
		}
		return VibeSessionRegistry.#global;
	}

	/** Reset the global registry. Test-only. */
	static resetGlobalForTests(): void {
		VibeSessionRegistry.#global = undefined;
	}

	/**
	 * Insert a bare worker record without the spawn machinery. Test-only —
	 * lets focused runtime tests attach an optional synthetic in-flight job.
	 * Keyed like a real spawn in the `test-parent-session` scope (null file), so
	 * id lookups (`vibe_wait` with named sessions, `vibe_kill`) resolve.
	 */
	registerRecordForTests(record: {
		id: string;
		cli?: VibeCli;
		ownerId: string;
		state?: VibeSessionState;
		killed?: boolean;
		jobId?: string;
	}): void {
		const now = Date.now();
		const scope: VibeOwnerScope = {
			ownerId: record.ownerId,
			parentSessionId: "test-parent-session",
			parentSessionFile: null,
		};
		this.#records.set(scopeKey(scope, record.id), {
			id: record.id,
			cli: record.cli ?? "fast",
			...scope,
			agent: getBundledAgent("sonic")!,
			state: record.state ?? "running",
			createdAt: now,
			lastActivityAt: now,
			turn: record.jobId
				? { jobId: record.jobId, message: "test turn", startedAt: now, trace: [], toolCount: 0 }
				: undefined,
			queue: [],
			turnCount: 0,
			killed: record.killed ?? false,
			suspended: false,
			terminalPersisted: false,
		});
	}

	readonly #records = new Map<string, VibeRecord>();
	readonly #blockingWaits = new WeakMap<AgentSessionHandle, Map<string, () => boolean>>();
	readonly #terminationTails = new Map<string, Promise<void>>();
	readonly #terminatedScopes = new Set<string>();
	readonly #exitHolds = new Map<string, number>();
	readonly #pendingWorkerTeardown = new Map<string, Set<Promise<void>>>();
	readonly #pendingSpawns = new Map<string, number>();
	#teardownGraceMs = VIBE_TEARDOWN_GRACE_MS;

	/** Override the teardown grace period for deterministic lifecycle tests. */
	setTeardownGraceForTesting(timeoutMs: number): void {
		this.#teardownGraceMs = Math.max(1, timeoutMs);
	}

	ownerScope(session: VibeParentSession): VibeOwnerScope {
		const parentSessionId = session.getSessionId?.();
		if (!parentSessionId) {
			throw new ToolError("Vibe sessions require a stable parent session id.");
		}
		const parentSessionFile = session.getSessionFile();
		const parentSessionKey = parentSessionFile
			? undefined
			: (session.parentSessionKey ?? session.getAgentSession?.()?.instanceKey);
		return {
			ownerId: session.getAgentId?.() ?? MAIN_AGENT_ID,
			parentSessionId,
			parentSessionFile: parentSessionFile ? path.resolve(parentSessionFile) : null,
			parentSessionKey,
		};
	}

	/** Re-open spawn admission after an explicit Vibe-mode entry. */
	activateScope(scope: VibeOwnerScope): void {
		this.#terminatedScopes.delete(scopeKey(scope, ""));
	}

	/** Fence new work as soon as Team exit is confirmed, before aborting the parent or awaiting persistence. */
	holdTurnAdmissionForExit(scope: VibeOwnerScope): Disposable {
		const key = scopeKey(scope, "");
		this.#exitHolds.set(key, (this.#exitHolds.get(key) ?? 0) + 1);
		return {
			[Symbol.dispose]: () => {
				const remaining = this.#exitHolds.get(key)! - 1;
				if (remaining > 0) {
					this.#exitHolds.set(key, remaining);
					return;
				}
				this.#exitHolds.delete(key);
				if (this.#terminatedScopes.has(key)) return;
				// A recoverable exit error leaves the mode active, including its queued work.
				for (const record of this.#records.values()) {
					if (matchesScope(record, scope)) record.queuedTurn?.tryStart();
				}
			},
		};
	}

	#assertTurnAdmission(scope: VibeOwnerScope): void {
		const key = scopeKey(scope, "");
		if (this.#exitHolds.has(key)) throw new ToolError("Team mode is exiting; no new worker turns can start.");
		if (this.#terminatedScopes.has(key)) {
			throw new ToolError("Vibe mode has exited; enter Vibe mode again before starting a worker turn.");
		}
	}

	async #withTerminationLock<T>(scope: VibeOwnerScope, operation: () => Promise<T>): Promise<T> {
		const key = scopeKey(scope, "");
		const predecessor = this.#terminationTails.get(key) ?? Promise.resolve();
		const released = Promise.withResolvers<void>();
		const tail = predecessor.then(() => released.promise);
		this.#terminationTails.set(key, tail);
		await predecessor;
		try {
			return await operation();
		} finally {
			released.resolve();
			if (this.#terminationTails.get(key) === tail) this.#terminationTails.delete(key);
		}
	}

	#resolveWorker(session: VibeParentSession, cli: VibeCli): ResolvedVibeWorker {
		const agentName = VIBE_CLI_AGENT[cli];
		const agent = getBundledAgent(agentName);
		if (!agent) {
			throw new ToolError(`Bundled agent "${agentName}" for vibe cli "${cli}" is unavailable.`);
		}
		const agentModelOverrides = cfgTaskAgentModelOverrides.get(session.settings);
		// Same contract as the task spawn path: the expansion discards the role
		// alias (`@task`, `@smol`), so patterns and role identity come from one
		// call — the child's inherited retry-fallback chain is keyed off the role.
		const { patterns, role } = resolveAgentModelSelection({
			settingsOverride: agentModelOverrides[agentName],
			agentModel: agent.model,
			settings: session.settings,
			activeModelPattern: session.getActiveModelString?.(),
			fallbackModelPattern: session.getModelString?.(),
		});
		return { agent, modelOverride: patterns, modelRole: role };
	}

	async #appendLifecycleEvent(
		session: VibeParentSession,
		event: VibeLifecycleEvent,
		expectedParentSessionFile: string | null,
	): Promise<boolean> {
		if (!expectedParentSessionFile || !session.sessionManager) return false;
		const matchesCurrentScope = (): boolean => {
			const currentSessionFile = session.getSessionFile();
			return (
				session.getSessionId?.() === event.parentSessionId &&
				(session.getAgentId?.() ?? MAIN_AGENT_ID) === event.ownerId &&
				currentSessionFile !== null &&
				path.resolve(currentSessionFile) === expectedParentSessionFile
			);
		};
		if (!matchesCurrentScope()) return false;
		await session.sessionManager.ensureOnDisk();
		if (!matchesCurrentScope()) return false;
		session.sessionManager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, event);
		await session.sessionManager.flush();
		return true;
	}

	#eventBase(record: VibeRecord): VibeLifecycleBase {
		return {
			version: VIBE_LIFECYCLE_VERSION,
			id: record.id,
			ownerId: record.ownerId,
			parentSessionId: record.parentSessionId,
		};
	}

	async #appendTombstone(
		session: VibeParentSession,
		record: VibeRecord,
		reason: VibeTombstoneReason,
	): Promise<boolean> {
		return this.#appendLifecycleEvent(
			session,
			{
				...this.#eventBase(record),
				action: "tombstone",
				reason,
			},
			record.parentSessionFile,
		);
	}

	#hasInMemoryTombstone(session: VibeParentSession, record: VibeRecord): boolean {
		let terminalReason: VibeTombstoneReason | undefined;
		for (const entry of session.sessionManager?.getEntries() ?? []) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (
				!event ||
				event.id !== record.id ||
				event.ownerId !== record.ownerId ||
				event.parentSessionId !== record.parentSessionId
			) {
				continue;
			}
			if (event.action === "tombstone") terminalReason = event.reason;
			else if (event.action === "tombstone-revoked" && terminalReason === "mode-exit") terminalReason = undefined;
		}
		return terminalReason !== undefined;
	}

	async #persistModeExit(
		session: VibeParentSession,
		scope: VibeOwnerScope,
		records: readonly VibeRecord[],
		persistedWorkers?: ReadonlyMap<string, VibeSpawnLifecycleEvent>,
	): Promise<void> {
		const pending = records.filter(record => !record.terminalPersisted);
		const sessionManager = session.sessionManager;
		if (!sessionManager) {
			if (pending.some(record => record.childSessionFile)) {
				throw new ToolError("Vibe mode exit cannot persist worker tombstones without the parent session manager.");
			}
			for (const record of pending) record.terminalPersisted = true;
			return;
		}
		const currentScope = this.ownerScope(session);
		if (!matchesScope(currentScope, scope)) {
			throw new ToolError("Vibe parent session changed before mode exit could be persisted.");
		}
		const parentSessionFile = currentScope.parentSessionFile;
		const persistedPending = pending.filter(record => record.childSessionFile !== undefined);
		for (const record of persistedPending) {
			if (
				!parentSessionFile ||
				path.resolve(parentSessionFile.slice(0, -6), `${record.id}.jsonl`) !== record.childSessionFile
			) {
				throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
			}
		}
		const appendEntriesAtomically = sessionManager.appendEntriesAtomically;
		if (!appendEntriesAtomically) {
			throw new ToolError("Vibe mode exit requires atomic parent-session persistence.");
		}
		await appendEntriesAtomically.call(sessionManager, () => {
			const appendTombstone = (worker: VibeLifecycleBase) => {
				sessionManager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
					version: VIBE_LIFECYCLE_VERSION,
					id: worker.id,
					ownerId: worker.ownerId,
					parentSessionId: worker.parentSessionId,
					action: "tombstone",
					reason: "mode-exit",
				});
			};
			for (const record of persistedPending) appendTombstone(this.#eventBase(record));
			if (persistedWorkers) for (const spawn of persistedWorkers.values()) appendTombstone(spawn);
			sessionManager.appendModeChange?.("none");
		});
		for (const record of pending) record.terminalPersisted = true;
	}

	#manager(session: ToolSession): AsyncJobManagerApi {
		const manager = session.asyncJobManager;
		if (!manager) {
			throw new ToolError("Vibe sessions require async execution (no background job manager is available).");
		}
		return manager;
	}

	#record(scope: VibeOwnerScope, id: string): VibeRecord {
		const record = this.#records.get(scopeKey(scope, id.trim()));
		if (!record || !matchesScope(record, scope)) {
			const roster = this.#listIds(scope);
			throw new ToolError(
				`Unknown vibe session "${id}".${roster.length > 0 ? ` Active sessions: ${roster.join(", ")}` : " No sessions — spawn one with vibe_spawn."}`,
			);
		}
		return record;
	}

	#registeredAgent(record: VibeRecord): AgentRef | undefined {
		const ref = AgentRegistry.global().get(record.id);
		if (ref?.kind !== "sub" || ref.parentId !== record.ownerId) return undefined;
		if (record.parentSessionKey !== undefined && ref.parentSessionKey !== record.parentSessionKey) return undefined;
		if (agentTranscriptStorage(ref) !== record.sessionStorage) return undefined;
		if (record.childSessionFile && ref.sessionFile !== record.childSessionFile) return undefined;
		return ref;
	}

	#listIds(scope: VibeOwnerScope): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (matchesScope(record, scope) && record.state !== "dead") ids.push(record.id);
		}
		return ids;
	}

	hasActiveWork(scope: VibeOwnerScope): boolean {
		if (this.#pendingSpawns.has(scopeKey(scope, ""))) return true;
		for (const record of this.#records.values()) {
			if (!matchesScope(record, scope) || record.state === "dead") continue;
			if (record.state === "starting" || record.turn || record.queue.length > 0) return true;
			const worker = this.#registeredAgent(record);
			if (worker && AgentRegistry.global().isRunning(worker)) return true;
		}
		return false;
	}

	/** Ids of every live worker owned by `ownerId`, across all parent scopes (status-line tok/s aggregation). */
	listIdsByOwner(ownerId: string): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (record.ownerId === ownerId && record.state !== "dead") ids.push(record.id);
		}
		return ids;
	}

	/**
	 * Live screen snapshots for rich rendering (the "TV wall"): one entry per
	 * session in creation order, carrying the in-flight turn's trace, current
	 * tool, and streamed text tail. All strings are one-line sanitized here so
	 * renderers can print them verbatim.
	 */
	screens(session: ToolSession, ids?: string[]): VibeScreenSnapshot[] {
		const scope = this.ownerScope(session);
		const wanted = ids?.length ? new Set(ids.map(id => id.trim())) : undefined;
		const records: VibeRecord[] = [];
		for (const record of this.#records.values()) {
			if (!matchesScope(record, scope)) continue;
			if (wanted && !wanted.has(record.id)) continue;
			records.push(record);
		}
		// Stable TV-wall ordering: spawn order, not activity order.
		records.sort((a, b) => a.createdAt - b.createdAt);
		return records.map(record => ({
			id: record.id,
			cli: record.cli,
			state: record.state,
			killed: record.killed,
			model: record.resolvedModel,
			turns: record.turnCount,
			queued: record.queue.length,
			turnStartedAt: record.turn?.startedAt,
			turnMessage: record.turn ? firstLine(record.turn.message, 80) : undefined,
			completionPercent: record.turn?.completionPercent,
			stage: record.turn?.stage ? firstLine(record.turn.stage, 80) : undefined,
			currentTool: record.live?.currentTool,
			currentToolArgs: record.live?.currentToolArgs ? firstLine(record.live.currentToolArgs, 60) : undefined,
			lastIntent: record.live?.lastIntent ? firstLine(record.live.lastIntent, 80) : undefined,
			trace: record.turn
				? record.turn.trace
						.slice(-6)
						.map(entry => firstLine(`${entry.tool}${entry.args ? `(${entry.args})` : ""}`, TRACE_LINE_MAX))
				: [],
			outputTail: (record.live?.outputTail ?? []).map(line => firstLine(line, 100)),
			lastActivity: record.queuedTurn ? "queued for the next available background slot" : record.lastActivity,
			lastActivityAt: record.lastActivityAt,
		}));
	}

	#persistedIds(session: VibeParentSession, scope: VibeOwnerScope): Set<string> {
		const ids = new Set<string>();
		for (const entry of session.sessionManager?.getEntries() ?? []) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (event?.ownerId === scope.ownerId && event.parentSessionId === scope.parentSessionId) ids.add(event.id);
		}
		for (const record of this.#records.values()) {
			if (matchesScope(record, scope)) ids.add(record.id);
		}
		return ids;
	}

	async #resolvePersistedChild(
		parentSessionFile: string,
		spawn: VibeSpawnLifecycleEvent,
		sessionStorage: SessionStorage | undefined,
		options?: { requireAgentMatch?: boolean },
	): Promise<string | undefined> {
		if (options?.requireAgentMatch !== false && spawn.agent !== VIBE_CLI_AGENT[spawn.cli]) return undefined;
		if (!/^[A-Za-z0-9_-]+$/.test(spawn.id) || spawn.childSessionFile !== `${spawn.id}.jsonl`) return undefined;
		const artifactsDir = path.resolve(parentSessionFile.slice(0, -6));
		const childSessionFile = path.resolve(artifactsDir, spawn.childSessionFile);
		const relative = path.relative(artifactsDir, childSessionFile);
		if (!relative || path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`) || relative === "..") {
			return undefined;
		}
		try {
			const persisted = await SessionManager.peekSessionInit(childSessionFile, sessionStorage);
			return persisted?.init ? childSessionFile : undefined;
		} catch {
			return undefined;
		}
	}

	#trackAgentRelease(id: string, ref: AgentRef, action: "detach" | "release"): TrackedVibeTeardown {
		return trackVibeTeardown(AgentLifecycleManager.global().release(id, ref), error => {
			logger.warn(`vibe: failed to ${action} worker session`, {
				id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	#finishAgentRelease(id: string, ref: AgentRef, task: TrackedVibeTeardown, action: "detach" | "release"): void {
		if (task.status() === "settled") return;
		if (task.status() === "pending") {
			logger.warn(`vibe: timed out waiting to ${action} worker session; detaching registry ref`, { id });
		}
		AgentRegistry.global().unregister(id, ref);
	}

	#trackWorkerTeardown(scope: VibeOwnerScope, completion: Promise<void>): void {
		const key = scopeKey(scope, "");
		let pending = this.#pendingWorkerTeardown.get(key);
		if (!pending) this.#pendingWorkerTeardown.set(key, (pending = new Set()));
		pending.add(completion);
		const remove = () => {
			pending.delete(completion);
			if (pending.size === 0) this.#pendingWorkerTeardown.delete(key);
		};
		void completion.then(remove, remove);
	}

	/** A destructive parent operation cannot leave worker cleanup running against the old session. */
	async waitForWorkerTeardown(scope: VibeOwnerScope): Promise<void> {
		const key = scopeKey(scope, "");
		let pending: Set<Promise<void>> | undefined;
		while ((pending = this.#pendingWorkerTeardown.get(key))) {
			await Promise.allSettled(pending);
		}
	}

	async #releaseRefWithinDeadline(
		id: string,
		ref: AgentRef,
		deadline: number,
		action: "detach" | "release",
		scope?: VibeOwnerScope,
	): Promise<void> {
		const task = this.#trackAgentRelease(id, ref, action);
		if (!(await waitForVibeTeardown([task], deadline)) && scope) this.#trackWorkerTeardown(scope, task.promise);
		this.#finishAgentRelease(id, ref, task, action);
	}

	#trackJobSettlement(record: VibeRecord, job: AsyncJob): TrackedVibeTeardown {
		return trackVibeTeardown(job.promise, error => {
			logger.warn("vibe: cancelled worker turn cleanup failed", {
				id: record.id,
				jobId: job.id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	async #markTerminalRef(
		id: string,
		ownerId: string,
		childSessionFile: string,
		sessionStorage: SessionStorage | undefined,
		expected?: AgentRef | null,
		teardownDeadline?: number,
		scope?: VibeOwnerScope,
	): Promise<void> {
		const registry = AgentRegistry.global();
		const existing = registry.get(id);
		if (expected !== undefined && existing !== undefined && existing !== expected) return;
		if (
			existing &&
			(existing.kind !== "sub" ||
				existing.parentId !== ownerId ||
				existing.sessionFile !== childSessionFile ||
				agentTranscriptStorage(existing) !== sessionStorage)
		) {
			return;
		}
		if (existing?.status === "aborted" && !existing.session) return;
		if (existing && !registry.setStatus(id, "aborted", existing)) return;
		if (existing && teardownDeadline !== undefined) {
			await this.#releaseRefWithinDeadline(id, existing, teardownDeadline, "release", scope);
		} else if (existing && AgentLifecycleManager.global().has(id, existing)) {
			await AgentLifecycleManager.global().release(id, existing);
		} else if (existing?.session) {
			await existing.session.dispose();
		}
		const current = registry.get(id);
		if (current && current !== existing) return;
		if (current) registry.unregister(id, current);
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: ownerId,
			session: null,
			sessionFile: childSessionFile,
			sessionStorage,
			status: "aborted",
		});
	}

	#readPersistedLifecycle(session: VibeParentSession, scope: VibeOwnerScope) {
		const allSpawns = new Map<string, VibeSpawnLifecycleEvent>();
		const terminalIntents = new Map<string, VibeTombstoneReason>();
		for (const entry of session.sessionManager?.getEntries() ?? []) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (!event || event.ownerId !== scope.ownerId || event.parentSessionId !== scope.parentSessionId) continue;
			if (event.action === "spawn") allSpawns.set(event.id, event);
			else if (event.action === "tombstone") terminalIntents.set(event.id, event.reason);
			else if (event.action === "tombstone-revoked" && terminalIntents.get(event.id) === "mode-exit") {
				terminalIntents.delete(event.id);
			}
		}
		return { allSpawns, terminalIntents };
	}

	/** Reconcile resumable and terminal workers from the persisted parent journal. */
	async rehydrate(session: VibeParentSession, revive?: PersistedSubagentReviverFactory): Promise<number> {
		const sessionFile = session.getSessionFile();
		const sessionManager = session.sessionManager;
		if (!sessionFile || !sessionManager) return 0;
		const sessionStorage = customSessionStorage(sessionManager.getStorage?.());
		const scope = this.ownerScope(session);
		const { allSpawns, terminalIntents } = this.#readPersistedLifecycle(session, scope);

		const candidates = new Map<string, VibeRestoreCandidate>();
		for (const entry of sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (!event || event.ownerId !== scope.ownerId || event.parentSessionId !== scope.parentSessionId) continue;
			const eventTime = Date.parse(entry.timestamp);
			if (event.action === "spawn") {
				candidates.set(event.id, {
					spawn: event,
					turnCount: 0,
					lastActivityAt: Number.isFinite(eventTime) ? eventTime : event.createdAt,
					inFlight: false,
				});
				continue;
			}
			const candidate = candidates.get(event.id);
			if (!candidate) continue;
			candidate.lastActivityAt = Number.isFinite(eventTime) ? eventTime : candidate.lastActivityAt;
			if (event.action === "turn-started" && event.turn >= candidate.turnCount) {
				candidate.turnCount = event.turn;
				candidate.inFlight = true;
			} else if (event.action === "turn-settled" && event.turn >= candidate.turnCount) {
				candidate.turnCount = event.turn;
				candidate.inFlight = false;
			} else if (event.action === "tombstone") {
				candidate.tombstoneReason = event.reason;
			} else if (event.action === "tombstone-revoked" && candidate.tombstoneReason === "mode-exit") {
				candidate.tombstoneReason = undefined;
			}
		}

		for (const id of terminalIntents.keys()) {
			const spawn = allSpawns.get(id);
			if (!spawn) continue;
			const childSessionFile = await this.#resolvePersistedChild(sessionFile, spawn, sessionStorage, {
				requireAgentMatch: false,
			});
			if (!childSessionFile) continue;
			await this.#markTerminalRef(id, scope.ownerId, childSessionFile, sessionStorage);
			this.#records.delete(scopeKey(scope, id));
		}

		let restored = 0;
		const registry = AgentRegistry.global();
		for (const candidate of candidates.values()) {
			const { spawn } = candidate;
			if (candidate.tombstoneReason || terminalIntents.has(spawn.id) || candidate.turnCount < 1) continue;
			const childSessionFile = await this.#resolvePersistedChild(sessionFile, spawn, sessionStorage);
			if (!childSessionFile) continue;
			const key = scopeKey(scope, spawn.id);
			if (this.#records.has(key)) continue;
			const existing = registry.get(spawn.id);
			// A ref rebuilt from the transcript on disk carries no runtime spawner
			// identity. This parent's lifecycle event and the child transcript above
			// already prove the worker is ours, so it is resumable; the rebind below
			// keeps later sends resolving to this parent session.
			const existingIsResumable =
				existing?.kind === "sub" &&
				existing.parentId === scope.ownerId &&
				existing.sessionFile === childSessionFile &&
				(session.parentSessionKey === undefined ||
					existing.parentSessionKey === session.parentSessionKey ||
					(existing.parentSessionKey === undefined && existing.session === null)) &&
				agentTranscriptStorage(existing) === sessionStorage &&
				(existing.status === "idle" || existing.status === "parked");
			const blockedByCollision = Boolean(existing && !existingIsResumable);
			const { agent, modelOverride, modelRole } = this.#resolveWorker(session, spawn.cli);
			let ref: AgentRef;
			if (!existing) {
				ref = registry.register({
					id: spawn.id,
					displayName: spawn.id,
					kind: "sub",
					parentId: scope.ownerId,
					parentSessionKey: session.parentSessionKey,
					session: null,
					sessionFile: childSessionFile,
					sessionStorage,
					status: "parked",
				});
			} else if (
				existingIsResumable &&
				existing.session === null &&
				existing.parentSessionKey === undefined &&
				session.parentSessionKey !== undefined
			) {
				ref = registry.register({ ...existing, sessionStorage, parentSessionKey: session.parentSessionKey });
			} else {
				ref = existing;
			}
			if (revive && !blockedByCollision && ref.status === "parked") {
				const lifecycle = AgentLifecycleManager.global();
				if (!lifecycle.has(ref.id, ref)) {
					// Bind to the worker, not the process default: the parent may use a private registry.
					lifecycle.adopt(
						ref.id,
						{
							idleTtlMs: Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(session.settings)) || 0),
							revive: async expected => {
								const restore = await revive(expected);
								if (typeof restore === "function") return restore(expected);
								const reason = restore ? `: ${restore.refused}` : ".";
								throw new ToolError(`Vibe worker "${expected.id}" cannot be resumed${reason}`);
							},
						},
						ref,
					);
				}
			}
			this.#records.set(key, {
				id: spawn.id,
				cli: spawn.cli,
				ownerId: scope.ownerId,
				parentSessionId: scope.parentSessionId,
				parentSessionFile: scope.parentSessionFile,
				parentSessionKey: session.parentSessionKey,
				childSessionFile,
				sessionStorage,
				agent,
				modelOverride,
				modelRole,
				state: "idle",
				createdAt: spawn.createdAt,
				lastActivityAt: candidate.lastActivityAt,
				lastActivity: blockedByCollision
					? "blocked by an agent id collision"
					: candidate.inFlight
						? `turn ${candidate.turnCount} interrupted by process restart`
						: undefined,
				queue: [],
				turnCount: candidate.turnCount,
				killed: false,
				suspended: false,
				terminalPersisted: false,
			});
			restored++;
		}
		return restored;
	}

	#hasLiveWorkerId(id: string): boolean {
		const key = id.toLowerCase();
		for (const worker of this.#records.values()) {
			if (worker.state !== "dead" && worker.id.toLowerCase() === key) return true;
		}
		return false;
	}

	/** Spawn a persistent worker session and start its first turn in the background. */
	async spawn(session: ToolSession, args: { cli: VibeCli; name?: string; prompt: string }): Promise<VibeSpawnOutcome> {
		const scope = this.ownerScope(session);
		const key = scopeKey(scope, "");
		this.#pendingSpawns.set(key, (this.#pendingSpawns.get(key) ?? 0) + 1);
		try {
			return await this.#withTerminationLock(scope, () => this.#spawnLocked(session, scope, args));
		} finally {
			const remaining = this.#pendingSpawns.get(key)! - 1;
			if (remaining === 0) this.#pendingSpawns.delete(key);
			else this.#pendingSpawns.set(key, remaining);
		}
	}

	async #spawnLocked(
		session: ToolSession,
		scope: VibeOwnerScope,
		args: { cli: VibeCli; name?: string; prompt: string },
	): Promise<VibeSpawnOutcome> {
		this.#assertTurnAdmission(scope);
		const manager = this.#manager(session);
		const { agent, modelOverride, modelRole } = this.#resolveWorker(session, args.cli);
		const mode = session.getVibeModeState?.();
		const solution = mode?.enabled === true && mode.workModeId === "solution";
		const documentWorker =
			args.cli === "scan" || (solution && args.cli === "scout")
				? "research"
				: solution && args.cli === "reviewer"
					? "review"
					: undefined;
		if (!session.agentOutputManager) {
			session.agentOutputManager = new AgentOutputManager(session.getArtifactsDir ?? (() => null), {
				sessionStorage: session.sessionManager?.getStorage?.(),
				settings: session.settings,
			});
		}
		const reservedIds = this.#persistedIds(session, scope);
		// Keep the allocator's case-insensitive protection for already registered IDs.
		for (const ref of AgentRegistry.global().list()) reservedIds.add(ref.id);
		await session.agentOutputManager.reserve(reservedIds);
		let launch = await allocateLaunch(session.agentOutputManager, args.name);
		while (this.#hasLiveWorkerId(launch.id)) {
			launch.release();
			launch = await allocateLaunch(session.agentOutputManager, args.name);
		}
		const { id } = launch;
		const key = scopeKey(scope, id);
		let record: VibeRecord | undefined;
		let handedOff = false;
		try {
			this.#assertTurnAdmission(scope);
			const parentSessionFile = scope.parentSessionFile;
			const childSessionName = `${id}.jsonl`;
			const childSessionFile = parentSessionFile
				? path.resolve(parentSessionFile.slice(0, -6), childSessionName)
				: undefined;
			const createdAt = Date.now();
			record = {
				id,
				cli: args.cli,
				documentWorker,
				ownerId: scope.ownerId,
				parentSessionId: scope.parentSessionId,
				parentSessionFile,
				parentSessionKey: scope.parentSessionKey ?? session.getAgentSession?.()?.instanceKey,
				childSessionFile,
				sessionStorage: childSessionFile ? customSessionStorage(session.sessionManager?.getStorage?.()) : undefined,
				agent,
				modelOverride,
				modelRole,
				state: "starting",
				createdAt,
				lastActivityAt: createdAt,
				queue: [],
				turnCount: 0,
				killed: false,
				suspended: false,
				terminalPersisted: false,
			};
			this.#records.set(key, record);
			if (childSessionFile) {
				const spawnPersisted = await this.#appendLifecycleEvent(
					session,
					{
						...this.#eventBase(record),
						action: "spawn",
						cli: args.cli,
						agent: agent.name,
						childSessionFile: childSessionName,
						createdAt,
					},
					record.parentSessionFile,
				);
				if (!spawnPersisted) throw new ToolError("Vibe parent session changed before the worker could start.");
			}
			const jobId = this.#registerTurnJob(session, manager, record, args.prompt, launch);
			handedOff = true;
			return { id, jobId };
		} catch (error) {
			if (!record) throw error;
			record.killed = true;
			record.state = "dead";
			record.lastActivityAt = Date.now();
			record.lastActivity = "spawn failed";
			if (record.childSessionFile) {
				// A rejected terminal write leaves this dead record in the map so mode exit can retry it.
				record.terminalPersisted = await this.#appendTombstone(session, record, "spawn-failed");
				if (!record.terminalPersisted) {
					throw new ToolError("Vibe parent session changed before spawn failure could be persisted.");
				}
			}
			this.#records.delete(key);
			throw error;
		} finally {
			if (!handedOff) launch.release();
		}
	}

	/**
	 * Steer a streaming worker, queue behind an in-flight or waiting turn,
	 * or start a new turn on an idle worker.
	 */
	async send(session: ToolSession, args: { session: string; message: string }): Promise<VibeSendOutcome> {
		const scope = this.ownerScope(session);
		this.#assertTurnAdmission(scope);
		const record = this.#record(scope, args.session);
		if (record.state === "dead") {
			throw new ToolError(`Vibe session "${record.id}" is dead. Spawn a new one with vibe_spawn.`);
		}
		const message = args.message.trim();
		if (!message) throw new ToolError("Message must not be empty.");
		const registered = this.#registeredAgent(record);
		if (AgentRegistry.global().get(record.id) && !registered) {
			throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
		}

		if (record.turn || record.queuedTurn) {
			const live = registered?.session;
			// Steer only into the run this turn drives; never jump ahead of a queued follow-up.
			if (record.turn && live?.isStreaming && !record.turn.settling) {
				await live.steer(message, undefined, { attribution: "agent" });
				record.lastActivityAt = Date.now();
				return { id: record.id, mode: "steered" };
			}
			record.queue.push(message);
			record.lastActivityAt = Date.now();
			record.queuedTurn?.tryStart();
			return { id: record.id, mode: "queued" };
		}

		if (!registered || (registered.status !== "idle" && registered.status !== "parked")) {
			throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
		}

		const manager = this.#manager(session);
		const jobId = this.#registerTurnJob(session, manager, record, message);
		return { id: record.id, mode: "turn", jobId };
	}

	/** Whether the session's only executing tools are waits blocked on pause-gated workers. */
	isBlockedOnPausedWorkers(session: AgentSessionHandle): boolean {
		const waits = this.#blockingWaits.get(session);
		if (!waits?.size) return false;
		const pending = session.agent.state.pendingToolCalls;
		if (pending.size === 0) return false;
		for (const id of pending) {
			if (!waits.get(id)?.()) return false;
		}
		return true;
	}

	/**
	 * Block until one watched session's in-flight turn settles, the timeout
	 * elapses, or `signal` aborts — `hub` wait semantics. Settled turns are
	 * acknowledged against the job manager so their results are not delivered
	 * a second time as async follow-ups.
	 */
	async wait(
		session: ToolSession,
		args: {
			sessions?: string[];
			timeoutMs?: number;
			signal?: AbortSignal;
			toolCallId?: string;
		},
	): Promise<VibeWaitOutcome> {
		const scope = this.ownerScope(session);
		const manager = this.#manager(session);
		// Named sessions can report a retained result when idle; the no-args
		// form watches only sessions with active or queued work.
		const watched = args.sessions?.length
			? args.sessions.map(id => this.#record(scope, id))
			: [...this.#records.values()].filter(
					record => matchesScope(record, scope) && (record.turn || record.queuedTurn),
				);

		// Snapshot each watched job at entry: a queued follow-up may start as
		// soon as this job settles. Re-reading record.turn after the race would
		// drop the watched result whose async delivery we temporarily suppressed.
		const snapshots: Array<{ record: VibeRecord; jobId: string }> = [];
		const queuedTurns: Array<{ record: VibeRecord; turn: NonNullable<VibeRecord["queuedTurn"]> }> = [];
		for (const record of watched) {
			if (!record.turn && record.queuedTurn) {
				queuedTurns.push({ record, turn: record.queuedTurn });
				continue;
			}
			const jobId = record.turn?.jobId ?? record.lastJobId;
			if (jobId) snapshots.push({ record, jobId });
		}

		const collectSettled = (): VibeWaitOutcome["settled"] => {
			const settled: VibeWaitOutcome["settled"] = [];
			for (const { record, jobId } of snapshots) {
				const job = manager.getJob(jobId);
				if (!job || job.status === "running") continue;
				settled.push({
					id: record.id,
					jobId,
					status: job.status,
					resultText: job.resultText ?? job.errorText ?? "(no output)",
				});
			}
			return settled;
		};

		const runningTurns: Array<{ record: VibeRecord; job: AsyncJob }> = [];
		for (const { record, jobId } of snapshots) {
			const job = manager.getJob(jobId);
			if (job?.status === "running") runningTurns.push({ record, job });
		}

		const cancelledBeforeStart: VibeWaitOutcome["settled"] = [];
		let waitEndedByTimeout = false;
		if ((runningTurns.length > 0 || queuedTurns.length > 0) && collectSettled().length === 0) {
			let timeoutMs = args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
			if (args.timeoutMs === undefined && args.sessions?.length) {
				const maxTimeoutSeconds = cfgToolsMaxTimeout.get(session.settings);
				timeoutMs =
					maxTimeoutSeconds > 0
						? Math.min(DEFAULT_NAMED_WAIT_TIMEOUT_MS, maxTimeoutSeconds * 1_000)
						: DEFAULT_NAMED_WAIT_TIMEOUT_MS;
			}
			const watchedJobIds = runningTurns.map(({ job }) => job.id);
			manager.watchJobs(watchedJobIds);
			const { promise: timeoutPromise, resolve: timeoutResolve } = Promise.withResolvers<"timeout">();
			const timeoutHandle = setTimeout(() => timeoutResolve("timeout"), Math.max(1, Math.trunc(timeoutMs)));
			const racePromises: Array<Promise<"settled" | "timeout" | "aborted">> = [
				...runningTurns.map(({ job }) => job.promise.then(() => "settled" as const)),
				timeoutPromise,
			];
			let awaitingAdmission = queuedTurns.length;
			const queuedCleanups = queuedTurns.map(({ record, turn }) => {
				const settled = Promise.withResolvers<"settled">();
				const listener = (jobId?: string) => {
					awaitingAdmission--;
					if (jobId === undefined) {
						cancelledBeforeStart.push({
							id: record.id,
							status: "cancelled",
							resultText: "Queued follow-up was cancelled before it started.",
						});
					}
					const job = jobId === undefined ? undefined : manager.getJob(jobId);
					if (!job) {
						settled.resolve("settled");
						return;
					}
					snapshots.push({ record, jobId: job.id });
					runningTurns.push({ record, job });
					watchedJobIds.push(job.id);
					manager.watchJobs([job.id]);
					settled.resolve(job.promise.then(() => "settled" as const));
				};
				const waiters = (turn.waiters ??= new Set());
				waiters.add(listener);
				racePromises.push(settled.promise);
				return () => waiters.delete(listener);
			});
			let abortCleanup: (() => void) | undefined;
			if (args.signal) {
				const { promise: abortPromise, resolve: abortResolve } = Promise.withResolvers<"aborted">();
				const onAbort = () => abortResolve("aborted");
				if (args.signal.aborted) {
					onAbort();
				} else {
					args.signal.addEventListener("abort", onAbort, { once: true });
					abortCleanup = () => args.signal?.removeEventListener("abort", onAbort);
				}
				racePromises.push(abortPromise);
			}
			const { toolCallId } = args;
			let waits: Map<string, () => boolean> | undefined;
			try {
				const owner = toolCallId === undefined ? undefined : session.getAgentSession?.();
				if (owner && toolCallId !== undefined) {
					waits = this.#blockingWaits.get(owner);
					if (!waits) this.#blockingWaits.set(owner, (waits = new Map()));
					waits.set(
						toolCallId,
						() =>
							!args.signal?.aborted &&
							awaitingAdmission === 0 &&
							runningTurns.length > 0 &&
							runningTurns.every(
								({ record, job }) =>
									record.turn?.jobId === job.id &&
									manager.getJob(job.id)?.status === "running" &&
									this.#registeredAgent(record)?.session?.agent.isPaused === true,
							),
					);
				}
				waitEndedByTimeout = (await Promise.race(racePromises)) === "timeout";
			} finally {
				if (toolCallId !== undefined) waits?.delete(toolCallId);
				for (const cleanup of queuedCleanups) cleanup();
				manager.unwatchJobs(watchedJobIds);
				clearTimeout(timeoutHandle);
				abortCleanup?.();
			}
		}

		const settled = collectSettled();
		manager.consumeJobResults(settled.flatMap(entry => (entry.jobId === undefined ? [] : [entry.jobId])));
		settled.push(...cancelledBeforeStart);
		// Current in-flight state, independent of the snapshot: a session whose
		// watched turn settled may already be mid queued follow-up.
		const stillRunning = watched.filter(record => record.turn || record.queuedTurn).map(record => record.id);
		return { settled, stillRunning, timedOut: waitEndedByTimeout && settled.length === 0 };
	}

	/** Detach one parent's process-local workers without tombstoning their persisted conversations. */
	async suspendScope(scope: VibeOwnerScope, manager?: AsyncJobManagerApi): Promise<number> {
		const records = [...this.#records.values()].filter(record => matchesScope(record, scope));
		const teardown = records.map(record => ({
			record,
			ref: this.#registeredAgent(record),
			job: record.turn && manager ? manager.getJob(record.turn.jobId) : undefined,
		}));
		for (const { record } of teardown) {
			record.suspended = true;
			this.#clearQueuedTurn(record);
			record.state = "dead";
			record.lastActivityAt = Date.now();
			record.lastActivity = "suspended for parent-session switch";
			this.#records.delete(scopeKey(scope, record.id));
			if (record.turn && manager) manager.cancel(record.turn.jobId, { ownerId: record.ownerId });
		}
		const deadline = Date.now() + this.#teardownGraceMs;
		const cleanup = teardown.map(entry => ({
			...entry,
			releaseTask: entry.ref ? this.#trackAgentRelease(entry.record.id, entry.ref, "detach") : undefined,
			jobTask: entry.job ? this.#trackJobSettlement(entry.record, entry.job) : undefined,
		}));
		await waitForVibeTeardown(
			cleanup.flatMap(entry => [entry.releaseTask, entry.jobTask].filter(task => task !== undefined)),
			deadline,
		);
		for (const { record, ref, releaseTask, job, jobTask } of cleanup) {
			if (ref && releaseTask) {
				if (releaseTask.status() === "pending") this.#trackWorkerTeardown(scope, releaseTask.promise);
				this.#finishAgentRelease(record.id, ref, releaseTask, "detach");
			}
			if (job && jobTask?.status() === "pending") {
				logger.warn("vibe: timed out waiting for cancelled worker turn; cleanup continues in the background", {
					id: record.id,
					jobId: job.id,
				});
				this.#continueSuspendedCleanup(scope, record, jobTask);
			}
			if (this.#records.has(scopeKey(scope, record.id))) continue;
			const lateRef = this.#registeredAgent(record);
			if (lateRef && lateRef !== ref) {
				await this.#releaseRefWithinDeadline(record.id, lateRef, deadline, "detach", scope);
			}
		}
		return records.length;
	}

	#continueSuspendedCleanup(scope: VibeOwnerScope, record: VibeRecord, jobTask: TrackedVibeTeardown): void {
		this.#trackWorkerTeardown(
			scope,
			jobTask.promise
				.then(async () => {
					if (this.#records.has(scopeKey(scope, record.id))) return;
					const lateRef = this.#registeredAgent(record);
					if (!lateRef) return;
					await this.#releaseRefWithinDeadline(
						record.id,
						lateRef,
						Date.now() + this.#teardownGraceMs,
						"detach",
						scope,
					);
				})
				.catch(error => {
					logger.warn("vibe: failed to finish suspended worker cleanup", {
						id: record.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}),
		);
	}

	/** Terminate one worker; a tombstone failure still tears it down before reconciliation and error delivery. */
	async kill(session: ToolSession, id: string): Promise<VibeKillOutcome> {
		const scope = this.ownerScope(session);
		return this.#withTerminationLock(scope, () => {
			const record = this.#record(scope, id);
			return this.#killRecord(record, session.asyncJobManager, session, "explicit-kill");
		});
	}

	/** Kill every live session in one parent scope after durably recording the complete mode-exit intent. */
	async killAll(
		session: VibeParentSession,
		ownerScope?: VibeOwnerScope,
		options?: { includePersistedWorkers?: boolean },
	): Promise<number> {
		const scope = ownerScope ?? this.ownerScope(session);
		return this.#withTerminationLock(scope, async () => {
			try {
				const killed = await this.#killAllLocked(session, scope, options?.includePersistedWorkers === true);
				this.#terminatedScopes.add(scopeKey(scope, ""));
				return killed;
			} catch (error) {
				if (error instanceof SessionPersistenceIndeterminateError) {
					this.#terminatedScopes.add(scopeKey(scope, ""));
				}
				throw error;
			}
		});
	}

	async #killAllLocked(
		session: VibeParentSession,
		scope: VibeOwnerScope,
		includePersistedWorkers: boolean,
	): Promise<number> {
		const records = [...this.#records.values()].filter(
			record => matchesScope(record, scope) && !(record.state === "dead" && record.terminalPersisted),
		);
		if (records.length === 0) {
			const entries = session.sessionManager?.getBranch() ?? [];
			for (let index = entries.length - 1; index >= 0; index--) {
				const entry = entries[index];
				if (entry.type !== "mode_change") continue;
				if (entry.mode === "none") return 0;
				break;
			}
		}
		// A retired mode may own workers not present in the runtime (including other
		// branches). Tombstone them without resolving or admitting their old profiles.
		let persistedWorkers: Map<string, VibeSpawnLifecycleEvent> | undefined;
		if (includePersistedWorkers) {
			const { allSpawns, terminalIntents } = this.#readPersistedLifecycle(session, scope);
			for (const id of terminalIntents.keys()) allSpawns.delete(id);
			for (const record of records) allSpawns.delete(record.id);
			persistedWorkers = allSpawns;
		}
		try {
			await this.#persistModeExit(session, scope, records, persistedWorkers);
		} catch (error) {
			if (error instanceof SessionPersistenceIndeterminateError) {
				const teardownDeadline = Date.now() + this.#teardownGraceMs;
				await Promise.all(
					records.map(record =>
						this.#killRecord(record, session.asyncJobManager, session, "mode-exit", false, teardownDeadline),
					),
				);
			}
			throw error;
		}
		const teardownDeadline = Date.now() + this.#teardownGraceMs;
		const teardown: Promise<unknown>[] = records.map(record =>
			this.#killRecord(record, session.asyncJobManager, session, "mode-exit", true, teardownDeadline),
		);
		const parentFile = scope.parentSessionFile;
		if (parentFile && persistedWorkers) {
			const sessionStorage = customSessionStorage(session.sessionManager?.getStorage?.());
			for (const spawn of persistedWorkers.values()) {
				teardown.push(
					this.#resolvePersistedChild(parentFile, spawn, sessionStorage, { requireAgentMatch: false }).then(
						childFile => {
							if (childFile) {
								return this.#markTerminalRef(
									spawn.id,
									scope.ownerId,
									childFile,
									sessionStorage,
									undefined,
									teardownDeadline,
									scope,
								);
							}
						},
					),
				);
			}
		}
		await Promise.all(teardown);
		return records.length + (persistedWorkers?.size ?? 0);
	}

	async #killRecord(
		record: VibeRecord,
		manager: AsyncJobManagerApi | undefined,
		session: VibeParentSession,
		reason: VibeTombstoneReason,
		persistTerminal = true,
		teardownDeadline?: number,
	): Promise<VibeKillOutcome> {
		const registered = this.#registeredAgent(record);
		const settlingJobs = new Set<AsyncJob>();
		if (record.turn && manager) {
			const job = manager.getJob(record.turn.jobId);
			if (job) settlingJobs.add(job);
		}
		let persistenceError: unknown;
		if (persistTerminal && !record.terminalPersisted) {
			try {
				if (record.killed) {
					const recover = session.sessionManager?.recoverPersistenceFromCurrentState;
					if (!recover) throw new ToolError("Vibe tombstone recovery requires parent-session persistence.");
					await recover.call(session.sessionManager);
				}
				if (!this.#hasInMemoryTombstone(session, record) && record.childSessionFile) {
					if (!(await this.#appendTombstone(session, record, reason))) {
						throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
					}
				}
				record.terminalPersisted = true;
			} catch (error) {
				persistenceError = error;
			}
		}
		record.killed = true;
		this.#clearQueuedTurn(record);
		let cancelledTurn = false;
		if (record.turn && manager) {
			const job = manager.getJob(record.turn.jobId);
			if (job) settlingJobs.add(job);
			cancelledTurn = manager.cancel(record.turn.jobId, { ownerId: record.ownerId });
		}
		record.state = "dead";
		record.lastActivityAt = Date.now();
		record.lastActivity = "killed";
		const deadline = teardownDeadline ?? Date.now() + this.#teardownGraceMs;
		const releaseTask = registered ? this.#trackAgentRelease(record.id, registered, "release") : undefined;
		const jobCleanup = [...settlingJobs].map(job => ({ job, task: this.#trackJobSettlement(record, job) }));
		await waitForVibeTeardown(
			[releaseTask, ...jobCleanup.map(entry => entry.task)].filter(task => task !== undefined),
			deadline,
		);
		if (registered && releaseTask) {
			if (releaseTask.status() === "pending") this.#trackWorkerTeardown(record, releaseTask.promise);
			this.#finishAgentRelease(record.id, registered, releaseTask, "release");
		}
		const pendingJobs = jobCleanup.filter(entry => entry.task.status() === "pending");
		for (const { job } of pendingJobs) {
			logger.warn("vibe: timed out waiting for cancelled worker turn; cleanup continues in the background", {
				id: record.id,
				jobId: job.id,
			});
		}
		const terminalRef = registered ?? this.#registeredAgent(record) ?? null;
		await this.#markTerminalRecord(record, terminalRef, deadline);
		if (pendingJobs.length > 0) {
			this.#continueKilledCleanup(
				record,
				pendingJobs.map(entry => entry.task),
				registered,
			);
		}
		if (persistenceError) {
			let finalPersistenceError = persistenceError;
			const recover = session.sessionManager?.recoverPersistenceFromCurrentState;
			if (recover) {
				try {
					await recover.call(session.sessionManager);
					if (!this.#hasInMemoryTombstone(session, record) && record.childSessionFile) {
						if (!(await this.#appendTombstone(session, record, reason))) {
							throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
						}
					}
					record.terminalPersisted = true;
				} catch (recoveryError) {
					if (recoveryError instanceof SessionPersistenceIndeterminateError) {
						finalPersistenceError = recoveryError;
					}
					logger.warn("vibe: failed to reconcile explicit tombstone persistence", {
						id: record.id,
						error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
					});
				}
			}
			throw finalPersistenceError;
		}
		return { id: record.id, cancelledTurn };
	}

	async #markTerminalRecord(
		record: VibeRecord,
		expected: AgentRef | null | undefined,
		teardownDeadline: number,
	): Promise<void> {
		if (!record.childSessionFile) return;
		try {
			const persisted = await SessionManager.peekSessionInit(record.childSessionFile, record.sessionStorage);
			if (persisted?.init) {
				await this.#markTerminalRef(
					record.id,
					record.ownerId,
					record.childSessionFile,
					record.sessionStorage,
					expected,
					teardownDeadline,
					record,
				);
			}
		} catch (error) {
			logger.warn("vibe: failed to retain terminal worker transcript", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#continueKilledCleanup(
		record: VibeRecord,
		jobTasks: readonly TrackedVibeTeardown[],
		expected: AgentRef | undefined,
	): void {
		this.#trackWorkerTeardown(
			record,
			Promise.allSettled(jobTasks.map(task => task.promise))
				.then(() => this.#markTerminalRecord(record, expected, Date.now() + this.#teardownGraceMs))
				.catch(error => {
					logger.warn("vibe: failed to finish killed worker cleanup", {
						id: record.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}),
		);
	}

	/** Build the ExecutorOptions for a first spawn, mirroring the `task`/eval-bridge plumbing. */
	async #buildSpawnOptions(
		session: ToolSession,
		record: VibeRecord,
		message: string,
		signal: AbortSignal,
		onProgress: (progress: AgentProgress) => void,
	): Promise<ExecutorOptions> {
		const sessionFile = session.getSessionFile();
		const sessionArtifactsDir = sessionFile ? sessionFile.slice(0, -6) : null;
		const artifactsDir = sessionArtifactsDir ?? path.join(os.tmpdir(), `omp-vibe-${Snowflake.next()}`);
		await fs.mkdir(artifactsDir, { recursive: true });
		if (!sessionArtifactsDir) registerArtifactsDir(artifactsDir);
		const localProtocolOptions = sessionLocalProtocolOptions(session);
		// Same exact-name pool task dispatch and persisted revival apply, so a
		// worker is restricted from its first turn, not only after a revive.
		const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(session.settings));
		const { documentWorker } = record;
		const documentResearch = documentWorker === "research";
		const documentReview = documentWorker === "review";
		const researchMCP = documentResearch ? await session.researchMCP?.() : undefined;
		return {
			cwd: session.cwd,
			piMode: session.piMode,
			costGate: session.costGate,
			agent: documentReview ? getBundledSolutionReviewer() : record.agent,
			task: message,
			assignment: message,
			description: `vibe ${record.cli} session`,
			index: 0,
			id: record.id,
			taskDepth: session.taskDepth ?? 0,
			detached: true,
			modelOverride: record.modelOverride,
			modelRole: record.modelRole,
			parentActiveModelPattern: session.getActiveModelString?.(),
			thinkingLevel: record.agent.thinkingLevel,
			...reviewerOutput(record),
			sessionFile,
			sessionStorage: record.sessionStorage,
			persistArtifacts: Boolean(sessionFile),
			artifactsDir,
			enableLsp: documentWorker === undefined && (session.enableLsp ?? true),
			...(documentResearch
				? { restrictToolNames: true, allowReadOnlyMCP: true, enableMCP: researchMCP ? true : session.enableMCP }
				: documentReview
					? { restrictToolNames: true, enableMCP: false }
					: undefined),
			signal,
			eventBus: session.eventBus,
			subagentEventBus: session.subagentEventBus,
			onProgress,
			authStorage: session.authStorage,
			modelRegistry: session.modelRegistry,
			settings: session.settings,
			asyncJobManager: session.asyncJobManager,
			backgroundLifecycle: session.backgroundLifecycle,
			timedPromotion: session.timedPromotion,
			inheritedSessionAgents: session.getSessionAgents?.(),
			mcpManager: documentResearch
				? (researchMCP ?? session.mcpManager)
				: (session.mcpManager ?? MCPManager.instance()),
			mcpToolScope: session.mcpToolScope,
			mcpServers: session.mcpServers,
			contextFiles: session.contextFiles,
			noContextFiles: session.noContextFiles,
			skills: [...(session.skills ?? [])],
			workspaceTree: session.workspaceTree,
			promptTemplates: session.promptTemplates,
			rules: session.rules,
			preloadedExtensionPaths: session.extensionPaths,
			preloadedPreparedExtensions: session.preparedExtensions,
			preloadedCustomToolPaths: session.customToolPaths,
			localProtocolOptions,
			parentArtifactManager: session.getArtifactManager?.() ?? undefined,
			parentHindsightSessionState: session.getHindsightSessionState?.(),
			parentMnemopiSessionState: session.getMnemopiSessionState?.(),
			parentTelemetry: session.getTelemetry?.(),
			parentAgentId: session.getAgentId?.() ?? MAIN_AGENT_ID,
			parentSessionKey: record.parentSessionKey,
			rootSessionId: spawnRootSessionId(session),
			parentPromptCacheKey: session.getPromptCacheKey?.(),
			parentServiceTier: session.getServiceTierByFamily ? (session.getServiceTierByFamily() ?? null) : undefined,
			oauthAccountPools: Object.hasOwn(agentAccountPools, record.agent.name)
				? agentAccountPools[record.agent.name]
				: undefined,
			keepAlive: true,
		};
	}

	/** Register one background job that runs a single worker turn and self-delivers its result. */
	#registerTurnJob(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		message: string,
		launch?: AgentLaunch,
	): string {
		this.#assertTurnAdmission(record);
		const turnIndex = record.turnCount + 1;
		const turn: VibeTurn = {
			jobId: "",
			message,
			startedAt: Date.now(),
			trace: [],
			toolCount: 0,
		};

		const jobId = manager.register(
			"task",
			`vibe ${record.cli} ${record.id}: ${firstLine(message, 60)}`,
			async ({ jobId: ownJobId, signal, reportProgress }) => {
				const onProgress = (progress: AgentProgress): void => {
					mergeTrace(turn, progress);
					turn.completionPercent = progress.completionPercent;
					turn.stage = progress.stage;
					record.resolvedModel = progress.resolvedModel ?? record.resolvedModel;
					// recentOutput is newest-first; keep the latest lines oldest-first for display.
					record.live = {
						currentTool: progress.currentTool,
						currentToolArgs: progress.currentToolArgs,
						lastIntent: progress.lastIntent,
						outputTail: progress.recentOutput.slice(0, 3).reverse(),
					};
					const gist =
						progress.lastIntent ??
						(progress.currentTool ? `${progress.currentTool} ${progress.currentToolArgs ?? ""}` : undefined);
					if (gist) record.lastActivity = firstLine(gist);
					record.lastActivityAt = Date.now();
					// Job snapshots (`wait`, the jobs dock, extensions) read the estimate from the job's progress record.
					void reportProgress(gist ? firstLine(gist) : firstLine(message), { progress: [progress] });
				};
				record.state = "running";
				record.turnCount = turnIndex;
				record.lastActivityAt = Date.now();
				let pendingCleanup: Promise<void> | undefined;
				try {
					const turnStartedPersisted = await this.#appendLifecycleEvent(
						session,
						{
							...this.#eventBase(record),
							action: "turn-started",
							turn: turnIndex,
						},
						record.parentSessionFile,
					);
					if (record.childSessionFile && !turnStartedPersisted) {
						throw new ToolError(`Vibe session "${record.id}" changed parent scope before its turn started.`);
					}
					const spawnOptions = launch
						? await this.#buildSpawnOptions(session, record, message, signal, onProgress)
						: undefined;
					signal.throwIfAborted();
					this.#assertTurnAdmission(record);
					if (!launch && !this.#registeredAgent(record)) {
						throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
					}
					const result =
						launch && spawnOptions
							? await runSubprocess({
									...spawnOptions,
									launchReservation: launch.token,
									onCleanupDeferred: completion => {
										pendingCleanup = completion;
										this.#trackWorkerTeardown(record, completion);
									},
								})
							: await runSubagentFollowUpTurn({
									id: record.id,
									agent: record.agent,
									message,
									description: `vibe ${record.cli} session`,
									...reviewerOutput(record),
									...softRequestBudgetFor(record.agent, session.settings),
									maxRuntimeMs: cfgTaskMaxRuntimeMs.get(session.settings),
									signal,
									onProgress,
									eventBus: session.eventBus,
									subagentEventBus: session.subagentEventBus,
									artifactsDir: session.getSessionFile()?.slice(0, -6),
									completionProbe: isCompletionProbeEnabled(session.settings, session.taskDepth ?? 0),
								});
					return await this.#settleTurn(session, manager, record, turn, ownJobId, turnIndex, result, signal);
				} catch (error) {
					if (error instanceof VibeTurnError) throw error;
					await this.#finishTurn(session, manager, record, ownJobId, signal);
					const reason = error instanceof Error ? error.message : String(error);
					record.lastActivity = firstLine(`turn failed: ${reason}`);
					throw new VibeTurnError(
						`[vibe:${record.id} cli=${record.cli} turn=${turnIndex}] turn failed: ${reason}`,
					);
				} finally {
					launch?.release(pendingCleanup);
				}
			},
			{ id: `${record.id}-t${turnIndex}`, agentId: record.id, ownerId: record.ownerId },
		);
		turn.jobId = jobId;
		record.turn = turn;
		return jobId;
	}

	/** Post-turn bookkeeping shared by success and failure paths: clear the in-flight turn, flush the queue. */
	async #finishTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		settledJobId: string,
		signal: AbortSignal,
	): Promise<void> {
		if (record.turn) record.turn.settling = true;
		// A message injected as the run ended (a peer message, an advisor note) can leave the worker
		// streaming a continuation; judged mid-stream, its `running` ref reads as unrecoverable (#16490).
		const continuing = record.killed || record.suspended ? undefined : this.#registeredAgent(record);
		const live = continuing?.status === "running" ? continuing.session : undefined;
		if (live) {
			const idle = Promise.withResolvers<void>();
			const unsubscribe = live.subscribeRunState(state => {
				if (state === "idle") idle.resolve();
			});
			// A disposed session can drop its listeners without reporting idle; its ref detaching ends the wait too.
			const unwatch = AgentRegistry.global().onChange(() => {
				if (this.#registeredAgent(record)?.session !== live) idle.resolve();
			});
			try {
				if (live.isStreaming) {
					// Cancelled (kill, shutdown): judge the worker as it stands.
					await untilAborted(signal, () => idle.promise).catch(() => undefined);
				}
			} finally {
				unsubscribe();
				unwatch();
			}
		}
		try {
			if (record.killed || record.suspended) return;
			// Only an idle/parked ref with this parent's exact child file is resumable.
			const registered = this.#registeredAgent(record);
			if (!registered || (registered.status !== "idle" && registered.status !== "parked")) {
				record.state = "dead";
				record.terminalPersisted = await this.#appendTombstone(session, record, "unrecoverable");
				return;
			}
			const settledPersisted = await this.#appendLifecycleEvent(
				session,
				{
					...this.#eventBase(record),
					action: "turn-settled",
					turn: record.turnCount,
				},
				record.parentSessionFile,
			);
			if (record.childSessionFile && !settledPersisted) record.state = "dead";
		} finally {
			record.lastJobId = settledJobId;
			record.turn = undefined;
			record.live = undefined;
			record.lastActivityAt = Date.now();
			if (record.killed || record.suspended || record.state === "dead") {
				record.state = "dead";
				this.#clearQueuedTurn(record);
			} else {
				record.state = "idle";
			}
		}
		if (record.queue.length > 0) this.#scheduleQueuedTurn(session, manager, record, settledJobId);
	}

	#scheduleQueuedTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		previousJobId: string,
	): void {
		const key = scopeKey(record, "");
		let starting = false;
		const tryStart = () => {
			if (starting || this.#exitHolds.has(key) || this.#terminatedScopes.has(key)) return;
			// The old turn owns its slot until the job manager sets its terminal status.
			if (manager.getJob(previousJobId)?.status === "running" || manager.atCapacity) return;
			starting = true;
			try {
				const jobId = this.#registerTurnJob(session, manager, record, record.queue.join("\n\n"));
				this.#clearQueuedTurn(record, jobId);
			} catch (error) {
				logger.warn("vibe: failed to start queued follow-up turn", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				starting = false;
			}
		};
		record.queuedTurn = { tryStart, unsubscribe: manager.onJobsChanged(tryStart) };
		tryStart();
	}

	#clearQueuedTurn(record: VibeRecord, jobId?: string): void {
		const queued = record.queuedTurn;
		queued?.unsubscribe();
		record.queuedTurn = undefined;
		record.queue.length = 0;
		for (const notify of queued?.waiters ?? []) notify(jobId);
	}

	/** Format a settled turn into the self-delivering result text (activity trace + response). */
	async #settleTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		turn: VibeTurn,
		settledJobId: string,
		turnIndex: number,
		result: SingleResult,
		signal: AbortSignal,
	): Promise<AsyncJobRunResult> {
		await this.#finishTurn(session, manager, record, settledJobId, signal);
		const failed = result.exitCode !== 0 || result.aborted === true;
		const status = result.aborted ? "aborted" : failed ? "failed" : "completed";
		record.lastActivity = firstLine(
			failed
				? `turn ${turnIndex} ${status}: ${result.abortReason ?? result.error ?? ""}`
				: (result.lastIntent ?? result.output),
		);

		const traceLines = turn.trace.map(entry =>
			firstLine(`${entry.tool}${entry.args ? `(${entry.args})` : ""}`, TRACE_LINE_MAX),
		);
		const traceOverflow = Math.max(0, turn.toolCount - turn.trace.length);
		let response = result.output.trim() || "(no output)";
		let responseTruncated = false;
		if (response.length > RESPONSE_PREVIEW_MAX) {
			const slice = response.slice(0, RESPONSE_PREVIEW_MAX);
			const lastNewline = slice.lastIndexOf("\n");
			response = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
			responseTruncated = true;
		}
		let text: string;
		try {
			text = prompt
				.render(vibeTurnResultTemplate, {
					id: record.id,
					cli: record.cli,
					turn: turnIndex,
					status,
					duration: formatDuration(result.durationMs),
					requests: result.requests,
					toolCount: turn.toolCount,
					model: result.resolvedModel ?? record.resolvedModel ?? "",
					trace: traceLines,
					traceOverflow: traceOverflow > 0 ? traceOverflow : undefined,
					response,
					responseTruncated,
					error: failed ? (result.abortReason ?? result.error ?? result.stderr ?? "") : "",
					alive: record.state !== "dead",
				})
				.trim();
		} catch (error) {
			// A formatting bug must never turn a finished worker turn into a false
			// failure — the work is done; degrade to a plain-text assembly.
			logger.warn("vibe: turn-result template render failed; using plain fallback", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
			text = [
				`[vibe:${record.id} cli=${record.cli} turn=${turnIndex} status=${status}]`,
				`Activity (${turn.toolCount} tool calls, ${result.requests} requests):`,
				...traceLines.map(line => `- ${line}`),
				"",
				"Response:",
				response,
			].join("\n");
		}
		if (failed) throw new VibeTurnError(text);
		// A vibe turn job's id is never the agent id, so the delivery names the
		// agent's handles. A follow-up turn that ends in prose writes no
		// `<id>.md`, leaving an earlier turn's output under `agent://<id>`.
		return { text, agentOutputPublished: result.outputPath !== undefined };
	}
}

/**
 * Aggregate tok/s across every live vibe worker session owned by `ownerId`.
 * Returns null when no workers are streaming (so callers can fall back to
 * their own rate unchanged). The director is often idle while workers stream,
 * so without this aggregation the status-line tok/s badge would show a stale
 * value while parallel work is actively generating tokens.
 *
 * Reads each worker's last assistant message via {@link calculateTokensPerSecond}
 * — the same leaf calculator the main status line uses — so worker rates are
 * computed identically to the main session's rate.
 */
export function aggregateVibeWorkerTokensPerSecond(ownerId: string): number | null {
	const ids = VibeSessionRegistry.global().listIdsByOwner(ownerId);
	if (ids.length === 0) return null;
	let total = 0;
	let any = false;
	const registry = AgentRegistry.global();
	for (const id of ids) {
		const workerSession = registry.get(id)?.session;
		if (!workerSession?.isStreaming) continue;
		const rate = calculateTokensPerSecond(workerSession.messages, true);
		if (rate !== null) {
			total += rate;
			any = true;
		}
	}
	return any ? total : null;
}
