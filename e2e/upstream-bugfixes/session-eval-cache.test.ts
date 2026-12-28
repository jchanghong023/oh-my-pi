import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { chatText, chatTool, loopbackModel, MODEL } from "./session-loopback-model";

export default [
	test(
		"空文件跟踪缓存下同一会话并发 Eval，各自只报告其子进程写入的文件",
		async (t: Context) => {
			const cells = ["cell-a.txt", "cell-b.txt"];
			const git = await t.run(["git", "init", "--initial-branch=main"], { env: { GIT_CONFIG_NOSYSTEM: "1" } });
			t.check(git.code === 0, "准备有独立版本控制根的 Eval 项目", git);
			const config = path.join(t.dir, "eval-cache.yml");
			await Bun.write(config, "mcp:\n  shared: false\neval:\n  py: false\n  autoProvision: false\n");
			const params = cells.map((file, index) => ({
				language: "js",
				timeout: 10,
				title: file,
				code: [
					`await Bun.write(${JSON.stringify(path.join(t.dir, `eval-entered-${index}`))}, "ready");`,
					`while (!await Bun.file(${JSON.stringify(path.join(t.dir, `eval-entered-${1 - index}`))}).exists()) await Bun.sleep(10);`,
					`await Bun.$\`bun -e "await Bun.write('${file}', '${file} content')"\`;`,
				].join("\n"),
			}));
			const extension = path.join(t.dir, "parallel-eval.ts");
			// Model-issued sibling eval calls intentionally run in order. The supported extension delegation API
			// lets a host initiate two real native evals at once without replacing either implementation.
			await Bun.write(
				extension,
				`
export default function(pi) {
	pi.registerTool({
		name: 'eval', label: 'Parallel Eval fixture', description: 'Delegate two independent cells to native Eval',
		parameters: pi.zod.object({}),
		async execute(_id, _params, _signal, _update, ctx) {
			const results = await Promise.all(${JSON.stringify(params)}.map(params => ctx.invokeTool(params)));
			return { content: [{ type: 'text', text: JSON.stringify(results) }] };
		},
	});
}
`,
			);
			await loopbackModel(t, t.profile, body =>
				body.messages.some(message => message.role === "tool")
					? chatText("Both cells settled")
					: chatTool("eval", {}, "call_parallel_eval"),
			);
			const client = await rpc(
				t,
				[
					"--offline",
					"--model",
					MODEL,
					"--tools",
					"eval",
					"--no-lsp",
					"--no-session",
					"--config",
					config,
					"--extension",
					extension,
				],
				{
					env: { OMP_DAEMON_DIR: path.join(t.dir, "eval-daemon"), OMP_DAEMON_IDLE_GRACE_MS: "500" },
				},
			);
			const response = await client.send({ type: "prompt", message: "Run two overlapping local eval file changes" });
			t.equal(response.success, true);
			const end = () =>
				client.events.find(
					event => event.type === "tool_execution_end" && event.toolCallId === "call_parallel_eval",
				);
			await t.wait(() => end() !== undefined, "两个并发 Eval 都返回最终结果", 13_000);
			const event = end()!;
			t.check(event.isError !== true, "公开扩展工具成功调用了两个原生 Eval", event);
			const envelope = event.result as { content: { text: string }[] };
			const results = JSON.parse(envelope.content[0]!.text) as {
				isError?: boolean;
				details?: { async?: unknown; changes?: { tool: string; args?: { path?: string } }[] };
			}[];
			for (const [index, file] of cells.entries()) {
				const result = results[index];
				t.check(
					result && !result.isError && !result.details?.async,
					"已结束单元成功，结果不是后台派发声明",
					result,
				);
				t.equal(await Bun.file(path.join(t.cwd, file)).text(), `${file} content`);
				t.capture(`细胞 ${index} 原生返回`, JSON.stringify(result));
				t.equal(
					result.details?.changes?.map(change => [change.tool, path.basename(change.args?.path ?? "")]),
					[["write", file]],
				);
			}
			await client.close();
		},
		{ trackFileChanges: true },
	),
];
