import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { chatText, loopbackModel, MODEL } from "./session-loopback-model";
import { runSessionSdk, seedSession } from "./session-sdk";

const opts = { env: { PI_NO_TITLE: "1" }, cols: 120, rows: 34 };

async function resumeArgs(t: Context, file: string) {
	const config = path.join(t.dir, "schedule-settings.json");
	await Bun.write(config, JSON.stringify({ composer: { predictions: false } }));
	return ["--offline", "--config", config, "--model", MODEL, "--resume", file];
}

async function passRetryWindow(t: Context) {
	const deadline = performance.now() + 2_500;
	await t.wait(() => performance.now() >= deadline, "跨过忙碌重试窗口", 5_000);
}

export default [
	test(
		"定时扩展命令执行一次，重开后不再执行也不发送给模型",
		async (t: Context) => {
			const requests = await loopbackModel(t);
			const saved = await seedSession(t, "Scheduled command fixture history");
			const extension = path.join(t.cwd, "schedule-action.ts");
			const output = path.join(t.dir, "action.log");
			await Bun.write(
				extension,
				`import { appendFile } from "node:fs/promises";
				export default function (pi) {
					pi.registerCommand("fixture-action", {
						async handler(args, ctx) {
							if ((await ctx.newSession()).cancelled) throw new Error("Session change cancelled");
							await appendFile(${JSON.stringify(output)}, args + "\\n");
						}
					});
				}`,
			);
			const args = await resumeArgs(t, saved.file);
			args.push("--tools", "read", "--trusted-extension", extension);
			const ui = await terminal(t, args, opts);
			await ui.wait("Scheduled command fixture history", 8_000);
			await ui.type("/schedule 1s /fixture-action Z81");
			await ui.keys("enter");
			await ui.wait("Scheduled prompt #1", 5_000);
			await t.wait(() => Bun.file(output).exists(), "扩展命令已写入文件", 6_000);
			await passRetryWindow(t);
			await ui.type("/schedule list");
			await ui.keys("enter");
			await ui.wait("No scheduled prompts.", 5_000);
			await ui.keys("ctrl+d");
			await ui.close();
			const again = await terminal(t, args, opts);
			await again.wait("Scheduled command fixture history", 8_000);
			await again.type("/schedule list");
			await again.keys("enter");
			await again.wait("No scheduled prompts.", 5_000);
			await again.close();
			t.equal(await Bun.file(output).text(), "Z81\n");
			t.equal(requests.length, 0);
		},
		{ timeoutMs: 35_000 },
	),
	...(["stop", "credentials"] as const).map(kind =>
		test(
			kind === "stop" ? "Esc 停止准备中的定时提示，只退回编辑器" : "缺凭据未接收的定时退稿重开后只恢复到编辑器",
			async (t: Context) => {
				const requests = await loopbackModel(t);
				const pending = "Scheduled draft Z94";
				const saved = await seedSession(t, "Scheduled draft fixture history");
				const args = await resumeArgs(t, saved.file);
				if (kind === "credentials") {
					args.push("--no-tools");
					const refused = await runSessionSdk(
						t,
						`const { session } = await createAgentSession({
							modelPattern: ${JSON.stringify(MODEL)}, toolNames: [], enableMCP: false,
							sessionManager: await SessionManager.open(process.argv.at(-1)),
						});
						try {
							session.modelRegistry.authStorage.keys.removeConfig("session-fixture");
							const dropped = Promise.withResolvers();
							let count = 0;
							session.setPromptDropped(prompt => { if (++count === 2) dropped.resolve(prompt.reason); });
							session.scheduledPrompts.add("Earlier draft Z93", Date.now());
							session.scheduledPrompts.add(${JSON.stringify(pending)}, Date.now());
							session.scheduledPrompts.start();
							console.log(await dropped.promise);
						} finally { await session.dispose(); }`,
						[saved.file],
					);
					t.check(refused.includes("No API key"), "宿主缺少凭据，未接收退稿", refused);
				}
				const release = Promise.withResolvers<void>();
				let preparing = false;
				if (kind === "stop") {
					const gate = Bun.serve({
						hostname: "127.0.0.1",
						port: 0,
						async fetch() {
							preparing = true;
							await release.promise;
							return new Response("ready");
						},
					});
					t.defer(() => {
						release.resolve();
						gate.stop(true);
					});
					const extension = path.join(t.cwd, "schedule-gate.ts");
					await Bun.write(
						extension,
						`export default function (pi) {
							pi.on("before_agent_start", async event => {
								if (event.prompt === ${JSON.stringify(pending)}) await fetch(${JSON.stringify(gate.url.origin)});
							});
						}`,
					);
					args.push("--tools", "read", "--trusted-extension", extension);
				}
				const ui = await terminal(t, args, opts);
				await ui.wait("Scheduled draft fixture history", 8_000);
				if (kind === "stop") {
					await ui.type(`/schedule 1s ${pending}`);
					await ui.keys("enter");
					await t.wait(() => preparing, "定时提示已进入发送准备", 5_000);
					await ui.keys("escape");
					await ui.wait("Interrupted by user", 5_000);
					release.resolve();
				}
				await ui.wait(pending, 5_000);
				await passRetryWindow(t);
				t.equal(requests.length, 0);
				await ui.type(" edited");
				await ui.keys("enter");
				await ui.wait("Loopback reply", 8_000);
				t.check(
					requests.length === 1,
					"模型只收到一次手动发送",
					requests.map(request => request.messages.filter(message => message.role === "user")),
				);
				const sent = requests[0]?.messages.findLast(message => message.role === "user")?.content;
				const expected = kind === "stop" ? pending : `Earlier draft Z93\n\n${pending}`;
				const edited = JSON.stringify(`${expected} edited`).slice(1, -1);
				t.check(JSON.stringify(sent)?.includes(edited) === true, "退稿按原顺序手动修改后发送", sent);
				await ui.close();
			},
			{ timeoutMs: 40_000 },
		),
	),
	test(
		"排队定时提示在中断重开后保留，持久记录后再次重开不重复投递",
		async (t: Context) => {
			const pending = "Scheduled fixture payload Z73";
			const busy = "Hold first turn at the local service";
			const gate = Promise.withResolvers<void>();
			let held = false;
			let recoveredCalls = 0;
			await loopbackModel(t, t.profile, async body => {
				const lastUser = JSON.stringify(body.messages.findLast(message => message.role === "user")?.content);
				if (lastUser?.includes(busy)) {
					held = true;
					await gate.promise;
				}
				if (lastUser?.includes(pending)) recoveredCalls++;
				return chatText("Recovered fixture response");
			});
			t.defer(() => gate.resolve());
			const saved = await seedSession(t, "Persisted fixture history before scheduling");
			const log = path.join(t.dir, "transform.log");
			await Bun.write(
				path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "commands", "transform", "index.ts"),
				`import { appendFile } from "node:fs/promises";
				export default () => ({ name: "transform", description: "prepare prompt", async execute() {
					await appendFile(${JSON.stringify(log)}, "ran");
					return ${JSON.stringify(pending)};
				} });`,
			);
			const args = await resumeArgs(t, saved.file);
			args.push("--tools", "read");
			const first = await terminal(t, args, opts);
			await first.wait("Persisted fixture history before scheduling", 8_000);
			await first.type(busy);
			await first.wait(busy, 3_000);
			await first.keys("enter");
			await t.wait(() => held, "既有用户请求已到本地模型并被阻塞", 5_000);
			t.step("执行定时命令并等待其进入繁忙会话的后续队列");
			await first.type("/schedule 1s /transform");
			await first.keys("enter");
			await first.wait("Scheduled prompt #1", 5_000);
			await t.wait(() => Bun.file(log).exists(), "定时命令已执行", 5_000);
			const queued = await first.wait(pending, 5_000);
			t.check(queued.includes(pending), "正在处理前一轮时，转换后的提示出现在输入队列", queued);
			t.equal(recoveredCalls, 0);
			await first.close();
			gate.resolve();
			const before = await Bun.file(saved.file).text();
			t.check(
				before.includes(`"commandText":"${pending}"`) && !before.includes('"scheduledPromptId":1'),
				"退出前有定时记录，但还没有已投递用户消息",
				before,
			);

			t.step("中断后重新打开，定时提示实际请求本地模型并落盘");
			const resumed = await terminal(t, args, opts);
			await resumed.wait("Recovered fixture response", 8_000);
			await t.wait(
				async () => (await Bun.file(saved.file).text()).includes('"scheduledPromptId":1'),
				"重开后提示的用户消息已经落盘",
			);
			await resumed.keys("ctrl+d");
			await resumed.close();
			t.step("再次重开后验证定时列表和实际请求次数");
			const again = await terminal(t, args, opts);
			await again.wait("Recovered fixture response", 8_000);
			await again.type("/schedule list");
			await again.keys("enter");
			const screen = await again.wait("No scheduled prompts.", 5_000);
			t.check(screen.includes("Recovered fixture response"), "再次重开保留前次交付且没有待发送定时提示", screen);
			await again.close();
			t.equal(recoveredCalls, 1);
			t.equal(await Bun.file(log).text(), "ran");
			const journal = await Bun.file(saved.file).text();
			t.equal(
				journal.split("\n").filter(line => line.includes('"scheduledPromptId":1') && line.includes(pending)).length,
				1,
			);
		},
		{ timeoutMs: 45_000 },
	),
];
