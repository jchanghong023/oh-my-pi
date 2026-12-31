import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { client, yellowGroup } from "../yellow-welink/client";
import { enter, model, setTakeover, textOf } from "./model";

export default [
	test(
		"群命令逐条处理，不进模型：帮助、状态、目录、停止和新建会话",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			const prior = path.join(t.cwd, "历史目录");
			await fs.mkdir(prior);
			c.rows(c.yellow(100, "初始基线"));
			await fs.writeFile(c.reply, "");
			const opts = { env: m.env, cols: 128, rows: 38 };
			const other = await terminal(t, m.args, { ...opts, cwd: prior });
			await other.wait("yellow-fixture");
			m.plans.push({ text: "SAVED_PRIOR_PROJECT" });
			await enter(other, "介绍这个项目");
			await other.wait("SAVED_PRIOR_PROJECT");
			await other.keys("ctrl+d");
			await other.close();
			const ui = await terminal(t, [...m.args, "--yellow-welink"], opts);
			await ui.wait("WeLink 仅接收");
			await setTakeover(ui, "on");
			let id = 100;
			const send = (text: string) => c.rows(c.yellow(++id, text));
			const bodies = async () => (await c.events("reply")).map(e => e.text ?? "");
			async function waitReply(fragment: string) {
				await t.wait(
					async () => (await bodies()).some(text => text.includes(fragment)),
					"群里收到回复：" + fragment,
					7500,
				);
			}
			for (const command of ["/help", "/pwd", "/status"]) send(command);
			await t.wait(async () => (await bodies()).length === 3, "帮助、目录和状态均已回群");
			const replies = await bodies();
			t.equal(replies.length, 3);
			t.check(
				["/help", "/pwd", "/list", "/move 3", "/status", "/stop", "/new"].every(cmd => replies[0].includes(cmd)),
				"帮助列出七个群命令",
				replies[0],
			);
			t.equal(replies[1], `【OMP】\n${t.cwd}`);
			t.check(
				replies[2].includes("yellow-fixture") && replies[2].includes(t.cwd) && replies[2].includes("空闲"),
				"状态返回模型、工作目录和空闲",
				replies[2],
			);
			t.equal(m.requests.length, 1);
			m.plans.push({ text: "已记录项目计划" });
			send("记录一下本周需要发布新版");
			await waitReply("已记录项目计划");
			send("/list");
			await waitReply(prior);
			const list = (await bodies()).find(text => text.includes(prior) && /\d+\. /.test(text)) ?? "";
			const target = list
				.split("\n")
				.find(line => line.includes(prior))
				?.match(/^(\d+)\. /)?.[1];
			t.check(target, "正常 /list 给历史目录分配编号", list);
			await fs.writeFile(path.join(prior, "release.txt"), "PRIOR_RELEASE_PLAN");
			m.plans.push({ tool: { name: "read", args: { path: "release.txt" } } }, { text: "DIALOGUE_SURVIVES_MOVE" });
			const task = "读取 release.txt，在这个项目里继续制定发布计划";
			c.rows(
				c.yellow(++id, "/list"),
				c.yellow(++id, `/move ${target}`),
				c.yellow(++id, "/pwd"),
				c.yellow(++id, task),
			);
			await waitReply(`【OMP】\n${prior}`);
			const moved = await bodies();
			const pwd = moved.indexOf(`【OMP】\n${prior}`);
			t.equal(moved[pwd - 1], `【OMP】\n已切换目录\n${prior}`);
			await waitReply("DIALOGUE_SURVIVES_MOVE");
			t.equal(m.requests.length, 4);
			t.equal(m.requests[3].messages.filter(x => x.role === "user" && textOf(x).includes(task)).length, 1);
			t.check(
				textOf(m.requests[3].messages.find(x => x.role === "tool")).includes("PRIOR_RELEASE_PLAN"),
				"切换后紧随的任务在目标目录读取发布计划",
				m.requests[3],
			);
			t.check(
				m.requests[2].messages.some(x => x.role === "assistant" && textOf(x).includes("已记录项目计划")),
				"移动目录后保留之前对话",
				m.requests[2],
			);
			const held = Promise.withResolvers<void>();
			m.plans.push({ gate: held.promise, beforeGate: "ABORTED_PARTIAL_E2E" });
			send("请生成详细发布报告");
			await ui.wait("ABORTED_PARTIAL_E2E");
			const beforeStop = (await bodies()).length;
			c.rows(c.yellow(++id, "/list"), c.yellow(++id, "/stop"));
			await waitReply("已中断当前任务");
			await t.wait(
				async () => (await bodies()).slice(beforeStop).some(text => text.includes(`${prior}（当前）`)),
				"生成报告期间查询目录并中断任务，目录列表仍标明移动后的当前目录",
			);
			held.resolve();
			const stopped = await bodies();
			t.check(!stopped.some(s => s.includes("ABORTED_PARTIAL_E2E")), "/stop 中断且不发送残稿", stopped);
			send("/new");
			await waitReply("已新建会话");
			m.plans.push({ text: "NEW_SESSION_REPLY" });
			send("介绍当前项目");
			await waitReply("NEW_SESSION_REPLY");
			t.equal(m.requests.length, 6);
			t.equal(m.requests[5].messages.filter(x => x.role === "user").map(textOf), ["介绍当前项目"]);
			t.equal(
				(await c.events("reply")).filter(
					r => r.group !== yellowGroup || !r.text?.startsWith("【OMP】") || r.keyPresent,
				),
				[],
			);
		},
		{ exclusive: true, timeoutMs: 82_000 },
	),

	test(
		"长报告按顺序完整回群，后续工具调用只发送最终正文",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			c.rows(c.yellow(100, "基线"));
			await fs.writeFile(c.reply, "");
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 118, rows: 35 });
			await ui.wait("WeLink 仅接收");
			await setTakeover(ui, "on");
			const replies = () => c.events("reply");
			const long =
				Array.from(
					{ length: 20 },
					(_, i) => `第 ${i + 1} 个项目：完成了接口联调与回归测试，已更新发布说明。下周安排试运行，收集用户反馈。`,
				).join("\n") + "报告结束";
			m.plans.push({ text: long });
			c.rows(c.yellow(101, "汇总各个项目的周报"));
			await t.wait(
				async () => (await replies()).at(-1)?.text?.endsWith("报告结束") === true,
				"所有分段顺序发送完毕",
				10_000,
			);
			const parts = (await replies()).map(e => e.text ?? "");
			t.check(
				parts.length >= 2 && parts.every(p => p.startsWith("【OMP】\n") && Buffer.byteLength(p) <= 2000),
				"每一段均带前缀且不超 UTF-8 字节上限",
				parts.map(p => Buffer.byteLength(p)),
			);
			t.equal(parts.map(p => p.slice("【OMP】\n".length)).join(""), long);
			await fs.writeFile(path.join(t.cwd, "tool-only.txt"), "TOOL_ONLY_HIDDEN_VALUE");
			m.plans.push(
				{ thinking: "PRIVATE_MODEL_REASON_E2E", tool: { name: "read", args: { path: "tool-only.txt" } } },
				{ text: "AFTER_TOOL_ONLY" },
			);
			c.rows(c.yellow(104, "读取 tool-only.txt 并总结"));
			await t.wait(
				async () => (await replies()).at(-1)?.text?.includes("AFTER_TOOL_ONLY") === true,
				"只执行工具的消息不回群；其后新生成的普通正文照常发送",
				9000,
			);
			const actual = (await replies()).slice(parts.length).map(e => e.text);
			t.equal(actual, ["【OMP】\nAFTER_TOOL_ONLY"]);
			t.equal(m.requests.length, 3);
			t.check(
				textOf(m.requests[2].messages.find(msg => msg.role === "tool")).includes("TOOL_ONLY_HIDDEN_VALUE"),
				"工具实际读取文件但不直接回群",
				m.requests[2],
			);
		},
		{ exclusive: true, timeoutMs: 62_000 },
	),
];
