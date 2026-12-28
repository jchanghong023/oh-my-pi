import * as fs from "node:fs/promises";
import * as path from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

export default [
	test("Team 无任务时等输入、与 Vibe/Requirements 互斥、切换返回后恢复并可直接退出", async t => {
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
		await other.type("Probe the separate session");
		await other.keys("enter");
		await other.wait("TEAM-SESSION-PROBE-1");
		await other.close();
		const ui = await terminal(t, [...fixture.args, "--session-id", original, "--session-dir", sessions], {
			env: fixture.env,
			rows: 40,
		});
		await ui.wait(/⬢ fixture/);
		async function submit(input: string) {
			await ui.type(input);
			await ui.keys("enter");
		}
		await submit("/team");
		await ui.wait(/👥 \/team/);
		for (const command of ["/vibe", "/requirements"]) {
			await submit(command);
			await ui.wait("Exit /team first.");
		}
		t.equal(requests.length, 1);
		await submit("Probe before switching");
		await ui.wait("TEAM-SESSION-PROBE-2");
		await submit(`/resume ${alternate}`);
		await ui.wait("Probe the separate session");
		await t.wait(async () => !(await ui.screen()).includes("TEAM-SESSION-PROBE-2"), "等待切换画面清除前一会话内容");
		t.step("用真实 /resume 按原会话 ID 返回，而不修改会话状态");
		await submit(`/resume ${original}`);
		await ui.wait("TEAM-SESSION-PROBE-2");
		await ui.wait(/👥 \/team/);
		await submit("Probe the recovered team");
		await ui.wait("TEAM-SESSION-PROBE-3");
		await submit("/team");
		await ui.wait("/team mode disabled.");
		await submit("Probe after leaving team");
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
				"Probe the separate session",
				"Probe before switching",
				"Probe the recovered team",
				"Probe after leaving team",
			],
		);
	}),

	test("Team 退出确认默认否；明确选择是才取消运行和排队中的派工", async (t: Context) => {
		const sessions = path.join(t.dir, "sessions");
		const workerRequests: Chat[] = [];
		const parentRequests: Chat[] = [];
		const startup = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let starting = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch() {
				starting = true;
				await startup.promise;
				return new Response("start fixture worker");
			},
		});
		t.defer(() => {
			startup.resolve();
			gate.resolve();
			server.stop(true);
		});
		const extension = path.join(t.dir, "hold-worker-start.ts");
		await Bun.write(
			extension,
			`export default function (pi) {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind === "sub") await fetch(${JSON.stringify(server.url.origin)});
  });
}
`,
		);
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
						prompt: "Hold the first fixture worker",
					}),
				]);
			if (nth === 2)
				return reply("", [
					call("queue-worker-turn", "vibe_send", {
						session: "HoldFirst",
						message: "This queued turn must not run after confirmed exit.",
					}),
				]);
			return reply("TEAM-EXIT-FIXTURE-READY");
		});
		const ui = await terminal(t, [...fixture.args, "--session-dir", sessions, "--extension", extension], {
			env: fixture.env,
			rows: 45,
		});
		await ui.wait(/⬢ fixture/);
		async function submit(input: string) {
			await ui.type(input);
			await ui.keys("enter");
		}
		await submit("/team Start the isolated exit fixture");
		await ui.wait("TEAM-EXIT-FIXTURE-READY");
		await t.wait(() => starting, "工作者正在真实启动钩子中等待之前的任务");
		t.equal(workerRequests.length, 0);
		const queue = parentRequests
			.flatMap(chat => chat.messages)
			.find(message => message.tool_call_id === "queue-worker-turn");
		t.check(queue && /queued/i.test(text(queue)), "真正通过 vibe_send 排队，而非在运行中的模型轮次直接 steer", queue);
		t.equal(
			parentRequests[0].messages.filter(
				message => message.role === "user" && text(message).includes("Start the isolated exit fixture"),
			).length,
			1,
		);
		await submit("/team");
		const confirm = await ui.wait("Exit /team?");
		t.check(/cancels their queued work/i.test(confirm), "用户看到对运行及排队任务的影响", confirm);
		await ui.keys("enter");
		await t.wait(async () => !(await ui.screen()).includes("Exit /team?"), "默认否关闭对话框");
		await submit("/vibe");
		await ui.wait("Exit /team first.");
		startup.resolve();
		await t.wait(() => workerRequests.length === 1, "默认否保留工作者，使其随后真正发出模型请求");
		t.check(
			!workerRequests[0].messages.some(message => text(message).includes("This queued turn must not run")),
			"第二项工作仍排队而非并入运行中的首次请求",
			workerRequests[0].messages.slice(-2),
		);
		await submit("/team");
		await ui.wait("Exit /team?");
		await ui.keys("up");
		await ui.keys("enter");
		await ui.wait("/team mode disabled.");
		gate.resolve();
		await ui.close();
		t.equal(workerRequests.length, 1);
		const files = (await fs.readdir(sessions)).filter(name => name.endsWith(".jsonl"));
		t.equal(files.length, 1);
		const rows = (await Bun.file(path.join(sessions, files[0])).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		const lifecycle = rows.filter(row => row.customType === "vibe-session-lifecycle").map(row => row.data);
		const spawned = lifecycle.filter(event => event.action === "spawn");
		t.equal(
			spawned.map(event => event.cli),
			["fast"],
		);
		t.equal(
			lifecycle.filter(event => event.action === "tombstone" && event.reason === "mode-exit").map(event => event.id),
			spawned.map(event => event.id),
		);
	}),
];
