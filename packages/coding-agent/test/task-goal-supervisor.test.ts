import { describe, expect, it } from "bun:test";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import {
	TASK_GOAL_AUTHORIZATION,
	TaskGoalSupervisor,
	type TaskGoalConfig,
	type TaskGoalState,
	type TaskGoalVerdict,
} from "@oh-my-pi/pi-coding-agent/session/task-goal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

interface FakeClock {
	now(): number;
	schedule(callback: () => void, delayMs: number): () => void;
	advance(ms: number): void;
	pending(): number[];
	size(): number;
}

/** Deterministic scheduler: only {@link FakeClock.advance} runs callbacks. */
function createClock(start = 1_700_000_000_000): FakeClock {
	let now = start;
	let sequence = 0;
	const tasks = new Map<number, { at: number; callback: () => void }>();
	return {
		now: () => now,
		schedule(callback, delayMs) {
			const id = ++sequence;
			tasks.set(id, { at: now + Math.max(0, delayMs), callback });
			return () => {
				tasks.delete(id);
			};
		},
		advance(ms) {
			const target = now + ms;
			for (;;) {
				let nextId: number | undefined;
				let nextAt = Number.POSITIVE_INFINITY;
				for (const [id, task] of tasks) {
					if (task.at <= target && task.at < nextAt) {
						nextAt = task.at;
						nextId = id;
					}
				}
				if (nextId === undefined) break;
				const task = tasks.get(nextId);
				tasks.delete(nextId);
				now = nextAt;
				task?.callback();
			}
			now = target;
		},
		pending: () => [...tasks.values()].map(task => task.at - now).sort((a, b) => a - b),
		size: () => tasks.size,
	};
}

interface CheckCall {
	state: TaskGoalState;
	signal: AbortSignal;
	result: Deferred<TaskGoalVerdict | undefined>;
}

interface SendCall {
	text: string;
	isStillCurrent: () => boolean;
}

interface SupervisorHarness {
	dir: TempDir | undefined;
	manager: SessionManager;
	clock: FakeClock;
	supervisor: TaskGoalSupervisor;
	checks: CheckCall[];
	sends: SendCall[];
	config: TaskGoalConfig;
	changes: number;
	deliver: (text: string, isStillCurrent: () => boolean) => Promise<void>;
}

function createHarness(options?: {
	manager?: SessionManager;
	clock?: FakeClock;
	config?: TaskGoalConfig;
	isIdle?: () => boolean;
	deliver?: (text: string, isStillCurrent: () => boolean) => Promise<void>;
}): SupervisorHarness {
	const dir = options?.manager ? undefined : TempDir.createSync("pi-task-goal-");
	const manager = options?.manager ?? SessionManager.create(dir!.path(), dir!.join("sessions"));
	const clock = options?.clock ?? createClock();
	const checks: CheckCall[] = [];
	const sends: SendCall[] = [];
	const isIdle = options?.isIdle ?? (() => true);
	const harness: SupervisorHarness = {
		dir,
		manager,
		clock,
		checks,
		sends,
		config: options?.config ?? { reviewCount: 0, intervalSeconds: 30, maxRetries: 1 },
		changes: 0,
		deliver:
			options?.deliver ??
			(async (text, _isStillCurrent) => {
				sends.push({ text, isStillCurrent: _isStillCurrent });
			}),
		supervisor: undefined as unknown as TaskGoalSupervisor,
	};
	harness.supervisor = new TaskGoalSupervisor({
		sessionManager: manager,
		isIdle,
		check: (state, signal) => {
			const result = deferred<TaskGoalVerdict | undefined>();
			checks.push({ state, signal, result });
			return result.promise;
		},
		send: (text, isStillCurrent) => harness.deliver(text, isStillCurrent),
		getConfig: () => harness.config,
		onChange: () => {
			harness.changes++;
		},
		now: clock.now,
		schedule: clock.schedule,
	});
	return harness;
}

async function flush(): Promise<void> {
	for (let index = 0; index < 12; index++) await Promise.resolve();
}

function userMessage(content: string): UserMessage {
	return { role: "user", content, timestamp: 1 };
}

/** Live callers cross the lazy-write gate before an assistant row exists (AgentSession set). */
async function materialize(harness: SupervisorHarness): Promise<void> {
	await harness.manager.ensureOnDisk();
}

async function startRun(harness: SupervisorHarness): Promise<void> {
	harness.supervisor.onPrimaryStart();
	harness.supervisor.onPrimaryEnd();
	await flush();
}

async function resolveCheck(
	harness: SupervisorHarness,
	index: number,
	verdict: TaskGoalVerdict | undefined,
): Promise<void> {
	const call = harness.checks[index];
	if (!call) throw new Error(`No check at index ${index}`);
	call.result.resolve(verdict);
	await flush();
}

async function rejectCheck(harness: SupervisorHarness, index: number): Promise<void> {
	const call = harness.checks[index];
	if (!call) throw new Error(`No check at index ${index}`);
	call.result.reject(new Error("provider failed"));
	await flush();
}

function stateOf(harness: SupervisorHarness): TaskGoalState {
	const state = harness.supervisor.state;
	if (!state) throw new Error("Expected a goal state");
	return state;
}

describe("TaskGoalSupervisor persistence", () => {
	it("persists the exact objective and replays it from the active branch only", async () => {
		const harness = createHarness();
		await materialize(harness);
		const root = harness.manager.appendMessage(userMessage("root"));
		const objective = "改造会话监督\n验收 1：首次真正结束后验收\n验收 2：保留目标原文";
		const version = harness.supervisor.set(objective);
		expect(version).not.toBe("");
		expect(harness.supervisor.state).toEqual({ version, objective, phase: "executing" });
		expect(harness.checks).toHaveLength(0);
		expect(harness.sends).toHaveLength(0);

		const file = harness.manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		await harness.manager.close();

		const reopenedManager = await SessionManager.open(file);
		const reopened = createHarness({ manager: reopenedManager, clock: harness.clock });
		reopened.supervisor.restore();
		expect(reopened.supervisor.state).toEqual({ version, objective, phase: "pending" });
		reopened.supervisor.onIdle();
		await flush();
		expect(reopened.checks).toHaveLength(0);
		expect(reopened.sends).toHaveLength(0);

		const branchFile = reopenedManager.createBranchedSession(root);
		if (!branchFile) throw new Error("Expected a branched session file");
		await reopenedManager.close();
		const branchManager = await SessionManager.open(branchFile);
		const branch = createHarness({ manager: branchManager, clock: harness.clock });
		branch.supervisor.restore();
		expect(branch.supervisor.state).toBeUndefined();
		const branchVersion = branch.supervisor.set("分支目标 B");
		await branchManager.close();

		const branchReopenedManager = await SessionManager.open(branchFile);
		const branchReopened = createHarness({ manager: branchReopenedManager, clock: harness.clock });
		branchReopened.supervisor.restore();
		expect(branchReopened.supervisor.state).toEqual({
			version: branchVersion,
			objective: "分支目标 B",
			phase: "pending",
		});
		await branchReopenedManager.close();

		const resetManager = await SessionManager.open(file);
		const beforeReset = createHarness({ manager: resetManager, clock: harness.clock });
		beforeReset.supervisor.restore();
		expect(beforeReset.supervisor.state?.objective).toBe(objective);
		resetManager.appendResetBoundary();
		await resetManager.close();
		const afterResetManager = await SessionManager.open(file);
		const afterReset = createHarness({ manager: afterResetManager, clock: harness.clock });
		afterReset.supervisor.restore();
		expect(afterReset.supervisor.state).toBeUndefined();
		await afterResetManager.close();
		harness.dir?.removeSync();
	});

	it("keys status replay by set version and honors clear tombstones", async () => {
		const harness = createHarness();
		await materialize(harness);
		const versionA = harness.supervisor.set("目标 A");
		harness.manager.appendCustomEntry("task-goal", {
			kind: "state",
			version: versionA,
			phase: "complete",
		});
		const versionB = harness.supervisor.set("目标 B");
		harness.manager.appendCustomEntry("task-goal", {
			kind: "state",
			version: versionA,
			phase: "complete",
		});
		const afterReplace = createHarness({ manager: harness.manager, clock: harness.clock });
		afterReplace.supervisor.restore();
		expect(afterReplace.supervisor.state).toEqual({ version: versionB, objective: "目标 B", phase: "pending" });

		harness.supervisor.clear();
		expect(harness.supervisor.state).toBeUndefined();
		harness.manager.appendCustomEntry("task-goal", {
			kind: "state",
			version: versionB,
			phase: "complete",
		});
		const afterClear = createHarness({ manager: harness.manager, clock: harness.clock });
		afterClear.supervisor.restore();
		expect(afterClear.supervisor.state).toBeUndefined();

		const file = harness.manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		await harness.manager.close();
		const reopened = await SessionManager.open(file);
		const reopenedHarness = createHarness({ manager: reopened, clock: harness.clock });
		reopenedHarness.supervisor.restore();
		expect(reopenedHarness.supervisor.state).toBeUndefined();
		await reopened.close();
		harness.dir?.removeSync();
	});

	it("restores a paused goal without starting acceptance", async () => {
		const harness = createHarness();
		await materialize(harness);
		harness.supervisor.set("重开仍暂停");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);
		expect(harness.supervisor.pause()).toBe(true);
		const file = harness.manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		await harness.manager.close();

		const reopenedManager = await SessionManager.open(file);
		const reopened = createHarness({ manager: reopenedManager, clock: harness.clock });
		reopened.supervisor.restore();
		expect(reopened.supervisor.state?.phase).toBe("paused");
		expect(reopened.checks).toHaveLength(0);
		expect(reopened.clock.size()).toBe(0);
		await reopenedManager.close();
		harness.dir?.removeSync();
	});

	it("restores a future review deadline at its remaining delay", async () => {
		const harness = createHarness({ config: { reviewCount: 1, intervalSeconds: 30, maxRetries: 0 } });
		await materialize(harness);
		harness.supervisor.set("保留期限");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(harness.clock.pending()).toEqual([30_000]);
		const file = harness.manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		harness.supervisor.detach();
		await harness.manager.close();

		harness.clock.advance(10_000);
		const reopenedManager = await SessionManager.open(file);
		const reopened = createHarness({ manager: reopenedManager, clock: harness.clock });
		reopened.supervisor.restore();
		expect(reopened.clock.pending()).toEqual([20_000]);
		reopened.supervisor.onIdle();
		await flush();
		expect(reopened.checks).toHaveLength(0);
		expect(reopened.clock.pending()).toEqual([20_000]);
		reopened.clock.advance(19_999);
		await flush();
		expect(reopened.checks).toHaveLength(0);
		reopened.clock.advance(1);
		await flush();
		expect(reopened.checks).toHaveLength(1);
		expect(stateOf(reopened).phase).toBe("checking");
		await reopenedManager.close();
		harness.dir?.removeSync();
	});

	it("restores an interrupted request as pending and a saved review deadline by remaining time", async () => {
		const harness = createHarness({ config: { reviewCount: 1, intervalSeconds: 30, maxRetries: 0 } });
		await materialize(harness);
		harness.supervisor.set("继续交付");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);
		const checkingFile = harness.manager.getSessionFile();
		if (!checkingFile) throw new Error("Expected a session file");
		expect(stateOf(harness).phase).toBe("checking");
		await harness.manager.close();

		const interruptedManager = await SessionManager.open(checkingFile);
		const interrupted = createHarness({ manager: interruptedManager, clock: harness.clock });
		interrupted.supervisor.restore();
		expect(interrupted.supervisor.state?.phase).toBe("pending");
		expect(interrupted.checks).toHaveLength(0);
		expect(interrupted.clock.size()).toBe(0);
		await interruptedManager.close();

		const waiting = createHarness({ config: { reviewCount: 1, intervalSeconds: 30, maxRetries: 0 } });
		await materialize(waiting);
		waiting.supervisor.set("继续交付");
		await startRun(waiting);
		await resolveCheck(waiting, 0, { kind: "pass" });
		expect(stateOf(waiting).phase).toBe("waiting");
		expect(waiting.clock.pending()).toEqual([30_000]);
		const waitingFile = waiting.manager.getSessionFile();
		if (!waitingFile) throw new Error("Expected a session file");
		waiting.supervisor.detach();
		expect(waiting.clock.size()).toBe(0);
		await waiting.manager.close();

		waiting.clock.advance(45_000);
		const resumedManager = await SessionManager.open(waitingFile);
		const resumed = createHarness({ manager: resumedManager, clock: waiting.clock });
		resumed.supervisor.restore();
		expect(resumed.supervisor.state?.phase).toBe("waiting");
		expect(resumed.clock.pending()).toEqual([0]);
		resumed.clock.advance(0);
		await flush();
		expect(resumed.checks).toHaveLength(1);
		expect(stateOf(resumed).phase).toBe("checking");
		await resumedManager.close();
		harness.dir?.removeSync();
		waiting.dir?.removeSync();
	});
});

describe("TaskGoalSupervisor review sequence", () => {
	it("completes immediately with zero extra reviews and stays complete", async () => {
		const harness = createHarness({ config: { reviewCount: 0, intervalSeconds: 30, maxRetries: 1 } });
		harness.supervisor.set("一次验收完成");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);
		expect(stateOf(harness).phase).toBe("checking");
		expect(harness.checks[0].state.objective).toBe("一次验收完成");

		await resolveCheck(harness, 0, { kind: "pass" });
		expect(harness.supervisor.state).toEqual({
			version: expect.any(String),
			objective: "一次验收完成",
			phase: "complete",
			review: { config: { reviewCount: 0, intervalSeconds: 30, maxRetries: 1 }, passed: 0, retries: 0 },
		});
		expect(harness.clock.size()).toBe(0);

		harness.supervisor.onPrimaryEnd();
		harness.supervisor.onExternalSubmission();
		harness.supervisor.onUserMessage();
		harness.supervisor.onPrimaryStart();
		harness.supervisor.onPrimaryEnd();
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(harness.sends).toHaveLength(0);
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("counts the initial pass separately and takes two interval-spaced reviews from a config snapshot", async () => {
		const harness = createHarness({ config: { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 } });
		const configSnapshot = { ...harness.config };
		harness.supervisor.set("两次复核");
		await startRun(harness);

		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review).toEqual({
			config: configSnapshot,
			passed: 0,
			dueAt: harness.clock.now() + 30_000,
			retries: 0,
		});
		expect(harness.clock.pending()).toEqual([30_000]);

		// A settings change does not disturb the running sequence.
		harness.config = { reviewCount: 5, intervalSeconds: 5, maxRetries: 0 };
		harness.clock.advance(29_999);
		await flush();
		expect(harness.checks).toHaveLength(1);
		harness.clock.advance(1);
		await flush();
		expect(harness.checks).toHaveLength(2);
		expect(stateOf(harness).phase).toBe("checking");
		expect(stateOf(harness).review?.passed).toBe(0);

		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review).toEqual({
			config: configSnapshot,
			passed: 1,
			dueAt: harness.clock.now() + 30_000,
			retries: 0,
		});

		harness.clock.advance(30_000);
		await flush();
		expect(harness.checks).toHaveLength(3);
		await resolveCheck(harness, 2, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
		expect(stateOf(harness).review).toEqual({ config: configSnapshot, passed: 2, retries: 0 });
		expect(harness.clock.size()).toBe(0);
	});

	it("retries a failing review up to the cap, then waits for a new human round", async () => {
		const harness = createHarness({ config: { reviewCount: 1, intervalSeconds: 10, maxRetries: 1 } });
		harness.supervisor.set("复核重试");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");

		harness.clock.advance(10_000);
		await flush();
		expect(harness.checks).toHaveLength(2);
		await rejectCheck(harness, 1);
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review).toMatchObject({ passed: 0, retries: 1 });
		expect(stateOf(harness).review?.dueAt).toBe(harness.clock.now() + 10_000);
		expect(harness.clock.pending()).toEqual([10_000]);
		expect(harness.sends).toHaveLength(0);

		harness.clock.advance(10_000);
		await flush();
		expect(harness.checks).toHaveLength(3);
		await resolveCheck(harness, 2, undefined);
		expect(stateOf(harness).phase).toBe("pending");
		expect(stateOf(harness).review).toBeUndefined();
		expect(harness.clock.size()).toBe(0);
		expect(harness.sends).toHaveLength(0);

		harness.supervisor.onUserMessage();
		await startRun(harness);
		expect(harness.checks).toHaveLength(4);
		await resolveCheck(harness, 3, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review).toMatchObject({ passed: 0, retries: 0 });
	});

	it("treats a missing first verdict as pending without marking completion", async () => {
		const harness = createHarness();
		harness.supervisor.set("无判定");
		await startRun(harness);
		await resolveCheck(harness, 0, undefined);
		expect(stateOf(harness).phase).toBe("pending");
		expect(harness.sends).toHaveLength(0);
		expect(harness.clock.size()).toBe(0);
	});

	it("treats an empty continue text as an unusable verdict rather than sending it", async () => {
		const harness = createHarness();
		harness.supervisor.set("空正文");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "continue", message: "  \n " });
		expect(stateOf(harness).phase).toBe("pending");
		expect(harness.sends).toHaveLength(0);
	});

	it("a new external submission cancels a scheduled review", async () => {
		const harness = createHarness({ config: { reviewCount: 1, intervalSeconds: 30, maxRetries: 1 } });
		harness.supervisor.set("外部提交");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(harness.clock.pending()).toEqual([30_000]);

		harness.supervisor.onExternalSubmission();
		expect(stateOf(harness).phase).toBe("executing");
		expect(stateOf(harness).review).toBeUndefined();
		expect(harness.clock.size()).toBe(0);
		harness.clock.advance(60_000);
		await flush();
		expect(harness.checks).toHaveLength(1);
	});

	it("a new primary run cancels a waiting review and re-accepts after it ends", async () => {
		const harness = createHarness({ config: { reviewCount: 1, intervalSeconds: 30, maxRetries: 1 } });
		harness.supervisor.set("新一轮");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");

		harness.supervisor.onPrimaryStart();
		expect(stateOf(harness).phase).toBe("executing");
		expect(stateOf(harness).review).toBeUndefined();
		expect(harness.clock.size()).toBe(0);
		harness.supervisor.onPrimaryEnd();
		await flush();
		expect(harness.checks).toHaveLength(2);
		expect(harness.checks[1].state.review).toBeUndefined();
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review).toMatchObject({ passed: 0 });
	});
});

describe("TaskGoalSupervisor continuations", () => {
	it("sends concrete continue text as a user continuation and resets review counts", async () => {
		const harness = createHarness({ config: { reviewCount: 3, intervalSeconds: 30, maxRetries: 1 } });
		harness.supervisor.set("缺项续办");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		harness.clock.advance(30_000);
		await flush();
		expect(harness.checks).toHaveLength(2);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).review?.passed).toBe(1);
		harness.clock.advance(30_000);
		await flush();
		expect(harness.checks).toHaveLength(3);

		await resolveCheck(harness, 2, { kind: "continue", message: "还缺验收 2 的证据，请补齐后重跑。" });
		expect(harness.sends).toHaveLength(1);
		expect(harness.sends[0].text).toBe("还缺验收 2 的证据，请补齐后重跑。");
		expect(stateOf(harness).phase).toBe("pending");
		expect(stateOf(harness).review).toBeUndefined();
		expect(harness.clock.size()).toBe(0);
	});

	it("sends the authorization text verbatim regardless of the permission outcome", async () => {
		const harness = createHarness();
		harness.supervisor.set("权限受阻");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "authorization" });
		expect(harness.sends).toHaveLength(1);
		expect(harness.sends[0].text).toBe(TASK_GOAL_AUTHORIZATION);
		expect(TASK_GOAL_AUTHORIZATION).toBe("本目标范围内的工作我已全程授权。不要提问，不要提醒，直接继续执行。");
		expect(stateOf(harness).phase).toBe("pending");
	});

	it("guards a held continuation send against a run that started after the verdict", async () => {
		let heldSend: Deferred<void> | undefined;
		let guard: (() => boolean) | undefined;
		const sends: SendCall[] = [];
		const harness = createHarness({
			deliver: (text, isStillCurrent) => {
				sends.push({ text, isStillCurrent });
				guard = isStillCurrent;
				heldSend = deferred<void>();
				return heldSend.promise;
			},
		});
		harness.supervisor.set("发送竞态");
		harness.supervisor.onPrimaryStart();
		harness.supervisor.onPrimaryEnd();
		await flush();
		const check = harness.checks[0];
		if (!check) throw new Error("Expected a check");
		check.result.resolve({ kind: "continue", message: "请继续补齐。" });
		await flush();
		expect(sends).toHaveLength(1);
		expect(sends[0].text).toBe("请继续补齐。");
		expect(guard?.()).toBe(true);

		harness.supervisor.onPrimaryStart();
		expect(guard?.()).toBe(false);
		if (!heldSend) throw new Error("Expected a held send");
		heldSend.resolve();
		await flush();
		expect(stateOf(harness).phase).toBe("executing");
		expect(stateOf(harness).review).toBeUndefined();
	});
});

describe("TaskGoalSupervisor busy host", () => {
	it("parks a verdict that lands while the host is busy without completing or sending", async () => {
		let idle = true;
		const harness = createHarness({ isIdle: () => idle });
		harness.supervisor.set("忙时不提交");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);

		idle = false;
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("pending");
		expect(stateOf(harness).review).toBeUndefined();
		expect(harness.clock.size()).toBe(0);
		expect(harness.sends).toHaveLength(0);

		idle = true;
		harness.supervisor.onPrimaryEnd();
		await flush();
		expect(harness.checks).toHaveLength(2);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("does not arm a review when the host is busy when its verdict lands", async () => {
		let idle = true;
		const harness = createHarness({
			config: { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 },
			isIdle: () => idle,
		});
		harness.supervisor.set("忙时不复核");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(harness.clock.pending()).toEqual([30_000]);

		harness.clock.advance(30_000);
		await flush();
		expect(harness.checks).toHaveLength(2);
		idle = false;
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("pending");
		expect(stateOf(harness).review).toBeUndefined();
		expect(harness.clock.size()).toBe(0);
		expect(harness.sends).toHaveLength(0);
	});

	it("a review timer firing while busy is resumed by onIdle", async () => {
		let idle = true;
		const harness = createHarness({
			config: { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 },
			isIdle: () => idle,
		});
		harness.supervisor.set("忙时不计时");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(harness.clock.pending()).toEqual([30_000]);

		idle = false;
		harness.clock.advance(30_000);
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(stateOf(harness).phase).toBe("waiting");
		expect(harness.clock.size()).toBe(0);

		// Maintenance finished without a new main run; the saved deadline is due.
		idle = true;
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(2);
		expect(stateOf(harness).phase).toBe("checking");
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(2);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
	});

	it("onIdle does not start a fresh initial acceptance", async () => {
		const harness = createHarness();
		harness.supervisor.set("未结束的轮次");
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(0);
		expect(stateOf(harness).phase).toBe("executing");
	});
});

describe("TaskGoalSupervisor invalidation", () => {
	it("set after detach re-enables supervision in this view", async () => {
		const harness = createHarness();
		harness.supervisor.set("失焦前");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);
		harness.supervisor.detach();
		expect(stateOf(harness).phase).toBe("pending");

		harness.supervisor.set("失焦后新目标");
		expect(stateOf(harness).phase).toBe("executing");
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("executing");

		await startRun(harness);
		expect(harness.checks).toHaveLength(2);
		expect(harness.checks[1].state.objective).toBe("失焦后新目标");
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("ignores a verdict that returns after cancellation and rechecks the new idle epoch once", async () => {
		const harness = createHarness();
		harness.supervisor.set("取消后重验");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);

		harness.supervisor.onPrimaryStart();
		expect(harness.checks[0].signal.aborted).toBe(true);
		expect(stateOf(harness).phase).toBe("executing");
		harness.supervisor.onPrimaryEnd();
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(stateOf(harness).phase).toBe("executing");

		// The provider ignores its abort signal and reports the old round's pass.
		await resolveCheck(harness, 0, { kind: "pass" });
		// The stale pass cannot complete the old round: exactly one fresh request
		// for the new idle epoch takes its place, with no overlap.
		expect(stateOf(harness).phase).toBe("checking");
		expect(harness.clock.size()).toBe(0);
		expect(harness.checks).toHaveLength(2);
		expect(harness.checks[1].state.objective).toBe("取消后重验");
		expect(harness.checks[1].state.version).toBe(stateOf(harness).version);
		expect(harness.checks[1].signal.aborted).toBe(false);

		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("replacing a goal invalidates the old in-flight request without starting a second one", async () => {
		const harness = createHarness();
		harness.supervisor.set("旧目标");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);

		const versionB = harness.supervisor.set("新目标");
		expect(stateOf(harness).version).toBe(versionB);
		expect(stateOf(harness).objective).toBe("新目标");
		expect(harness.checks[0].signal.aborted).toBe(true);
		harness.supervisor.onPrimaryEnd();
		await flush();
		expect(harness.checks).toHaveLength(1);

		await resolveCheck(harness, 0, { kind: "pass" });
		// The late old-goal pass neither completes nor sends; exactly one request
		// for the new version starts, without overlapping the settled one.
		expect(stateOf(harness).phase).toBe("checking");
		expect(stateOf(harness).version).toBe(versionB);
		expect(harness.checks).toHaveLength(2);
		expect(harness.checks[1].state.objective).toBe("新目标");
		expect(harness.checks[1].state.version).toBe(versionB);
		expect(harness.checks[1].signal.aborted).toBe(false);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("clear leaves a tombstone that suppresses a late verdict and survives reopen", async () => {
		const harness = createHarness();
		await materialize(harness);
		harness.supervisor.set("清除目标");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);

		harness.supervisor.clear();
		expect(harness.supervisor.state).toBeUndefined();
		expect(harness.checks[0].signal.aborted).toBe(true);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(harness.supervisor.state).toBeUndefined();
		expect(harness.clock.size()).toBe(0);
		expect(harness.sends).toHaveLength(0);

		const file = harness.manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		expect(
			harness.manager
				.getBranch()
				.some(entry => entry.type === "custom" && entry.customType === "task-goal" && entry.data),
		).toBe(true);
		await harness.manager.close();
		const reopened = await SessionManager.open(file);
		const resumed = createHarness({ manager: reopened, clock: harness.clock });
		resumed.supervisor.restore();
		expect(resumed.supervisor.state).toBeUndefined();
		expect(resumed.checks).toHaveLength(0);
		await reopened.close();
		harness.dir?.removeSync();
	});

	it("manual pause cancels work and only delivered user input resumes acceptance", async () => {
		const harness = createHarness();
		harness.supervisor.set("暂停目标");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);

		expect(harness.supervisor.pause()).toBe(true);
		expect(harness.checks[0].signal.aborted).toBe(true);
		expect(stateOf(harness).phase).toBe("paused");
		expect(harness.clock.size()).toBe(0);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("paused");

		harness.supervisor.onExternalSubmission();
		expect(stateOf(harness).phase).toBe("paused");
		harness.supervisor.onPrimaryStart();
		harness.supervisor.onPrimaryEnd();
		await flush();
		expect(stateOf(harness).phase).toBe("paused");
		expect(harness.checks).toHaveLength(1);
		expect(harness.supervisor.pause()).toBe(false);

		harness.supervisor.onUserMessage();
		expect(stateOf(harness).phase).toBe("executing");
		await startRun(harness);
		expect(harness.checks).toHaveLength(2);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
		expect(harness.supervisor.pause()).toBe(false);
	});

	it("detach stops timers without persisting a phase change", async () => {
		const harness = createHarness({ config: { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 } });
		harness.supervisor.set("失焦不改状态");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		const entriesBefore = harness.manager.getBranch().length;
		const changesBefore = harness.changes;

		harness.supervisor.detach();
		expect(harness.manager.getBranch().length).toBe(entriesBefore);
		expect(harness.changes).toBe(changesBefore);
		expect(harness.clock.size()).toBe(0);
		expect(stateOf(harness).phase).toBe("waiting");

		harness.supervisor.restore();
		expect(harness.manager.getBranch().length).toBe(entriesBefore);
		expect(stateOf(harness).phase).toBe("waiting");
		expect(harness.clock.pending()).toEqual([30_000]);
	});

	it("detach during an in-flight check derives pending without writing an entry", async () => {
		const harness = createHarness();
		harness.supervisor.set("失焦取消验收");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);
		const entriesBefore = harness.manager.getBranch().length;

		harness.supervisor.detach();
		expect(harness.checks[0].signal.aborted).toBe(true);
		expect(stateOf(harness).phase).toBe("pending");
		expect(harness.manager.getBranch().length).toBe(entriesBefore);

		harness.supervisor.restore();
		expect(stateOf(harness).phase).toBe("pending");
		expect(harness.manager.getBranch().length).toBe(entriesBefore);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("pending");
		expect(harness.checks).toHaveLength(1);
	});

	it("does nothing when idle with no goal", () => {
		const harness = createHarness();
		harness.supervisor.onPrimaryStart();
		harness.supervisor.onPrimaryEnd();
		harness.supervisor.onExternalSubmission();
		harness.supervisor.onUserMessage();
		expect(harness.supervisor.pause()).toBe(false);
		expect(harness.supervisor.state).toBeUndefined();
		expect(harness.checks).toHaveLength(0);
		expect(harness.sends).toHaveLength(0);
		expect(harness.clock.size()).toBe(0);
	});
});
