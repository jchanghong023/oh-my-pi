import { describe, expect, it } from "bun:test";
import { setImmediate as flush } from "node:timers/promises";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import unattendedBlock from "../src/prompts/goals/goal-autopilot-unattended.md" with { type: "text" };
import {
	TaskGoalSupervisor,
	type TaskGoalState,
	type TaskGoalVerdict,
} from "@oh-my-pi/pi-coding-agent/session/task-goal";

interface CheckCall {
	state: TaskGoalState;
	signal: AbortSignal;
	result: PromiseWithResolvers<TaskGoalVerdict | undefined>;
}

interface SendCall {
	text: string;
	isStillCurrent: () => boolean;
}

interface SupervisorHarness {
	supervisor: TaskGoalSupervisor;
	checks: CheckCall[];
	sends: SendCall[];
}

function createHarness(options?: {
	isIdle?: () => boolean;
	deliver?: (text: string, isStillCurrent: () => boolean) => Promise<void>;
}): SupervisorHarness {
	const checks: CheckCall[] = [];
	const sends: SendCall[] = [];
	const supervisor = new TaskGoalSupervisor({
		isIdle: options?.isIdle ?? (() => true),
		check: (state, signal) => {
			const result = Promise.withResolvers<TaskGoalVerdict | undefined>();
			checks.push({ state, signal, result });
			return result.promise;
		},
		send:
			options?.deliver ??
			(async (text, isStillCurrent) => {
				sends.push({ text, isStillCurrent });
			}),
		onChange: () => {},
	});
	return { checks, sends, supervisor };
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

	it("does not deliver a held continuation into a newer primary round", async () => {
		const releaseSend = Promise.withResolvers<void>();
		const delivered: string[] = [];
		const harness = createHarness({
			deliver: async (text, isStillCurrent) => {
				await releaseSend.promise;
				if (isStillCurrent()) delivered.push(text);
			},
		});
		harness.supervisor.set("发送竞态");
		await startRun(harness);
		try {
			await resolveCheck(harness, 0, { kind: "continue", message: "请继续补齐。" });
			harness.supervisor.onPrimaryStart();
			harness.supervisor.onPrimaryEnd();
		} finally {
			releaseSend.resolve();
			await flush();
		}
		expect(delivered).toEqual([]);
		expect(stateOf(harness).phase).toBe("checking");
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});
});

describe("TaskGoalSupervisor busy host", () => {
	it("defers the initial acceptance until the host finishes post-round work", async () => {
		let idle = false;
		const harness = createHarness({ isIdle: () => idle });
		harness.supervisor.set("先收尾再验收");

		await startRun(harness);
		harness.supervisor.onIdle();
		await flush();
		expect(harness.checks).toHaveLength(0);
		expect(stateOf(harness).phase).toBe("executing");

		idle = true;
		harness.supervisor.onIdle();
		expect(harness.checks).toHaveLength(1);
		await resolveCheck(harness, 0, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
	});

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

	it("remembers an idle notification while a detach-cancelled check is still settling", async () => {
		const harness = createHarness();
		harness.supervisor.set("返回主会话后验收");
		await startRun(harness);

		harness.supervisor.detach();
		harness.supervisor.attach();
		harness.supervisor.onIdle();
		expect(harness.checks).toHaveLength(1);
		expect(harness.checks[0].signal.aborted).toBe(true);
		expect(stateOf(harness).phase).toBe("pending");

		await resolveCheck(harness, 0, { kind: "continue", message: "旧验收不得要求续办。" });
		expect(harness.sends).toEqual([]);
		expect(harness.checks).toHaveLength(2);
		await resolveCheck(harness, 1, { kind: "pass" });
		expect(stateOf(harness).phase).toBe("complete");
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
