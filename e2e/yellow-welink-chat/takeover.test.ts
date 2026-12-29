import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { client, yellowGroup } from "../yellow-welink/client";
import { enter, model, setTakeover, textOf } from "./model";

export default [
	...(["验收", "前台压缩"] as const).map(work =>
		test(
			`手机 /stop 中断${work}，不应用迟到结果`,
			async (t: Context) => {
				const c = await client(t);
				const m = await model(t, c.env, { compaction: { enabled: false, keepRecentTokens: 1 } });
				await fs.writeFile(c.reply, "");
				c.rows(c.yellow(100, "历史基线"));
				const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 128, rows: 38 });
				await ui.wait("WeLink 仅接收");
				const review = work === "验收";
				const held = Promise.withResolvers<void>();
				if (!review) {
					m.plans.push({
						text: [
							"EARLIER_DISCUSSION",
							"The local project contains a collection of weather observations from three field stations.",
							"North Ridge reported a short gap around noon while its battery was being replaced.",
							"At Lake View, the rain gauge was recalibrated after the morning readings.",
							"The downtown sensor had a stable connection throughout the day.",
							"We agreed to preserve the raw timestamps and annotate missing values rather than interpolate.",
							"The summary should compare only the intervals where all stations reported measurements.",
							"An appendix will list maintenance windows, calibration changes and the source filenames.",
							"Before publishing the report, check that the chart legend uses the same units as the table.",
						].join("\n"),
					});
				}
				m.plans.push({ text: "PRIMARY_REPLY_COMPLETE" });
				if (review) {
					m.plans.push({
						gate: held.promise,
						text: JSON.stringify({ kind: "continue", message: "LATE_CONTINUE" }),
					});
					await enter(ui, "/vibe");
					await ui.wait("Vibe mode enabled.");
					await enter(ui, "/task-goal set Verify the isolated phone fixture.");
				} else {
					// With one retained token, soft compaction summarizes history and the split turn in parallel.
					m.plans.push(
						{ gate: held.promise, text: "LATE_HISTORY_SUMMARY" },
						{ gate: held.promise, text: "LATE_PREFIX_SUMMARY" },
					);
					await enter(ui, "Provide background for the local summary.");
					await ui.wait("EARLIER_DISCUSSION");
					await enter(ui, "Keep this latest question.");
					await ui.wait("PRIMARY_REPLY_COMPLETE");
					await enter(ui, "/compact soft");
				}
				const expectedRequests = review ? 2 : 4;
				await t.wait(() => m.requests.length === expectedRequests, `${work}已请求模型`, 12_000);
				if (!review) {
					const summaries = m.requests
						.slice(2)
						.map(req => textOf(req.messages.filter(msg => msg.role === "user").at(-1)));
					const history = summaries.findIndex(text => text.includes("EARLIER_DISCUSSION"));
					t.check(
						history !== -1 && summaries[1 - history].includes("Keep this latest question."),
						"历史和当前轮前缀分别进入压缩",
						summaries,
					);
				}
				await setTakeover(ui, "on");
				c.rows(c.yellow(101, "/status"), c.yellow(102, "/stop"));
				const result = review ? "目标已暂停" : "已请求停止前台压缩";
				await t.wait(async () => (await c.events("reply")).some(e => e.text?.includes(result)), result, 8000);
				if (!review) t.equal((await c.events("reply"))[0].text?.includes("任务：忙碌"), true);
				await ui.wait(review ? "目标已暂停" : "Soft compaction cancelled");
				held.resolve();
				c.rows(c.yellow(103, "/status"));
				await t.wait(async () => (await c.events("reply")).length === 3, "停止后可查询状态", 8000);
				t.equal((await c.events("reply"))[2].text?.includes("任务：空闲"), true);
				t.equal(m.requests.length, expectedRequests);
			},
			{ exclusive: true, timeoutMs: 50_000 },
		),
	),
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
			await enter(other, "培养真实的历史目录记录");
			await other.wait("SAVED_PRIOR_PROJECT");
			await other.keys("ctrl+d");
			await other.close();
			const ui = await terminal(t, [...m.args, "--yellow-welink"], opts);
			await ui.wait("WeLink 仅接收");
			await setTakeover(ui, "on");
			let id = 100;
			const send = (text: string, files?: string) => c.rows(c.yellow(++id, text, files));
			const bodies = async () => (await c.events("reply")).map(e => e.text ?? "");
			async function waitReply(fragment: string) {
				await t.wait(
					async () => (await bodies()).some(text => text.includes(fragment)),
					"群里收到回复：" + fragment,
					7500,
				);
			}
			for (const command of [
				"/help",
				"/pwd",
				"/status",
				"/move 1",
				"/move C:\\fake-target",
				"/move 1 2",
				"/stop flag",
				"/stop",
			])
				send(command);
			await waitReply("当前没有运行中的主任务");
			const replies = await bodies();
			t.equal(replies.length, 8);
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
			t.check(
				replies[3].includes("编号无效") &&
					replies[4].includes("用法：/move") &&
					replies[5].includes("用法：/move") &&
					replies[6].includes("/stop 不接受参数"),
				"没有列表、路径、多个参数和多余参数均不能改目录或中断",
				replies.slice(3),
			);
			t.equal(m.requests.length, 1);
			// Invalid metadata is not proof that a message was a plain-text command.
			m.plans.push({ text: "BAD_ATTACHMENT_WAS_A_PROMPT" });
			send("/pwd", Buffer.from("truncated-file-list").toString("base64"));
			await waitReply("BAD_ATTACHMENT_WAS_A_PROMPT");
			t.equal(textOf(m.requests[1].messages.filter(x => x.role === "user").at(-1)), "/pwd");
			send("/list");
			await waitReply(prior);
			const list = (await bodies()).find(text => text.includes(prior) && /\d+\. /.test(text)) ?? "";
			const target = list
				.split("\n")
				.find(line => line.includes(prior))
				?.match(/^(\d+)\. /)?.[1];
			t.check(target, "正常 /list 给历史目录分配编号", list);
			c.rows(c.yellow(++id, `/move ${target}`), c.yellow(++id, "/pwd"));
			await waitReply(`【OMP】\n${prior}`);
			t.equal((await bodies()).slice(-2), [`【OMP】\n已切换目录\n${prior}`, `【OMP】\n${prior}`]);
			m.plans.push({ text: "DIALOGUE_SURVIVES_MOVE" });
			send("移动后继续会话");
			await waitReply("DIALOGUE_SURVIVES_MOVE");
			t.check(
				m.requests[2].messages.some(
					x => x.role === "assistant" && textOf(x).includes("BAD_ATTACHMENT_WAS_A_PROMPT"),
				),
				"移动目录后保留之前对话",
				m.requests[2],
			);
			const held = Promise.withResolvers<void>();
			m.plans.push({ gate: held.promise, beforeGate: "ABORTED_PARTIAL_E2E" });
			send("准备被群命令中止的模型请求");
			await ui.wait("ABORTED_PARTIAL_E2E");
			send("/new");
			send("/stop");
			await waitReply("已中断当前任务");
			held.resolve();
			const stopped = await bodies();
			t.check(
				stopped.some(s => s.includes("当前忙碌")) && !stopped.some(s => s.includes("ABORTED_PARTIAL_E2E")),
				"忙时拒绝新会话、/stop 中断且不发送残稿",
				stopped,
			);
			send("静默期待撤销消息");
			send("/stop");
			await waitReply("已取消待提交的群消息");
			send("/new");
			await waitReply("已新建会话");
			m.plans.push({ text: "NEW_SESSION_REPLY" });
			send("新会话唯一输入");
			await waitReply("NEW_SESSION_REPLY");
			t.equal(m.requests.length, 5);
			t.equal(m.requests[4].messages.filter(x => x.role === "user").map(textOf), ["新会话唯一输入"]);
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
		"长回复按 UTF-8 分段，接管关闭取消剩余段，发送失败不重发并可处理下一批",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			c.rows(c.yellow(100, "基线"));
			await fs.writeFile(c.reply, "");
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 118, rows: 35 });
			await ui.wait("WeLink 仅接收");
			await setTakeover(ui, "on");
			const replies = () => c.events("reply");
			const long = `开头${"🙂短段落".repeat(410)}结尾`;
			m.plans.push({ text: long });
			c.rows(c.yellow(101, "长回复按段完整回群"));
			await t.wait(
				async () => (await replies()).at(-1)?.text?.endsWith("结尾") === true,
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
			await c.control("reply.mode", "hold");
			m.plans.push({ text: `中途关闭${long}` });
			c.rows(c.yellow(102, "下一份长回答第一段后关闭接管"));
			await t.wait(
				async () => (await replies()).length === parts.length + 1,
				"第一段已交给发送工具，剩余段尚未提交",
				7000,
			);
			await setTakeover(ui, "off");
			await c.control("reply.release", "ok");
			await setTakeover(ui, "on");
			await c.control("reply.mode", "fail");
			m.plans.push({ text: "FAILED_REPLY_MUST_NOT_RETRY" });
			c.rows(c.yellow(103, "模拟发送工具拒绝"));
			await ui.wait("未自动重发");
			await c.control("reply.mode", "ok");
			await fs.writeFile(path.join(t.cwd, "tool-only.txt"), "TOOL_ONLY_HIDDEN_VALUE");
			m.plans.push({ tool: { name: "read", args: { path: "tool-only.txt" } } }, { text: "AFTER_TOOL_ONLY" });
			c.rows(c.yellow(104, "没有可发送的普通正文"));
			await t.wait(
				async () => (await replies()).at(-1)?.text?.includes("AFTER_TOOL_ONLY") === true,
				"只执行工具的消息不回群；其后新生成的普通正文照常发送",
				9000,
			);
			m.plans.push({ text: "FOLLOWING_GROUP_TASK_SUCCEEDS" });
			c.rows(c.yellow(105, "发生失败后仍能执行的新任务"));
			await t.wait(
				async () => (await replies()).at(-1)?.text?.includes("FOLLOWING_GROUP_TASK_SUCCEEDS") === true,
				"后续任务照常回复",
				9000,
			);
			const actual = (await replies()).slice(parts.length).map(e => e.text);
			t.equal(actual.length, 4);
			t.check(actual[0]?.startsWith("【OMP】\n中途关闭开头"), "关闭前只交给发送工具第一个分段", actual[0]);
			t.equal(actual.slice(1), [
				"【OMP】\nFAILED_REPLY_MUST_NOT_RETRY",
				"【OMP】\nAFTER_TOOL_ONLY",
				"【OMP】\nFOLLOWING_GROUP_TASK_SUCCEEDS",
			]);
			t.equal(m.requests.length, 6);
		},
		{ exclusive: true, timeoutMs: 62_000 },
	),

	test(
		"没有发送工具时仍接收；断线后拒绝更换群号并恢复原群游标",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			c.rows(c.yellow(100, "基线"));
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 118, rows: 35 });
			await ui.wait("WeLink 仅接收");
			await enter(ui, "/welink on");
			const warning = await ui.wait("找不到可直接启动的 welink-cli");
			t.check(warning.includes("WeLink 仅接收"), "仅接收模式不依赖发送工具", warning);
			await fs.writeFile(c.reply, "");
			await setTakeover(ui, "on");
			const held = Promise.withResolvers<void>();
			m.plans.push({ gate: held.promise, text: "OFFLINE_REPLY_MUST_NOT_REPLAY" });
			c.rows(c.yellow(101, "断线前已接纳的群消息"));
			await t.wait(() => m.requests.length === 1, "首条群输入已经开始执行");
			await c.control("client.pid", "offline");
			await ui.wait("WeLink 已暂停收发", 9000);
			c.rows(c.yellow(102, "断线期间留存且不重复"));
			await setTakeover(ui, "off");
			held.resolve();
			await ui.wait("OFFLINE_REPLY_MUST_NOT_REPLAY");
			const otherGroup = "33333333004567";
			c.rows(
				{ id: 103, group: yellowGroup, name: "原群临时改名", text: "" },
				{ id: 104, group: otherGroup, name: "yellowomp", text: "错误目标不能交给模型" },
			);
			await c.control("client.pid", "4243");
			await ui.wait("WeLink 账号或群已变更，未自动切换", 9000);
			t.equal(m.requests.length, 1);
			t.equal(await c.events("reply"), []);
			c.rows(c.yellow(105, ""), { id: 106, group: otherGroup, name: "错误目标已改名", text: "" });
			m.plans.push({ text: "RECONNECTED_INPUT" });
			await ui.wait(`WeLink 已恢复 yellowomp 群 ${yellowGroup}`, 9000);
			await ui.wait("RECONNECTED_INPUT");
			t.equal(m.requests.length, 2);
			t.equal(m.requests[1].messages.filter(x => x.role === "user").map(textOf), [
				"断线前已接纳的群消息",
				"断线期间留存且不重复",
			]);
			t.equal(await c.events("reply"), []);
			await fs.rm(c.reply);
		},
		{ exclusive: true, timeoutMs: 62_000 },
	),
];
