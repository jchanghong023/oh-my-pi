import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { type Context, test } from "../helpers/suite";
import { answer, configure, provider, startup } from "./fixture";

export default [
	test(
		"隔离 Tern 窗格实际打开返回 403 的网站，模型不进入错误重试",
		async (t: Context) => {
			const tern = Bun.which("tern", { PATH: t.env.PATH });
			if (!tern) t.block("找不到本机 Tern CLI；不会借用当前 Tern 窗格或回退到其他浏览器");
			let visits = 0;
			const site = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					if (new URL(request.url).pathname !== "/restricted") return new Response(null, { status: 404 });
					visits++;
					return new Response("<html><body>ONLY-FIXTURE-TERN-HTTP-403</body></html>", {
						status: 403,
						headers: {
							"content-type": "text/html",
							"content-security-policy": "default-src 'none'",
						},
					});
				},
			});
			t.defer(() => {
				site.stop(true);
			});
			let toolResponse = "";
			const url = `${site.url.origin}/restricted`;
			const remote = provider(t, {
				http(request, index) {
					if (index === 1) {
						const args = JSON.stringify({
							language: "js",
							code: `const tab = await browser.open({ name: 'isolated-403', app: 'tern', url: ${JSON.stringify(url)} });\ntry { print(await tab.evaluate(() => document.body.innerText)); } finally { await tab.close(); }`,
						});
						return sse(toolEvents("eval", args, "resp_tern", "call_tern"));
					}
					const input = request.body.input as { type?: string; call_id?: string; output?: unknown }[];
					toolResponse =
						JSON.stringify(
							input.find(item => item.type === "function_call_output" && item.call_id === "call_tern")?.output,
						) ?? "";
					return answer(
						toolResponse?.includes("ONLY-FIXTURE-TERN-HTTP-403") ? "TERN-403-HANDLED" : "TERN-403-NOT-OBSERVED",
						index,
					);
				},
			});
			await configure(t, remote.url);
			const socket =
				process.platform === "win32"
					? `\\\\.\\pipe\\omp-e2e-tern-${crypto.randomUUID()}`
					: path.join(t.dir, "private-tern.sock");
			const control = path.join(t.dir, "private-tern-control.sock");
			const env = {
				TERN_CONFIG_DIR: path.join(t.dir, "tern-config"),
				TERN_DAEMON_SOCKET: socket,
				STENCIL_LOG_DIR: path.join(t.dir, "tern-logs"),
				TERN_AUTH_URL: site.url.origin,
				TERN_BUILD_URL: site.url.origin,
				HTTP_PROXY: site.url.origin,
				HTTPS_PROXY: site.url.origin,
				ALL_PROXY: site.url.origin,
				NO_PROXY: "127.0.0.1,localhost",
			};
			const daemon = Bun.spawn([tern, "daemon", "--socket", socket], {
				cwd: t.cwd,
				env: { ...t.env, ...env },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
				signal: t.signal,
			});
			const daemonOutput = new Response(daemon.stderr).text();
			t.defer(async () => {
				daemon.kill();
				const [code, stderr] = await Promise.all([daemon.exited, daemonOutput]);
				t.capture("独立 Tern 守护进程", `${code}: ${stderr}`);
			});
			const window = Bun.spawn([tern, "--control", control, t.cwd], {
				cwd: t.cwd,
				env: { ...t.env, ...env },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				signal: t.signal,
			});
			const stopped = Promise.all([
				window.exited,
				new Response(window.stdout).text(),
				new Response(window.stderr).text(),
			]);
			t.defer(async () => {
				// The only shutdown target is this test's explicitly named daemon.
				try {
					const stop = Bun.spawn([tern, "daemon", "stop", "--socket", socket], {
						cwd: t.cwd,
						env: { ...t.env, ...env },
						stdin: "ignore",
						stdout: "ignore",
						stderr: "pipe",
						timeout: 5000,
					});
					const [code, stderr] = await Promise.all([stop.exited, new Response(stop.stderr).text()]);
					if (code !== 0) t.capture("停止本例 Tern 守护进程", `${code}: ${stderr}`);
				} finally {
					window.kill();
					const [code, stdout, stderr] = await stopped;
					t.capture("隔离 Tern 窗口进程", JSON.stringify({ code, stdout, stderr }));
				}
			});
			let probe = "";
			try {
				await t.wait(
					async () => {
						const response = await t.run([tern, "ctl", "--control", control, "state"], { env });
						probe = response.stderr || response.stdout;
						return response.code === 0;
					},
					"仅本例的 Tern 控制端点就绪",
					8000,
				);
			} catch {
				t.block(`独立 Tern 窗口无法在临时控制端点启动：${probe}`);
			}
			const session = "bounded-tern-403";
			try {
				await t.wait(
					async () => {
						const response = await t.run([tern, "ls", "--json"], { env });
						probe = response.stderr || response.stdout;
						return response.code === 0;
					},
					"本例独立守护进程的窗口可用",
					6000,
				);
			} catch {
				t.block(`独立 Tern 窗口未连接到本例守护进程：${probe}`);
			}
			const argv = t.cliArgs([
				...startup,
				"--mode",
				"json",
				"--print",
				"--no-session",
				"--no-extensions",
				"--tools",
				"eval",
				"--max-context",
				"30k",
				"Open only the loopback fixture site in this test Tern pane and report the result.",
			]);
			const launcher = path.join(t.dir, "start-isolated-omp.ts");
			await Bun.write(
				launcher,
				`
const { TERN_PANE, TERN_PANE_SOCKET } = process.env;
if (!TERN_PANE || TERN_PANE_SOCKET?.toLowerCase() !== ${JSON.stringify(socket.toLowerCase())}) {
	console.error("Fixture refuses to start outside its own Tern pane.");
	process.exit(77);
}
const child = Bun.spawn(${JSON.stringify(argv)}, {
	cwd: ${JSON.stringify(t.cwd)},
	env: { ...${JSON.stringify({ ...t.env, ...env })}, TERN_PANE, TERN_PANE_SOCKET },
	stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(await child.exited);
`,
			);
			const started = await t.run(
				[tern, "new", "session", session, "--cwd", t.cwd, "--keep-open", "--", process.execPath, launcher],
				{ env },
			);
			t.check(started.code === 0, "新建独立 Tern 窗格并在其中启动真实 OMP", started);
			const exited = await t.run([tern, "wait", `${session}/@focused`, "--until", "exit", "--timeout", "14"], {
				env,
			});
			const captured = await t.run([tern, "capture", `${session}/@focused`, "--scrollback"], { env });
			t.capture("独立 Tern 窗格输出", `${captured.stdout}\n${captured.stderr}`);
			if (exited.code === 77) t.block("Tern 未给启动命令分配本例守护进程的窗格；不会使用任何其他窗格");
			t.check(exited.code === 0 && captured.code === 0, "独立 Tern 窗格中的 OMP 正常退出，可读取结果", {
				exited,
				captured,
			});
			t.check(
				captured.stdout.includes("TERN-403-HANDLED") && !captured.stdout.includes('"type":"auto_retry_start"'),
				"403 页面证据送回本轮，未启动模型重试",
				{ toolResponse, capture: captured.stderr },
			);
			t.check(visits > 0, "本例真实回环服务器收到 Tern 页面导航并返回 403", visits);
			t.equal(remote.requests.length, 2);
		},
		{ timeoutMs: 40_000 },
	),
];
