import * as path from "node:path";
import { submit, terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

export default [
	test("Team 无任务时等输入、切换返回后恢复并可直接退出", async t => {
		const requests: Chat[] = [];
		const original = crypto.randomUUID();
		const alternate = crypto.randomUUID();
		const sessions = path.join(t.dir, "sessions");
		const fixture = await provider(t, chat => {
			requests.push(chat);
			return reply(`TEAM-SESSION-PROBE-${requests.length}`);
		});
		const other = await terminal(t, [...fixture.args, "--session-id", alternate, "--session-dir", sessions], {
			env: fixture.env,
			rows: 40,
		});
		await other.wait(/⬢ fixture/);
		await other.type("Summarize the project structure");
		await other.keys("enter");
		await other.wait("TEAM-SESSION-PROBE-1");
		await other.close();
		const ui = await terminal(t, [...fixture.args, "--session-id", original, "--session-dir", sessions], {
			env: fixture.env,
			rows: 40,
		});
		await ui.wait(/⬢ fixture/);
		await submit(ui, "/team");
		await ui.wait(/👥 \/team/);
		t.equal(requests.length, 1);
		await submit(ui, "Plan a database migration");
		await ui.wait("TEAM-SESSION-PROBE-2");
		await submit(ui, `/resume ${alternate}`);
		await ui.wait("Summarize the project structure");
		await t.wait(async () => !(await ui.screen()).includes("TEAM-SESSION-PROBE-2"), "等待切换画面清除前一会话内容");
		t.step("用真实 /resume 按原会话 ID 返回，而不修改会话状态");
		await submit(ui, `/resume ${original}`);
		await ui.wait("TEAM-SESSION-PROBE-2");
		await ui.wait(/👥 \/team/);
		await submit(ui, "Include rollback steps in the migration plan");
		await ui.wait("TEAM-SESSION-PROBE-3");
		await submit(ui, "/team");
		await ui.wait("/team mode disabled.");
		await submit(ui, "Summarize the migration plan");
		await ui.wait("TEAM-SESSION-PROBE-4");
		t.equal(
			requests.map(chat => tools(chat).includes("vibe_spawn")),
			[false, true, true, false],
		);
		t.equal(
			requests.map(chat =>
				text(chat.messages.findLast(message => message.role === "user")!)
					.split("\n")
					.at(-1),
			),
			[
				"Summarize the project structure",
				"Plan a database migration",
				"Include rollback steps in the migration plan",
				"Summarize the migration plan",
			],
		);
	}),

	test("Team 有工作者时确认退出，默认保留工作，选择是后退出", async (t: Context) => {
		const sessions = path.join(t.dir, "sessions");
		const workerRequests: Chat[] = [];
		const parentRequests: Chat[] = [];
		const gate = Promise.withResolvers<void>();
		t.defer(() => gate.resolve());
		const fixture = await provider(t, async chat => {
			if (!tools(chat).includes("vibe_spawn")) {
				workerRequests.push(chat);
				await gate.promise;
				return reply("Worker returned after the exit decision.");
			}
			const nth = parentRequests.push(chat);
			if (nth === 1)
				return reply("", [
					call("spawn-running", "vibe_spawn", {
						cli: "fast",
						name: "HoldFirst",
						prompt: "Review the deployment checklist",
					}),
				]);
			return reply("TEAM-EXIT-FIXTURE-READY");
		});
		const ui = await terminal(t, [...fixture.args, "--session-dir", sessions], {
			env: fixture.env,
			rows: 45,
		});
		await ui.wait(/⬢ fixture/);
		await submit(ui, "/team Review the deployment checklist");
		await ui.wait("TEAM-EXIT-FIXTURE-READY");
		await t.wait(() => workerRequests.length === 1, "工作者开始审查");
		await submit(ui, "/team");
		const confirm = await ui.wait("Exit /team?");
		t.check(/cancels their queued work/i.test(confirm), "用户看到对运行及排队任务的影响", confirm);
		await ui.keys("enter");
		await t.wait(async () => !(await ui.screen()).includes("Exit /team?"), "默认否关闭对话框");
		await ui.wait(/👥 \/team/);
		await submit(ui, "/team");
		await ui.wait("Exit /team?");
		await ui.keys("up");
		await ui.keys("enter");
		await ui.wait("/team mode disabled.");
		gate.resolve();
		await ui.close();
		t.equal(workerRequests.length, 1);
	}),
];
