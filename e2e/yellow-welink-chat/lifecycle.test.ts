import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { client, yellowGroup } from "../yellow-welink/client";
import { model, textOf } from "./model";

interface Editor {
	paste(text: string): Promise<void>;
	keys(key: string): Promise<void>;
	wait(text: string, ms?: number): Promise<string>;
}
async function enter(ui: Editor, text: string) {
	await ui.paste(text);
	await ui.wait(text, 6000);
	await ui.keys("enter");
}

export default [
	test(
		"回复 CLI 卡住时实际超时，停止剩余分段且不重发，下一群任务仍成功",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			c.rows(c.yellow(100, "启动基线"));
			await fs.writeFile(c.reply, "");
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 124, rows: 39 });
			t.defer(() => c.control("reply.release", "ok"));
			await ui.wait("WeLink 仅接收", 9000);
			await enter(ui, "/welink on");
			await ui.wait("WeLink 接管中", 6000);
			await c.control("reply.mode", "timeout");
			m.plans.push({ text: `CLI_TIMEOUT_FIRST_SEGMENT${"合成正文🙂".repeat(270)}TIMEOUT_NO_LATER_SEGMENT` });
			c.rows(c.yellow(101, "发送会超时的长回答"));
			await t.wait(async () => (await c.events("reply")).length === 1, "外部程序已收到第一段且尚没有回执", 8500);
			const warning = await ui.wait("回复超时，未自动重发", 34_000);
			t.check(warning.includes("WeLink 接管中"), "只在本地报告超时，不停止接管", warning);
			await c.control("reply.release", "ok");
			await c.control("reply.mode", "ok");
			m.plans.push({ text: "NEXT_GROUP_TASK_AFTER_TIMEOUT" });
			c.rows(c.yellow(102, "超时后新的单独任务"));
			await t.wait(
				async () => (await c.events("reply")).at(-1)?.text === "【OMP】\nNEXT_GROUP_TASK_AFTER_TIMEOUT",
				"后续回复正常到达模拟发送工具",
				8500,
			);
			const [timedOut, next, ...extra] = await c.events("reply");
			t.check(
				timedOut.text?.startsWith("【OMP】\nCLI_TIMEOUT_FIRST_SEGMENT") &&
					!timedOut.text.includes("TIMEOUT_NO_LATER_SEGMENT") &&
					timedOut.group === yellowGroup &&
					next.group === yellowGroup,
				"只尝试超时的首段，未提交其余段；后续使用原完整群号",
				[timedOut, next],
			);
			t.equal(extra, []);
			t.equal(await c.events("reply-late-exit"), []);
			t.equal(m.requests.length, 2);
		},
		{ exclusive: true, timeoutMs: 64_000 },
	),

	test(
		"恢复目标模型失败触发实际会话回滚，原群静默批次仍能按原会话交付",
		async (t: Context) => {
			const c = await client(t);
			const removed = "retired-yellow-fixture";
			const current = "yellow-fixture";
			const m = await model(
				t,
				c.env,
				{ retry: { enabled: false, modelFallback: false } },
				{ modelIds: [current, removed] },
			);
			const targetId = crypto.randomUUID();
			const sessions = path.join(t.dir, "sessions");
			const scope = { env: m.env, cols: 138, rows: 41 };
			const unavailable = await terminal(
				t,
				[
					...m.args.slice(0, -2),
					"--model",
					`yellow-test/${removed}`,
					"--session-dir",
					sessions,
					"--session-id",
					targetId,
				],
				scope,
			);
			await unavailable.wait(removed, 8500);
			m.plans.push({ text: "TARGET_TRANSCRIPT_NOT_TO_BE_ADOPTED" });
			await enter(unavailable, "目标会话记录自己的模型和历史");
			await unavailable.wait("TARGET_TRANSCRIPT_NOT_TO_BE_ADOPTED", 8000);
			t.equal(m.requests[0].model, removed);
			await unavailable.keys("ctrl+d");
			try {
				await unavailable.wait("退出哨兵不会显示", 6500);
			} catch (error) {
				t.check(
					error instanceof Error && error.message.includes("退出码 0"),
					"目标会话正常退出并留下会话记录",
					error,
				);
			}
			await unavailable.close();
			await m.writeModels([current]);
			const clock = Date.now();
			await c.control("virtual-chat-clock", String(clock));
			c.rows(c.yellow(100, "启动基线"));
			await fs.writeFile(c.reply, "");
			const ui = await terminal(t, [...m.args, "--session-dir", sessions, "--yellow-welink"], scope);
			await ui.wait("WeLink 仅接收", 8500);
			m.plans.push({ text: "SOURCE_TRANSCRIPT_BEFORE_ROLLBACK" });
			await enter(ui, "原主会话历史不能被替换");
			await ui.wait("SOURCE_TRANSCRIPT_BEFORE_ROLLBACK", 8500);
			await enter(ui, "/welink on");
			await ui.wait("WeLink 接管中", 6000);
			c.rows(c.yellow(101, "失败切换期间应保留的群消息"));
			await t.wait(
				async () => (await c.events("message-read")).some(e => e.query?.includes("IN (101)")),
				"新记录已进入原会话静默窗口",
				5500,
			);
			await enter(ui, `/resume ${targetId}`);
			const failed = await ui.wait(`Could not restore model yellow-test/${removed}`, 9000);
			t.check(
				failed.includes("SOURCE_TRANSCRIPT_BEFORE_ROLLBACK") &&
					failed.includes("WeLink 接管中") &&
					!failed.includes("TARGET_TRANSCRIPT_NOT_TO_BE_ADOPTED"),
				"明确回滚到原会话，不改接管也不显示目标历史",
				failed,
			);
			t.equal(m.requests.length, 2);
			m.plans.push({ text: "SOURCE_REPLY_AFTER_ROLLBACK" });
			await c.control("virtual-chat-clock", String(clock + 2000));
			await t.wait(
				async () => (await c.events("reply")).some(reply => reply.text === "【OMP】\nSOURCE_REPLY_AFTER_ROLLBACK"),
				"回滚后原批次仍完整交付并回复",
				9000,
			);
			t.equal(m.requests.length, 3);
			t.equal(m.requests[2].model, current);
			t.equal(m.requests[2].messages.filter(msg => msg.role === "user").map(textOf), [
				"原主会话历史不能被替换",
				"失败切换期间应保留的群消息",
			]);
			t.equal(
				(await c.events("reply")).map(e => e.text),
				["【OMP】\nSOURCE_REPLY_AFTER_ROLLBACK"],
			);
		},
		{ exclusive: true, timeoutMs: 54_000 },
	),

	test(
		"旁观已完成的子代理房间不切换主会话，前后两批 Steer 都只交给主模型",
		async (t: Context) => {
			const c = await client(t);
			const participant = "observer-fixture";
			const workerTask = "ROOM-only synthetic assignment marker";
			const workerOutput = "RAW_CHILD_OUTPUT_NOT_FOR_YELLOW_GROUP";
			const clock = Date.now();
			const active = Promise.withResolvers<void>();
			const kickoff = "先准备一个真正的子代理会话";
			const m = await model(
				t,
				c.env,
				{ steeringMode: "all", task: { structured: true, prewalk: false } },
				{
					plan(request) {
						const users = request.messages.filter(msg => msg.role === "user").map(textOf);
						const hasToolResult = request.messages.some(msg => msg.role === "tool");
						if (users.some(input => input.includes(workerTask))) {
							if (hasToolResult) return {};
							return { tool: { name: "yield", args: { data: { result: workerOutput } } } };
						}
						if (users.includes("STEER_WHILE_OBSERVING_CHILD_ROOM"))
							return { text: "MAIN_BOTH_STEERS_DELIVERED_ONCE" };
						if (users.includes("MAIN_GROUP_TASK_DURING_OBSERVE"))
							return { gate: active.promise, beforeGate: "MAIN_ACTIVE_WHILE_VIEWING", text: "_FULL_REPLY" };
						if (!users.includes(kickoff)) return undefined;
						if (hasToolResult) return { text: "MAIN_DISPATCH_COMPLETED" };
						return {
							tool: {
								name: "task",
								args: {
									intent: "准备可旁观的合成子代理房间",
									context: "Read-only synthetic observer fixture.",
									tasks: [
										{
											name: participant,
											agent: "task",
											task: workerTask,
											solutionSpace: "Return only the fixture string.",
											outputSchema: {
												type: "object",
												properties: { result: { type: "string" } },
												required: ["result"],
											},
										},
									],
								},
							},
						};
					},
				},
			);
			c.rows(c.yellow(100, "启动基线"));
			await fs.writeFile(c.reply, "");
			await c.control("virtual-chat-clock", String(clock));
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 138, rows: 45 });
			await ui.wait("WeLink 仅接收", 8500);
			await enter(ui, kickoff);
			await ui.wait("MAIN_DISPATCH_COMPLETED", 15_000);
			await ui.wait("已完成", 9000);
			await enter(ui, "/welink on");
			await ui.wait("WeLink 接管中", 6000);
			const moveClock = async (ms: number) => {
				await c.control("virtual-chat-clock", String(clock + ms));
				await t.wait(
					async () => (await c.events("chat-clock")).some(e => e.at === clock + ms),
					"本例模拟时钟已推进",
					3000,
				);
			};
			const seen = (id: number) =>
				t.wait(
					async () => (await c.events("message-read")).some(e => e.query?.includes(`IN (${id})`)),
					`读取群记录 ${id}`,
					5000,
				);
			c.rows(c.yellow(101, "MAIN_GROUP_TASK_DURING_OBSERVE"));
			await seen(101);
			await moveClock(2000);
			await ui.wait("MAIN_ACTIVE_WHILE_VIEWING", 9000);
			c.rows(c.yellow(102, "STEER_BEFORE_OPENING_ROOM"));
			await seen(102);
			await moveClock(4000);
			await ui.wait("STEER_BEFORE_OPENING_ROOM", 8000);
			await ui.keys("ctrl+s");
			await ui.wait("Agent Hub", 9000);
			await ui.wait(participant, 6500);
			await ui.wait(/completed ROOM-only synthetic assignmen/, 6500);
			await ui.keys("enter");
			const observed = await ui.wait(workerOutput, 8500);
			t.check(
				observed.includes(workerTask) && !observed.includes("MAIN_ACTIVE_WHILE_VIEWING"),
				"屏幕确实在子代理房间，而非主会话或空选择器",
				observed,
			);
			c.rows(c.yellow(103, "STEER_WHILE_OBSERVING_CHILD_ROOM"));
			await seen(103);
			await moveClock(6000);
			await ui.wait("WeLink 收到新消息", 7500);
			active.resolve();
			await t.wait(
				async () =>
					(await c.events("reply")).some(reply => reply.text === "【OMP】\nMAIN_BOTH_STEERS_DELIVERED_ONCE"),
				"即使现在旁观子代理，仍收到主会话对两次追加的最终答复",
				12_000,
			);
			const matched = m.requests.filter(req =>
				req.messages.some(msg => msg.role === "user" && textOf(msg).includes("STEER_WHILE_OBSERVING_CHILD_ROOM")),
			);
			t.equal(matched.length, 1);
			t.equal(
				matched[0].messages
					.filter(msg => msg.role === "user")
					.map(textOf)
					.slice(-3),
				["MAIN_GROUP_TASK_DURING_OBSERVE", "STEER_BEFORE_OPENING_ROOM", "STEER_WHILE_OBSERVING_CHILD_ROOM"],
			);
			t.equal(
				(await c.events("reply")).map(reply => [reply.group, reply.text]),
				[
					[yellowGroup, "【OMP】\nMAIN_ACTIVE_WHILE_VIEWING_FULL_REPLY"],
					[yellowGroup, "【OMP】\nMAIN_BOTH_STEERS_DELIVERED_ONCE"],
				],
			);
		},
		{ exclusive: true, timeoutMs: 72_000 },
	),
];
