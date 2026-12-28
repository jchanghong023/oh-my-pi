import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

const objective = "Validate the cobalt fixture";
const unattendedFile = "packages/coding-agent/src/prompts/goals/goal-autopilot-unattended.md";
const latestUser = (chat: Chat) => chat.messages.findLast(message => message.role === "user");

export default [
	test(
		"无人值守连续文本与相同工具轮仍在十秒后续跑，保留可见用户角色和会话标记",
		async (t: Context) => {
			const timeline: { at: number; chat: Chat }[] = [];
			const unexpectedContinuation = Promise.withResolvers<void>();
			const sessions = nodePath.join(t.dir, "transcript");
			await Bun.write(nodePath.join(t.cwd, "fixture.txt"), "cobalt fixture evidence");
			await Bun.write(nodePath.join(t.cwd, "acceptance.txt"), "cobalt acceptance passed");
			const unattended = (await Bun.file(nodePath.join(t.root, unattendedFile)).text()).trim();
			const fixture = await provider(t, chat => {
				const nth = timeline.push({ at: Date.now(), chat });
				switch (nth) {
					case 1:
						return reply("COBALT-TEXT-FIRST");
					case 2:
						return reply("COBALT-TEXT-SECOND");
					case 3:
					case 5:
						return reply("", [call(`read-${nth}`, "read", { path: "fixture.txt" })]);
					case 4:
						return reply("COBALT-READ-FIRST");
					case 6:
						return reply("COBALT-READ-SECOND");
					case 7:
						return reply("", [
							call("review", "goal", { op: "complete" }),
							call("duplicate", "goal", { op: "complete" }),
						]);
					case 8:
						return reply("", [call("verify", "read", { path: "acceptance.txt" })]);
					case 9:
						return reply("", [call("complete", "goal", { op: "complete" })]);
					case 10:
						return reply("COBALT-COMPLETE");
					default:
						unexpectedContinuation.resolve();
						return reply("Unexpected continuation after completion");
				}
			});
			const ui = await terminal(t, [...fixture.args, "--session-dir", sessions], {
				env: fixture.env,
				cols: 140,
				rows: 80,
			});
			await ui.wait(/⬢ fixture/);
			await ui.type(`/goal-autopilot ${objective}`);
			await ui.keys("enter");
			await ui.wait("COBALT-TEXT-FIRST");
			t.step("由端到端请求时间确认文本、重复读操作之后仍执行真实续跑");
			await ui.wait("COBALT-COMPLETE", 65_000);
			t.equal(timeline.length, 10);
			for (const [end, next] of [
				[0, 1],
				[1, 2],
				[3, 4],
				[5, 6],
			] as const) {
				const delay = timeline[next].at - timeline[end].at;
				t.check(delay >= 9_950 && delay < 15_000, "每次续跑在约十秒后实际发出", { end, next, delay });
				const message = latestUser(timeline[next].chat);
				t.check(
					message?.role === "user" && text(message).includes(objective) && text(message).includes(unattended),
					"续跑在输入协议中是带原始目标与原文的 user",
					message,
				);
			}
			t.check(
				timeline[0].chat.messages.some(
					message => text(message).includes(objective) && text(message).includes(unattended),
				),
				"建目标的真实请求包含原样指令块",
				timeline[0].chat.messages,
			);
			for (const index of [3, 5]) {
				t.check(
					timeline[index].chat.messages.some(
						message => message.role === "tool" && text(message).includes("cobalt fixture evidence"),
					),
					"两次 read 均实际取得相同文件证据",
					timeline[index].chat.messages,
				);
			}
			t.check(
				timeline.slice(0, 9).every(({ chat }) => !tools(chat).includes("ask")),
				"active 禁用 ask 而不禁用 goal/read",
				timeline.map(({ chat }) => tools(chat)),
			);
			for (const id of ["review", "duplicate"]) {
				const result = timeline[7].chat.messages.find(message => message.tool_call_id === id);
				t.check(
					result && text(result).includes(objective) && text(result).includes("Status: active"),
					"同批完成申请均保留原目标供自查",
					result,
				);
			}
			const evidence = timeline[8].chat.messages.find(message => message.tool_call_id === "verify");
			t.check(evidence && text(evidence).includes("cobalt acceptance passed"), "自查期间可补验实际文件", evidence);
			const final = timeline[9].chat;
			t.check(tools(final).includes("ask"), "复核后正式完成才恢复 ask", tools(final));
			const reports = final.messages.filter(
				message => message.role === "tool" && text(message).includes("Goal achieved."),
			);
			t.equal(
				reports.map(message => message.tool_call_id),
				["complete"],
			);
			t.check(
				/Status: complete\b/.test(text(reports[0])) && /Tokens:/.test(text(reports[0])),
				"完成并返回预算用量",
				reports,
			);
			const visible = await ui.screen();
			t.check(visible.includes("无人值守执行"), "TUI 转录可见自动续跑内容，而非只在协议中出现", visible);
			// Observe a full real continuation window after the finish; shutdown is not the stopping condition.
			const restarted = await Promise.race([
				unexpectedContinuation.promise.then(() => true),
				Bun.sleep(10_800).then(() => false),
			]);
			t.equal(restarted, false);
			await ui.type("/rewind");
			await ui.keys("enter");
			const picker = await ui.wait("Rewind · pick the point to continue from", 4_000);
			t.check(
				picker.includes(objective) && !picker.includes("无人值守执行"),
				"真人输入可在回退选择器中操作，自动续跑虽然可见却不是候选",
				picker,
			);
			await ui.keys("f");
			await ui.type("无人值守执行");
			await ui.wait("no matches", 4_000);
			await ui.close();
			const files = (await fs.readdir(sessions)).filter(name => name.endsWith(".jsonl"));
			t.equal(files.length, 1);
			const entries = (await Bun.file(nodePath.join(sessions, files[0])).text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			const continuations = entries.filter(entry => entry.customType === "goal-continuation");
			t.equal(continuations.length, 4);
			t.check(
				continuations.every(entry => entry.type === "custom_message" && entry.display === true),
				"公开会话日志保留自动来源而不伪装成手写输入",
				continuations,
			);
		},
		{ timeoutMs: 72_000 },
	),

	test("无人值守自查进度随原目标恢复，同名替换重置，普通目标无需自查", async (t: Context) => {
		const results: Chat[] = [];
		let attempt = 0;
		const fixture = await provider(
			t,
			chat => {
				const last = chat.messages.findLast(message => message.role === "tool" || message.role === "user");
				if (last?.role === "tool" && last.tool_call_id === `finish-${attempt}`) {
					results.push(chat);
					return reply(`ATTEMPT-RESULT-${results.length}`);
				}
				return reply("", [call(`finish-${++attempt}`, "goal", { op: "complete" })]);
			},
			{ goal: { continuationModes: [] } },
		);
		const ui = await terminal(t, fixture.args, { env: fixture.env, cols: 140, rows: 55 });
		await ui.wait(/⬢ fixture/);
		async function submit(input: string, expected: string) {
			await ui.type(input);
			await ui.keys("enter");
			await ui.wait(expected);
		}
		async function finish(input: string, status: "active" | "complete") {
			await submit(input, `ATTEMPT-RESULT-${results.length + 1}`);
			const chat = results.at(-1)!;
			const result = chat.messages.findLast(message => message.role === "tool")!;
			t.check(text(result).includes(`Status: ${status}`), `完成请求后状态为 ${status}`, result);
			t.equal(tools(chat).includes("ask"), status === "complete");
		}
		await finish(`/goal-autopilot ${objective}`, "active");
		await finish(`/goal-autopilot set ${objective}`, "active");
		await submit("/goal-autopilot pause", "Goal mode paused.");
		await submit("/goal-autopilot resume", "Goal mode resumed.");
		await submit("/goal-autopilot budget 1", "Goal budget set to 1.");
		await submit("/goal-autopilot show", "Status: budget-limited");
		await submit("/goal-autopilot budget 10000", "Goal budget set to 10000.");
		await finish("All original checks passed.", "complete");
		await finish(`/goal-autopilot ${objective}`, "active");
		await finish(`/goal set ${objective}`, "complete");
	}),

	...(["goal", "goal-autopilot"] as const).map(command =>
		test(`/${command}：空菜单、预算、暂停替换拒绝、恢复和确认删除`, async (t: Context) => {
			const requests: Chat[] = [];
			const fixture = await provider(
				t,
				chat => {
					requests.push(chat);
					return reply(`GOAL-ROUND-${requests.length}`);
				},
				{ goal: { continuationModes: [] } },
			);
			const ui = await terminal(t, fixture.args, { env: fixture.env, cols: 120, rows: 55 });
			await ui.wait(/⬢ fixture/);
			async function submit(args = "") {
				await ui.type(`/${command}${args ? ` ${args}` : ""}`);
				await ui.keys("enter");
			}
			await submit();
			await ui.wait("Goal objective");
			await ui.keys("esc");
			await t.wait(async () => !(await ui.screen()).includes("Goal objective"), "等待取消目标编辑器");
			await submit("show");
			await ui.wait("No goal set.");
			t.equal(requests.length, 0);
			await submit(objective);
			await ui.wait("GOAL-ROUND-1");
			await submit("bare replacement must be refused");
			await ui.wait("Goal mode is already active.");
			await submit("budget 12k");
			await ui.wait("Goal budget must be a positive integer or");
			await submit("budget 7777");
			await ui.wait("Goal budget set to 7777.");
			await submit("show");
			const active = await ui.wait(`Objective: ${objective}`);
			t.check(/Status: active/.test(active) && /7[,.\s]?777/.test(active), "原目标及显式预算可在详情查看", active);
			t.equal(requests.length, 1);
			await submit("set Evaluate second cobalt fixture");
			await ui.wait("GOAL-ROUND-2");
			await submit("budget off");
			await ui.wait("Goal budget cleared.");
			await submit("pause");
			await ui.wait("Goal mode paused.");
			for (const variant of ["replacement refused", "set replacement refused"]) {
				await submit(variant);
				await ui.wait("Resume the current goal first");
			}
			await submit();
			await ui.wait("Goal paused: Evaluate second cobalt fixture");
			await ui.keys("esc");
			await t.wait(
				async () => !(await ui.screen()).includes("Goal paused: Evaluate second cobalt fixture"),
				"等待关闭暂停状态菜单",
			);
			await submit("resume");
			await ui.wait("Goal mode resumed.");
			await submit("drop");
			await ui.wait("Drop goal?");
			await ui.keys("enter");
			await ui.wait("Goal dropped.");
			t.equal(requests.length, 2);
			t.equal(
				requests.map(chat => text(latestUser(chat)!).split("\n").at(-1)),
				[objective, "Evaluate second cobalt fixture"],
			);
			const block = (await Bun.file(nodePath.join(t.root, unattendedFile)).text()).trim();
			t.equal(
				requests.map(chat => chat.messages.some(message => text(message).includes(block))),
				[command === "goal-autopilot", command === "goal-autopilot"],
			);
		}),
	),

	...(["goal", "goal-autopilot"] as const).map(command =>
		test(`--no-tools 时 /${command} 拒绝目标且不误发正文`, async (t: Context) => {
			const requests: Chat[] = [];
			const fixture = await provider(t, chat => {
				requests.push(chat);
				return reply("Local fixture health check.");
			});
			const ui = await terminal(t, [...fixture.args, "--no-tools"], { env: fixture.env });
			await ui.wait(/⬢ fixture/);
			await ui.type(`/${command} ${objective}`);
			await ui.keys("enter");
			await ui.wait("Goal mode is unavailable in a --no-tools session.");
			await ui.type("Ordinary prompt after refusal");
			await ui.keys("enter");
			await ui.wait("Local fixture health check.");
			const userMessages = requests.flatMap(chat =>
				chat.messages.filter(message => message.role === "user").map(text),
			);
			t.check(
				userMessages.some(item => item.endsWith("Ordinary prompt after refusal")) &&
					!userMessages.some(item => item.includes(objective)),
				"普通探针确实发出，遭拒的目标正文没有作为用户消息提交",
				userMessages,
			);
		}),
	),
];
