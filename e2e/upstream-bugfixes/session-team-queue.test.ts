import * as path from "node:path";
import { call, provider, reply, text, tools } from "../fast-exploration/provider";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

export default [
	test(
		"Team 唯一作业名额尚未释放时，开始流式输出后的续派不能越过启动时排队的续派",
		async (t: Context) => {
			const start = "Begin local worker turn W01";
			const first = "Apply queued change Q01";
			const next = "Then apply queued change Q02";
			const entered = path.join(t.dir, "worker-before-stream");
			const allow = path.join(t.dir, "worker-allow-stream");
			const extension = path.join(t.cwd, ".omp", "extensions", "worker-gate.ts");
			await Bun.write(
				extension,
				`
export default function(pi) {
	pi.on('session_start', async (_event, ctx) => {
		if (!ctx.sessionManager.getSessionFile()?.endsWith('QueueWorker.jsonl')) return;
		await Bun.write(${JSON.stringify(entered)}, 'worker admitted before streaming');
		const deadline = Date.now() + 12000;
		while (!await Bun.file(${JSON.stringify(allow)}).exists() && Date.now() < deadline) await Bun.sleep(20);
	});
}`,
			);
			const queued: string[] = [];
			const workerRequests: string[] = [];
			let step = 0;
			const fixture = await provider(
				t,
				async chat => {
					const user = chat.messages.filter(message => message.role === "user").map(text);
					if (!tools(chat).includes("vibe_spawn")) {
						const directive = user.at(-1) ?? "";
						workerRequests.push(directive);
						if (workerRequests.length === 1) {
							await t.wait(() => queued.length === 2, "等待第二条续派回执再结束首轮", 6_000);
						}
						return reply(directive.includes(first) ? "QUEUED-CHANGES-DELIVERED" : "INITIAL-WORK-DONE");
					}
					const form = ++step;
					if (form === 1) {
						return reply("", [
							call("worker_spawn", "vibe_spawn", { cli: "fast", name: "QueueWorker", prompt: start }),
						]);
					}
					if (form === 2) {
						await t.wait(() => Bun.file(entered).exists(), "工作者占用唯一作业名额但尚不能被流式转向", 6_000);
						return reply("", [call("worker_first", "vibe_send", { session: "QueueWorker", message: first })]);
					}
					if (form === 3) {
						queued.push(text(chat.messages.find(message => message.tool_call_id === "worker_first")!));
						t.equal(workerRequests, []);
						await Bun.write(allow, "continue");
						await t.wait(() => workerRequests.length === 1, "工作者已开始首轮模型请求", 6_000);
						return reply("", [call("worker_second", "vibe_send", { session: "QueueWorker", message: next })]);
					}
					if (form === 4)
						queued.push(text(chat.messages.find(message => message.tool_call_id === "worker_second")!));
					return reply("TEAM-DIRECTOR-READY");
				},
				{ async: { maxJobs: 1 }, mcp: { shared: false }, lsp: { shared: false }, models: { offline: true } },
			);
			const ui = await terminal(t, [...fixture.args, "--yolo"], { env: fixture.env, cols: 120, rows: 35 });
			await ui.wait("fixture", 8_000);
			await ui.type("/team Arrange the isolated queue fixture");
			await ui.keys("enter");
			await ui.wait("TEAM-DIRECTOR-READY", 9_000);
			t.check(
				queued.length === 2 && queued.every(result => /queue/i.test(result) && !/steer/i.test(result)),
				"两个续派均已排队而非转向或拒绝",
				queued,
			);
			await t.wait(
				() => workerRequests.some(message => message.includes(first) && message.includes(next)),
				"首轮释放名额后实际收到合并续派",
				8_000,
			);
			const followUp = workerRequests.filter(message => message.includes(first) || message.includes(next));
			t.equal(followUp.length, 1);
			t.check(
				followUp[0]!.indexOf(first) < followUp[0]!.indexOf(next),
				"工作者收到的真实提示保持两个指令的先后顺序",
				followUp,
			);
			await ui.close();
		},
		{ timeoutMs: 45_000 },
	),
];
