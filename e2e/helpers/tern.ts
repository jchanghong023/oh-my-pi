import * as path from "node:path";
import type { CommandResult, Context } from "./suite";

const wrongPane = "Fixture can launch only in its own isolated Tern pane.";
const wrongPaneExit = 77;
const wrongPaneReason = "Tern 未分配本例守护进程的独立窗格；不会连接其他窗格";

interface TernLaunch {
	proxy: string;
	session: string;
	argv: string[];
	env?: Record<string, string>;
}

/** Start a real OMP pane in a fresh Tern window, never an existing user session. */
export async function launchTern(t: Context, { proxy, session, argv, env }: TernLaunch) {
	const tern = Bun.which("tern", { PATH: t.env.PATH });
	if (!tern) t.block("未安装 Tern；不会连接现有 Tern 窗格或改用其他终端或浏览器");
	t.signal.throwIfAborted();
	const socket =
		process.platform === "win32"
			? `\\\\.\\pipe\\omp-e2e-tern-${crypto.randomUUID()}`
			: path.join(t.dir, "tern-daemon.sock");
	const control = path.join(t.dir, "tern-control.sock");
	const privateEnv = {
		TERN_DAEMON_SOCKET: socket,
		TERN_CONFIG_DIR: path.join(t.dir, "tern-config"),
		STENCIL_LOG_DIR: path.join(t.dir, "tern-logs"),
		TERN_AUTH_URL: proxy,
		TERN_BUILD_URL: proxy,
	};
	const proxyEnv = {
		HTTP_PROXY: proxy,
		HTTPS_PROXY: proxy,
		ALL_PROXY: proxy,
		NO_PROXY: "127.0.0.1,localhost",
	};
	const ternEnv = { ...proxyEnv, ...privateEnv };
	const spawnOptions = { cwd: t.cwd, env: { ...t.env, ...ternEnv }, stdin: "ignore", stderr: "pipe" } as const;
	const daemon = Bun.spawn([tern, "daemon", "--socket", socket], {
		...spawnOptions,
		stdout: "ignore",
		signal: t.signal,
	});
	const daemonLog = new Response(daemon.stderr).text();
	t.defer(async () => {
		daemon.kill();
		const [code, stderr] = await Promise.all([daemon.exited, daemonLog]);
		t.capture("本例 Tern 守护进程", `${code}: ${stderr}`);
	});
	const window = Bun.spawn([tern, "--control", control, t.cwd], { ...spawnOptions, stdout: "pipe", signal: t.signal });
	const windowLog = Promise.all([
		window.exited,
		new Response(window.stdout).text(),
		new Response(window.stderr).text(),
	]);
	t.defer(async () => {
		try {
			// Cleanup runs after the case signal is aborted. Stop only our explicitly named daemon.
			const stop = Bun.spawn([tern, "daemon", "stop", "--socket", socket], {
				...spawnOptions,
				stdout: "ignore",
				timeout: 5_000,
			});
			const [code, stderr] = await Promise.all([stop.exited, new Response(stop.stderr).text()]);
			if (code !== 0) t.capture("停止本例 Tern 守护进程", `${code}: ${stderr}`);
		} finally {
			window.kill();
			const [code, stdout, stderr] = await windowLog;
			t.capture("本例 Tern 窗口", JSON.stringify({ code, stdout, stderr }));
		}
	});

	const run = (...args: string[]) => t.run([tern, ...args], { env: ternEnv });
	const ctl = (...args: string[]) => run("ctl", "--control", control, ...args);
	async function ready(probe: () => Promise<CommandResult>, expected: string, timeout: number) {
		let output = "";
		try {
			await t.wait(
				async () => {
					const result = await probe();
					output = result.stderr || result.stdout;
					return result.code === 0;
				},
				expected,
				timeout,
			);
		} catch {
			t.signal.throwIfAborted();
			t.block(`${expected}：${output || "未就绪"}；不会连接现有 Tern`);
		}
	}
	await ready(() => ctl("state"), "本例 Tern 的独立控制端点可用", 8_000);
	await ready(() => run("ls", "--json"), "本例 Tern 窗口连接独立守护进程", 6_000);

	const launcher = path.join(t.dir, "run-omp-in-tern.ts");
	await Bun.write(
		launcher,
		`
const { TERN_PANE, TERN_PANE_SOCKET, TERM_PROGRAM } = process.env;
if (!TERN_PANE || TERN_PANE_SOCKET?.toLowerCase() !== ${JSON.stringify(socket.toLowerCase())}) {
	console.error(${JSON.stringify(wrongPane)});
	process.exit(${wrongPaneExit});
}
const child = Bun.spawn(${JSON.stringify(argv)}, {
	cwd: ${JSON.stringify(t.cwd)},
	env: { ...${JSON.stringify({ ...t.env, ...proxyEnv, ...env, ...privateEnv })}, TERN_PANE, TERN_PANE_SOCKET, TERM_PROGRAM },
	stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(await child.exited);
`,
	);
	const started = await run(
		"new",
		"session",
		session,
		"--cwd",
		t.cwd,
		"--keep-open",
		"--",
		process.execPath,
		"--no-env-file",
		launcher,
	);
	t.check(started.code === 0, "真实 OMP 在本例新建的 Tern 窗格启动", started);
	const target = `${session}/@focused`;
	const pane = (command: string, ...args: string[]) => run(command, target, ...args);
	async function capture(mode: "scrollback" | "surfaces") {
		const result = await pane("capture", `--${mode}`);
		const output = `${result.stdout}\n${result.stderr}`;
		if (mode === "scrollback") t.capture("独立 Tern 窗格输出", output);
		else if (result.code === 0) t.capture("本例 Tern 原生画面", result.stdout);
		if (output.includes(wrongPane)) t.block(wrongPaneReason);
		return result;
	}
	return {
		ctl,
		pane,
		capture,
		async finish() {
			const exited = await pane("wait", "--until", "exit", "--timeout", "14");
			const captured = await capture("scrollback");
			if (exited.code === wrongPaneExit) t.block(wrongPaneReason);
			t.check(exited.code === 0 && captured.code === 0, "独立 Tern 窗格中的真实 OMP 正常退出，可读取结果", {
				exited,
				captured,
			});
			return captured;
		},
	};
}
