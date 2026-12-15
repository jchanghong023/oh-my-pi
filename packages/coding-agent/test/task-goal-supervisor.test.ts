import { describe, expect, it } from "bun:test";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import unattendedBlock from "../src/prompts/goals/goal-autopilot-unattended.md" with { type: "text" };
import {
	TASK_GOAL_AUTHORIZATION,
	TaskGoalSupervisor,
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
	supervisor: TaskGoalSupervisor;
	checks: CheckCall[];
	sends: SendCall[];
	changes: number;
	deliver: (text: string, isStillCurrent: () => boolean) => Promise<void>;
}

function createHarness(options?: {
	isIdle?: () => boolean;
	deliver?: (text: string, isStillCurrent: () => boolean) => Promise<void>;
}): SupervisorHarness {
	const checks: CheckCall[] = [];
	const sends: SendCall[] = [];
	const harness: SupervisorHarness = {
		checks,
		sends,
		changes: 0,
		deliver:
			options?.deliver ??
			(async (text, isStillCurrent) => {
				sends.push({ text, isStillCurrent });
			}),
		supervisor: undefined as unknown as TaskGoalSupervisor,
	};
	harness.supervisor = new TaskGoalSupervisor({
		isIdle: options?.isIdle ?? (() => true),
		check: (state, signal) => {
			const result = deferred<TaskGoalVerdict | undefined>();
			checks.push({ state, signal, result });
			return result.promise;
		},
		send: (text, isStillCurrent) => harness.deliver(text, isStillCurrent),
		onChange: () => {
			harness.changes++;
		},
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
		expect(fresh.sends).toHaveLength(0);
	});
});

describe("TaskGoalSupervisor single acceptance", () => {
	it("completes immediately on the first valid pass and never checks again", async () => {
		const harness = createHarness();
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
		});

		const completed = stateOf(harness);
		harness.supervisor.detach();
		harness.supervisor.attach();
		expect(stateOf(harness)).toEqual(completed);

		harness.supervisor.onPrimaryEnd();
		harness.supervisor.onUserMessage();
		harness.supervisor.onPrimaryStart();
		harness.supervisor.onPrimaryEnd();
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(harness.sends).toHaveLength(0);
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("leaves a missing, unusable or rejected verdict pending without automatic retries", async () => {
		const harness = createHarness();
		harness.supervisor.set("无判定");
		await startRun(harness);
		await resolveCheck(harness, 0, undefined);
		expect(harness.supervisor.state).toEqual({
			version: expect.any(String),
			objective: "无判定",
			phase: "pending",
		});
		expect(harness.sends).toHaveLength(0);

		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(stateOf(harness).phase).toBe("pending");

		harness.supervisor.onUserMessage();
		await startRun(harness);
		expect(harness.checks).toHaveLength(2);
		await rejectCheck(harness, 1);
		expect(stateOf(harness).phase).toBe("pending");
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(2);
	});
});

describe("TaskGoalSupervisor continuations", () => {
	it("sends concrete continue text as a user continuation and stays pending", async () => {
		const harness = createHarness();
		harness.supervisor.set("缺项续办");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "continue", message: "还缺验收 2 的证据，请补齐后重跑。" });
		expect(harness.sends).toHaveLength(1);
		// 缺项续办 = 监督文本 + 空行 + 无人值守指令块原文，逐字拼接到同一条发送。
		expect(harness.sends[0].text).toBe("还缺验收 2 的证据，请补齐后重跑。\n\n" + unattendedBlock);
		expect(harness.supervisor.state).toEqual({
			version: expect.any(String),
			objective: "缺项续办",
			phase: "pending",
		});
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(1);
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

	it("rechecks at idle when a continuation send is rejected as busy", async () => {
		let idle = true;
		let attempts = 0;
		const harness = createHarness({
			isIdle: () => idle,
			deliver: async () => {
				attempts++;
				// A concurrent run/maintenance claims the host before the send commits.
				idle = false;
				throw new AgentBusyError();
			},
		});
		harness.supervisor.set("忙时续办被拒");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "continue", message: "请补齐验收 2。" });
		expect(attempts).toBe(1);
		expect(stateOf(harness).phase).toBe("pending");
		expect(harness.checks).toHaveLength(1);

		// Still busy: no new review starts.
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(1);

		// The busy span ends: the pending goal gets its deferred review, not a
		// permanent pending phase.
		idle = true;
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(2);
		expect(stateOf(harness).phase).toBe("checking");
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("does not retry a non-busy send failure while the host is busy", async () => {
		let idle = true;
		let attempts = 0;
		const harness = createHarness({
			isIdle: () => idle,
			deliver: async () => {
				attempts++;
				// A real dispatch failure that happens to overlap maintenance.
				idle = false;
				throw new PromptDroppedError();
			},
		});
		harness.supervisor.set("真实失败不重试");
		await startRun(harness);
		await resolveCheck(harness, 0, { kind: "continue", message: "请补齐验收 2。" });
		expect(attempts).toBe(1);
		expect(stateOf(harness).phase).toBe("pending");

		idle = true;
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(1);
		expect(attempts).toBe(1);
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
		await startRun(harness);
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
	});
});

describe("TaskGoalSupervisor busy host", () => {
	it("discards a verdict that lands while the host is busy without completing or sending", async () => {
		let idle = true;
		const harness = createHarness({ isIdle: () => idle });
		harness.supervisor.set("忙时不提交");
		await startRun(harness);
		expect(harness.checks).toHaveLength(1);

		idle = false;
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(harness.supervisor.state).toEqual({
			version: expect.any(String),
			objective: "忙时不提交",
			phase: "pending",
		});
		expect(harness.sends).toHaveLength(0);
		expect(harness.checks).toHaveLength(1);

		idle = true;
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(2);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});

	it("does not start a fresh initial acceptance on idle", async () => {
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
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("paused");

		harness.supervisor.detach();
		harness.supervisor.attach();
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
		harness.supervisor.onUserMessage();
		expect(harness.supervisor.pause()).toBe(false);
		expect(harness.supervisor.state).toBeUndefined();
		expect(harness.checks).toHaveLength(0);
		expect(harness.sends).toHaveLength(0);
	});
});
