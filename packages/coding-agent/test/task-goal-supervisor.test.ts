import { describe, expect, it } from "bun:test";
import unattendedBlock from "../src/prompts/goals/goal-autopilot-unattended.md" with { type: "text" };
import {
	TASK_GOAL_AUTHORIZATION,
	TaskGoalSupervisor,
	type TaskGoalConfig,
	type TaskGoalState,
	type TaskGoalVerdict,
} from "@oh-my-pi/pi-coding-agent/session/task-goal";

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
	clock: FakeClock;
	supervisor: TaskGoalSupervisor;
	checks: CheckCall[];
	sends: SendCall[];
	config: TaskGoalConfig;
	changes: number;
	deliver: (text: string, isStillCurrent: () => boolean) => Promise<void>;
}

function createHarness(options?: {
	config?: TaskGoalConfig;
	isIdle?: () => boolean;
	deliver?: (text: string, isStillCurrent: () => boolean) => Promise<void>;
}): SupervisorHarness {
	const clock = createClock();
	const checks: CheckCall[] = [];
	const sends: SendCall[] = [];
	const isIdle = options?.isIdle ?? (() => true);
	const harness: SupervisorHarness = {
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

describe("TaskGoalSupervisor attachment", () => {
	it("keeps the exact objective in this supervisor only", () => {
		const harness = createHarness();
		const objective = "改造会话监督\n验收 1：首次真正结束后验收\n验收 2：保留目标原文";
		const version = harness.supervisor.set(objective);
		expect(harness.supervisor.state).toEqual({ version, objective, phase: "executing" });

		const fresh = createHarness();
		fresh.supervisor.attach();
		expect(fresh.supervisor.state).toBeUndefined();
		expect(fresh.checks).toHaveLength(0);
		expect(fresh.clock.size()).toBe(0);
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

		const completed = stateOf(harness);
		harness.supervisor.detach();
		harness.supervisor.attach();
		expect(stateOf(harness)).toEqual(completed);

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

	it("intervalSeconds zero checks as soon as due and still respects the review count cap", async () => {
		const harness = createHarness({ config: { reviewCount: 1, intervalSeconds: 0, maxRetries: 0 } });
		harness.supervisor.set("零间隔复核");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review?.dueAt).toBe(harness.clock.now());
		expect(harness.clock.pending()).toEqual([0]);

		harness.clock.advance(0);
		await flush();
		expect(harness.checks).toHaveLength(2);
		expect(stateOf(harness).phase).toBe("checking");
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
		expect(stateOf(harness).review).toMatchObject({ passed: 1 });
		expect(harness.clock.size()).toBe(0);

		harness.supervisor.onPrimaryEnd();
		harness.clock.advance(60_000);
		await flush();
		expect(harness.checks).toHaveLength(2);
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

	it("leaves a missing or unusable initial verdict pending", async () => {
		const harness = createHarness();
		harness.supervisor.set("无判定");
		await startRun(harness);
		await resolveCheck(harness, 0, undefined);
		expect(stateOf(harness).phase).toBe("pending");
		expect(harness.sends).toHaveLength(0);
		expect(harness.clock.size()).toBe(0);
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
		// 缺项续办 = 监督文本 + 空行 + 无人值守指令块原文，逐字拼接到同一条发送。
		expect(harness.sends[0].text).toBe("还缺验收 2 的证据，请补齐后重跑。\n\n" + unattendedBlock);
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
		// 授权续办是固定原文的例外：逐字发送且不追加指令块（块锚点句不得出现）。
		expect(harness.sends[0].text).toBe(TASK_GOAL_AUTHORIZATION);
		expect(harness.sends[0].text).not.toContain("禁止停下来等待用户决策");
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
		expect(sends[0].text).toBe("请继续补齐。\n\n" + unattendedBlock);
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

	it("preserves the review snapshot when a verdict lands while the host is busy and rechecks it at idle", async () => {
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
		// The busy pass is discarded, not counted: the snapshot stays parked as a
		// due waiting review behind a single busy-retry timer, with no send and
		// no new check while the host is busy.
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review?.config).toEqual({ reviewCount: 2, intervalSeconds: 30, maxRetries: 1 });
		expect(stateOf(harness).review).toMatchObject({ passed: 0, retries: 0 });
		expect(stateOf(harness).review?.dueAt).toBe(harness.clock.now());
		expect(harness.clock.pending()).toEqual([1_000]);
		expect(harness.sends).toHaveLength(0);
		expect(harness.checks).toHaveLength(2);

		idle = true;
		harness.clock.advance(1_000);
		await flush();
		expect(harness.checks).toHaveLength(3);
		expect(stateOf(harness).phase).toBe("checking");
		expect(stateOf(harness).review?.passed).toBe(0);
		await resolveCheck(harness, 2, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review).toMatchObject({ passed: 1, retries: 0 });
		expect(harness.clock.pending()).toEqual([30_000]);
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
		// The due timer is not dropped: a single busy-retry timer replaces it.
		expect(harness.clock.pending()).toEqual([1_000]);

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

	it("a review timer firing while busy retries on its own until the host is idle", async () => {
		let idle = true;
		const harness = createHarness({
			config: { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 },
			isIdle: () => idle,
		});
		harness.supervisor.set("忙时到点不丢复核");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(harness.clock.pending()).toEqual([30_000]);

		idle = false;
		harness.clock.advance(30_000);
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review?.dueAt).toBe(harness.clock.now());
		// The due timer is not dropped: one busy-retry timer replaces it, and a
		// busy onIdle notification neither starts a check nor arms a second timer.
		expect(harness.clock.pending()).toEqual([1_000]);
		harness.supervisor.onIdle();
		expect(harness.clock.pending()).toEqual([1_000]);

		harness.clock.advance(5_000);
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(stateOf(harness).phase).toBe("waiting");
		expect(harness.clock.pending()).toEqual([1_000]);

		// No host idle notification at all: the supervisor notices idle itself.
		idle = true;
		harness.clock.advance(999);
		await flush();
		expect(harness.checks).toHaveLength(1);
		harness.clock.advance(1);
		await flush();
		expect(harness.checks).toHaveLength(2);
		expect(stateOf(harness).phase).toBe("checking");
		expect(stateOf(harness).review?.passed).toBe(0);
		expect(harness.clock.size()).toBe(0);

		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(2);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review).toMatchObject({ passed: 1, retries: 0 });
		expect(harness.clock.pending()).toEqual([30_000]);
	});

	it("intervalSeconds zero while busy waits for idle instead of dropping the due review", async () => {
		let idle = true;
		const harness = createHarness({
			config: { reviewCount: 1, intervalSeconds: 0, maxRetries: 0 },
			isIdle: () => idle,
		});
		harness.supervisor.set("零间隔忙时复核");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(harness.clock.pending()).toEqual([0]);

		idle = false;
		harness.clock.advance(0);
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(stateOf(harness).phase).toBe("waiting");
		expect(harness.clock.pending()).toEqual([1_000]);

		idle = true;
		harness.clock.advance(1_000);
		await flush();
		expect(harness.checks).toHaveLength(2);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
		expect(stateOf(harness).review).toMatchObject({ passed: 1 });
		expect(harness.clock.size()).toBe(0);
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
		const versionA = harness.supervisor.set("旧目标");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);

		const versionB = harness.supervisor.set("新目标");
		expect(versionB).not.toBe(versionA);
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

	it("clear invalidates a late continuation and leaves no goal to reattach", async () => {
		const harness = createHarness();
		const version = harness.supervisor.set("清除目标");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);

		harness.supervisor.clear();
		expect(harness.supervisor.state).toBeUndefined();
		expect(harness.checks[0].signal.aborted).toBe(true);
		await resolveCheck(harness, 0, { kind: "continue", message: "请继续执行。" });
		expect(harness.supervisor.state).toBeUndefined();
		expect(harness.clock.size()).toBe(0);
		expect(harness.sends).toHaveLength(0);

		harness.supervisor.detach();
		harness.supervisor.attach();
		harness.supervisor.onPrimaryEnd();
		expect(harness.supervisor.state).toBeUndefined();
		expect(harness.checks).toHaveLength(1);
		expect(harness.supervisor.set("清除目标")).not.toBe(version);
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

		harness.supervisor.detach();
		harness.supervisor.attach();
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

	it("detach stops a review timer and attach resumes the retained deadline once", async () => {
		const harness = createHarness({ config: { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 } });
		harness.supervisor.set("失焦不改状态");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		const waiting = stateOf(harness);
		expect(waiting.phase).toBe("waiting");
		const changesBefore = harness.changes;

		harness.supervisor.detach();
		expect(harness.changes).toBe(changesBefore);
		expect(harness.clock.size()).toBe(0);
		expect(stateOf(harness)).toEqual(waiting);
		harness.clock.advance(10_000);

		harness.supervisor.attach();
		harness.supervisor.attach();
		expect(harness.changes).toBe(changesBefore + 1);
		expect(stateOf(harness)).toEqual(waiting);
		expect(harness.clock.pending()).toEqual([20_000]);
		expect(harness.checks).toHaveLength(1);
		harness.clock.advance(20_000);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).review?.passed).toBe(1);

		harness.supervisor.detach();
		harness.clock.advance(45_000);
		expect(harness.checks).toHaveLength(2);
		harness.supervisor.attach();
		expect(harness.clock.pending()).toEqual([0]);
		harness.clock.advance(0);
		await resolveCheck(harness, 2, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
		expect(stateOf(harness).review?.passed).toBe(2);
	});

	it("resumes a detached repeat check with the same passed count, config snapshot and retries", async () => {
		const config = { reviewCount: 2, intervalSeconds: 30, maxRetries: 1 };
		const harness = createHarness({ config });
		harness.supervisor.set("失焦期间保留第二次复核");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "pass" });
		harness.clock.advance(30_000);
		await resolveCheck(harness, 1, { kind: "pass" });
		harness.clock.advance(30_000);
		await rejectCheck(harness, 2);
		harness.clock.advance(30_000);

		harness.supervisor.detach();
		expect(harness.checks[3].signal.aborted).toBe(true);
		expect(stateOf(harness).phase).toBe("waiting");
		expect(stateOf(harness).review).toEqual({ config, passed: 1, retries: 1, dueAt: harness.clock.now() });
		harness.config = { reviewCount: 0, intervalSeconds: 5, maxRetries: 5 };
		harness.clock.advance(60_000);
		expect(harness.checks).toHaveLength(4);

		// The returning main view reports idle, but cannot overlap the cancelled call.
		harness.supervisor.attach();
		harness.supervisor.onIdle();
		expect(harness.checks).toHaveLength(4);
		await resolveCheck(harness, 3, { kind: "pass" });
		expect(harness.checks).toHaveLength(5);
		expect(stateOf(harness).phase).toBe("checking");
		expect(harness.checks[4].state.review).toEqual({
			config,
			passed: 1,
			retries: 1,
			dueAt: harness.clock.now() - 60_000,
		});

		// The stale pass did not complete the goal; the new failure exhausts
		// the original round's retry budget rather than opening a fresh one.
		await resolveCheck(harness, 4, undefined);
		expect(stateOf(harness).phase).toBe("pending");
		harness.clock.advance(60_000);
		expect(harness.checks).toHaveLength(5);
		expect(harness.sends).toHaveLength(0);
	});

	it("a cancelled initial check starts fresh only when the returning view reports idle", async () => {
		const harness = createHarness();
		harness.supervisor.set("失焦取消验收");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);
		harness.supervisor.attach();
		expect(harness.checks[0].signal.aborted).toBe(false);

		harness.supervisor.detach();
		expect(harness.checks[0].signal.aborted).toBe(true);
		expect(stateOf(harness).phase).toBe("pending");

		harness.supervisor.attach();
		expect(stateOf(harness).phase).toBe("pending");
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("pending");
		expect(harness.checks).toHaveLength(1);

		harness.supervisor.onIdle();
		expect(harness.checks).toHaveLength(2);
		expect(harness.checks[1].state.review).toBeUndefined();
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("runs one deferred acceptance on reattach when the run ended while detached", async () => {
		const harness = createHarness();
		harness.supervisor.set("失焦期间结束");
		harness.supervisor.detach();
		// The primary run ends while detached: no check may start yet.
		harness.supervisor.onPrimaryEnd();
		await flush();
		expect(stateOf(harness).phase).toBe("executing");
		expect(harness.checks).toHaveLength(0);

		harness.supervisor.attach();
		expect(harness.checks).toHaveLength(1);
		expect(stateOf(harness).phase).toBe("checking");
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");

		// The deferred round is consumed once; a second attach starts nothing.
		harness.supervisor.detach();
		harness.supervisor.attach();
		await flush();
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
