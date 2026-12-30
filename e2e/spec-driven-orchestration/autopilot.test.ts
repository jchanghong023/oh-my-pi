import * as nodePath from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

const objective = "Check the release status in acceptance.txt";
const latestUser = (chat: Chat) => chat.messages.findLast(message => message.role === "user");

export default [
	test(
		"无人值守目标自动续跑、复核验收结果并报告完成用量",
		async (t: Context) => {
			const requests: Chat[] = [];
			await Bun.write(nodePath.join(t.cwd, "acceptance.txt"), "cobalt acceptance passed");
			const fixture = await provider(t, chat => {
				switch (requests.push(chat)) {
					case 1:
						return reply("Checking release status.");
					case 2:
						return reply("", [call("review", "goal", { op: "complete" })]);
					case 3:
						return reply("", [call("verify", "read", { path: "acceptance.txt" })]);
					case 4:
						return reply("", [call("complete", "goal", { op: "complete" })]);
					default:
						return reply("COBALT-COMPLETE");
				}
			});
			const ui = await terminal(t, fixture.args, {
				env: fixture.env,
				cols: 140,
				rows: 80,
			});
			await ui.wait(/⬢ fixture/);
			await ui.type(`/goal-autopilot ${objective}`);
			await ui.keys("enter");
			await ui.wait("COBALT-COMPLETE", 30000);
			const continuation = latestUser(requests[1]);
			t.check(
				continuation && text(continuation).includes(objective) && text(continuation).includes("无人值守执行"),
				"续跑以用户角色发送原目标和无人值守要求",
				continuation,
			);
			t.check(
				requests.slice(0, 4).every(chat => !tools(chat).includes("ask")),
				"无人值守目标执行时不提供 ask",
				requests.map(tools),
			);
			const review = requests[2].messages.find(message => message.tool_call_id === "review");
			t.check(
				review && text(review).includes(objective) && text(review).includes("Status: active"),
				"首次申请完成后保留目标供复核",
				review,
			);
			const evidence = requests[3].messages.find(message => message.tool_call_id === "verify");
			t.check(evidence && text(evidence).includes("cobalt acceptance passed"), "自查期间可补验实际文件", evidence);
			const final = requests[4];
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
		},
		{ timeoutMs: 45_000 },
	),

	test("设置无人值守目标预算、暂停、恢复并删除目标", async (t: Context) => {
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
		async function submit(args: string) {
			await ui.type(`/goal-autopilot ${args}`);
			await ui.keys("enter");
		}
		await submit(objective);
		await ui.wait("GOAL-ROUND-1");
		await submit("budget 20000");
		await ui.wait("Goal budget set to 20000.");
		await submit("show");
		const active = await ui.wait(`Objective: ${objective}`);
		t.check(/Status: active/.test(active) && /20[,.\s]?000/.test(active), "原目标及显式预算可在详情查看", active);
		t.equal(requests.length, 1);
		t.equal(tools(requests[0]).includes("ask"), false);
		await submit("pause");
		await ui.wait("Goal mode paused.");
		await submit("resume");
		await ui.wait("Goal mode resumed.");
		await submit("drop");
		await ui.wait("Drop goal?");
		await ui.keys("enter");
		await ui.wait("Goal dropped.");
		t.equal(requests.length, 1);
		t.equal(text(latestUser(requests[0])!).split("\n").at(-1), objective);
	}),
];
