import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { localModel, modelReply } from "./cli-model-fixture";

export default [
	test("PTY 启动失败时指出程序而不回显参数，且会话名称可以重用", async (t: Context) => {
		const tool = pathToFileURL(path.join(t.root, ".omp/tools/tui.ts")).href;
		// Discover only the unchanged repository tool through the real custom-tool entry point.
		await Bun.write(
			path.join(t.cwd, ".omp", "tools", "tui.ts"),
			`export { default } from ${JSON.stringify(tool)};\n`,
		);
		const name = `cli-pty-${crypto.randomUUID()}`;
		const privateArg = "DONT-ECHO-THIS-PTY-ARG";
		const executable = path.join(t.dir, "not-installed", "missing.exe");
		const launches = [
			{ op: "start", name, bin: executable, args: [privateArg] },
			{
				op: "start",
				name,
				bin: process.execPath,
				args: ["-e", 'process.stdout.write("REUSED-PTY-NAME"); process.exit(3)'],
				timeout: 3,
			},
			{ op: "list" },
		];
		const fixture = await localModel(t, chat => {
			const index = chat.messages.filter(message => message.role === "tool").length;
			const args = launches[index];
			return args
				? modelReply("", { name: "tui", args, id: `call_pty_${index}` })
				: modelReply("PTY fixture complete");
		});
		const client = await rpc(t, [...fixture.args, "--no-session"]);
		t.step("通过实际 tui 工具依次启动缺失程序、使用同名重试，然后列出会话");
		const prompt = await client.send({ type: "prompt", message: "Run the isolated PTY executable checks" });
		t.check(prompt.success === true, "用户提示成功送达公开 RPC", prompt);
		await t.wait(() => client.events.some(event => event.type === "agent_end"), "启动失败、同名重试和列表操作均结束");
		const results = client.events.filter(event => event.type === "tool_execution_end" && event.toolName === "tui");
		t.equal(results.length, 3);
		const resultTexts = results.map(event =>
			JSON.stringify((event.result as { content?: unknown } | undefined)?.content ?? []),
		);
		const [failed, reused, listed] = resultTexts;
		t.check(
			results[0].isError === true && failed.includes("missing.exe") && !failed.includes(privateArg),
			"失败诊断包含缺失可执行文件但没有回显参数",
			failed,
		);
		t.check(
			results[1].isError === true && /code 3[\s\S]*REUSED-PTY-NAME/.test(reused),
			"同名会话确实启动新程序，返回其退出码和输出",
			reused,
		);
		t.check(results[2].isError === false && !listed.includes(name), "两次短命启动都没有留下同名的活动会话", listed);
	}),
];
