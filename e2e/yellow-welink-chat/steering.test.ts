import * as fs from "node:fs/promises";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { client, yellowGroup } from "../yellow-welink/client";
import { model, textOf } from "./model";

export default [
	test(
		"群任务忙时分别接纳两次补充，模型继续执行且最终答复仅发送一次",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env, { steeringMode: "all" });
			c.rows(c.yellow(100, "起始基线"));
			await fs.writeFile(c.reply, "");
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 126, rows: 39 });
			await ui.wait("WeLink 仅接收");
			await ui.paste("/welink on");
			await ui.wait("/welink on", 6000);
			await ui.keys("enter");
			await ui.wait("WeLink 接管中");
			const active = Promise.withResolvers<void>();
			m.plans.push(
				{ gate: active.promise, beforeGate: "STARTED_TASK_A", text: "——首条普通回复完整" },
				{ text: "两条补充共享的最终答复" },
			);
			c.rows(c.yellow(101, "GROUP_TASK_A"));
			await ui.wait("STARTED_TASK_A", 10_000);
			t.equal(m.requests.length, 1);
			c.rows(c.yellow(102, "FOLLOWUP_B_E2E"));
			await ui.wait("FOLLOWUP_B_E2E", 8000);
			c.rows(c.yellow(103, "FOLLOWUP_C_E2E"));
			await ui.wait("FOLLOWUP_C_E2E", 8000);
			t.equal(m.requests.length, 1);
			t.equal(await c.events("reply"), []);
			active.resolve();
			await t.wait(
				async () => (await c.events("reply")).length >= 2,
				"忙时排队的补充继续同一任务且完整回复回群",
				12_000,
			);
			t.equal(m.requests.length, 2);
			t.equal(m.requests[1].messages.filter(msg => msg.role === "user").map(textOf), [
				"GROUP_TASK_A",
				"FOLLOWUP_B_E2E",
				"FOLLOWUP_C_E2E",
			]);
			t.equal(
				(await c.events("reply")).map(e => [e.group, e.text]),
				[
					[yellowGroup, "【OMP】\nSTARTED_TASK_A——首条普通回复完整"],
					[yellowGroup, "【OMP】\n两条补充共享的最终答复"],
				],
			);
		},
		{ exclusive: true, timeoutMs: 52_000 },
	),

	test(
		"断线时切换会话不能证明收件边界：重连提示重发且不回放旧会话消息",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			c.rows(c.yellow(100, "起始基线"));
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 126, rows: 39 });
			await ui.wait("WeLink 仅接收");
			m.plans.push({ text: "OLD_SESSION_DONE" });
			c.rows(c.yellow(101, "旧主会话确实收到的输入"));
			await ui.wait("OLD_SESSION_DONE", 10_000);
			await c.control("client.pid", "offline");
			await ui.wait("WeLink 已暂停收发", 9000);
			c.rows(c.yellow(102, "断线时旧会话未读，不能投递至新会话"));
			await ui.paste("/new");
			await ui.wait("/new", 6000);
			await ui.keys("enter");
			await t.wait(
				async () => !(await ui.screen()).includes("OLD_SESSION_DONE"),
				"切换已提交，旧会话正文不在屏幕",
				8000,
			);
			c.rows(c.yellow(103, "重连前未知边界中的记录"));
			await c.control("client.pid", "4243");
			await ui.wait("可能跳过了群消息，请重新发送", 12_000);
			m.plans.push({ text: "NEW_SESSION_ONLY_FRESH_GROUP_INPUT" });
			c.rows(c.yellow(104, "重连后明确新增的记录"));
			await ui.wait("NEW_SESSION_ONLY_FRESH_GROUP_INPUT", 10_000);
			t.equal(m.requests.length, 2);
			t.equal(m.requests[1].messages.filter(msg => msg.role === "user").map(textOf), ["重连后明确新增的记录"]);
			t.equal(await c.events("reply"), []);
		},
		{ exclusive: true, timeoutMs: 60_000 },
	),
];
