import * as fs from "node:fs/promises";
import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";

export default [
	test("从临时项目查看 CLI 帮助", async (t: Context) => {
		t.step("从临时项目启动当前源码，读取帮助");
		const help = await t.cli(["--help"]);
		t.equal(help.code, 0);
		t.check(
			help.stdout.includes("--mode") && help.stdout.includes("--cwd"),
			"标准输出列出 --mode 和 --cwd",
			help.stdout,
		);
	}),
	test("公开 RPC 在独立工作目录读文件、区分并行响应并在 stdin 关闭后退出", async (t: Context) => {
		const cwd = path.join(t.cwd, "rpc-workspace");
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		await Promise.all([fs.mkdir(cwd), fs.mkdir(agent, { recursive: true })]);
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				// The CLI fingerprints custom model endpoints with read-only GET probes.
				if (request.method === "GET") return new Response(null, { status: 404 });
				requests++;
				return new Response("this test must not invoke a model", { status: 500 });
			},
		});
		t.defer(() => {
			server.stop(true);
		});
		await Promise.all([
			Bun.write(path.join(t.cwd, "where.txt"), "启动目录"),
			Bun.write(path.join(cwd, "where.txt"), "独立项目：RPC 读到此处"),
			Bun.write(
				path.join(agent, "models.yml"),
				JSON.stringify({
					providers: {
						fixture: {
							baseUrl: `${server.url.origin}/v1`,
							api: "openai-completions",
							auth: "none",
							models: [{ id: "unused", name: "Unused fixture", contextWindow: 8192, maxTokens: 1024 }],
						},
					},
				}),
			),
		]);

		t.step("在临时子目录并行读取相对路径和查询会话状态");
		const client = await rpc(
			t,
			["--offline", "--no-session", "--no-extensions", "--no-lsp", "--model", "fixture/unused"],
			{ cwd },
		);
		const [file, state] = await Promise.all([
			client.send({ id: "read-file", type: "bash", command: "cat where.txt", excludeFromContext: true }),
			client.send({ id: "state", type: "get_state" }),
		]);
		t.equal(
			{ id: file.id, command: file.command, success: file.success },
			{ id: "read-file", command: "bash", success: true },
		);
		const data = file.data as { output: string; exitCode: number } | undefined;
		t.equal(
			{ exitCode: data?.exitCode, output: data?.output?.trim() },
			{ exitCode: 0, output: "独立项目：RPC 读到此处" },
		);
		t.equal(
			{ id: state.id, command: state.command, success: state.success },
			{ id: "state", command: "get_state", success: true },
		);

		t.step("收到声明可用命令的事件；结束输入并等待进程正常退出");
		t.check(
			client.events.some(frame => frame.type === "available_commands_update" && Array.isArray(frame.commands)),
			"收到可用命令事件",
			client.events.map(frame => frame.type),
		);
		await client.close();
		t.equal(requests, 0);
	}),
];
