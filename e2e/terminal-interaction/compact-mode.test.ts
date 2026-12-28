import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { saveModels } from "./fixture";

interface KeyInput {
	keys(key: string): Promise<void>;
	type(text: string): Promise<void>;
}

type Call = { name: string; args: Record<string, unknown> };
type Block =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

const MODEL = "compact-fixture";
const START = Date.UTC(2026, 0, 1, 9);
const TITLE = /[╭┌][^\n]*紧凑/;
const END = /[╰└]─+[╯┘]/;

async function submit(ui: KeyInput, text: string): Promise<void> {
	await ui.type(text);
	await ui.keys("enter");
}

function has(t: Context, screen: string, ...markers: string[]): void {
	for (const marker of markers) t.check(screen.includes(marker), `画面包含 ${marker}`, screen);
}

function lacks(t: Context, screen: string, ...markers: string[]): void {
	for (const marker of markers) t.check(!screen.includes(marker), `画面不含 ${marker}`, screen);
}

function activity(t: Context, screen: string): string[] {
	const rows = screen.split("\n");
	const heads = rows.flatMap((row, index) => (TITLE.test(row) ? [index] : []));
	t.equal(heads.length, 1);
	const start = heads[0]!;
	const end = rows.findIndex((row, index) => index > start && END.test(row));
	t.check(end > start, "紧凑区有闭合的下边框", screen);
	return rows.slice(start + 1, end).map(row => row.replace(/^[│ ]+|[│ ]+$/g, ""));
}

function cardCount(screen: string, label: "Edit" | "Write", filename: string): number {
	return screen.split("\n").filter(row => row.includes(`${label}:`) && row.includes(filename)).length;
}

interface SavedSession {
	file: string;
	assistant(content: Block[]): string;
	user(text: string): string;
	answer(text: string): string;
	branch(id: string): void;
	tool(call: Call, details?: Record<string, unknown>, text?: string, isError?: boolean): string;
	result(id: string, name: string, details?: Record<string, unknown>, text?: string, isError?: boolean): string;
	write(): Promise<void>;
}

/** Produce an importable JSONL session file, not a rendering or product event. */
function savedSession(t: Context, filename = "compact-history.jsonl"): SavedSession {
	const file = path.join(t.cwd, filename);
	const timestamp = new Date(START).toISOString();
	const header = {
		type: "session",
		version: 3,
		id: crypto.randomUUID(),
		timestamp,
		cwd: t.cwd,
		title: "Compact fixture",
		titleSource: "manual",
	};
	const entries: Record<string, unknown>[] = [header];
	let parentId: string | null = null;
	let time = START;
	const append = (fields: Record<string, unknown>) => {
		const id = entries.length.toString(16).padStart(8, "0");
		entries.push({ id, parentId, timestamp: new Date(time).toISOString(), ...fields });
		parentId = id;
		return id;
	};
	const message = (fields: Record<string, unknown>) => {
		time += 1000;
		return append({ type: "message", message: { timestamp: time, ...fields } });
	};
	const assistant = (content: Block[]) =>
		message({
			role: "assistant",
			content,
			api: "openai-completions",
			provider: MODEL,
			model: MODEL,
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		});
	const result = (id: string, name: string, details: Record<string, unknown> = {}, text = "", isError = false) =>
		message({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: text ? [{ type: "text", text }] : [],
			details,
			isError,
		});
	return {
		file,
		assistant,
		result,
		user(text: string) {
			return message({ role: "user", content: text });
		},
		answer(text: string) {
			return assistant([{ type: "text", text }]);
		},
		branch(id: string) {
			parentId = id;
		},
		tool(call: Call, details?: Record<string, unknown>, text?: string, isError?: boolean) {
			const id = `call_${entries.length}`;
			assistant([{ type: "toolCall", id, name: call.name, arguments: call.args }]);
			return result(id, call.name, details, text, isError);
		},
		async write() {
			await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		},
	};
}

function recordedEdit(history: SavedSession, file: string, diff: string, extra = {}) {
	history.tool(
		{ name: "edit", args: { path: file, i: `Change ${file}` } },
		{ path: file, op: "update", diff, ...extra },
	);
}

function numbered(prefix: string, count: number): string[] {
	return Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(2, "0")}`);
}

function longDiff(prefix: string): string {
	return numbered(prefix, 72)
		.map((line, i) => `+${i + 1}|${line}`)
		.join("\n");
}

/** The only API endpoint known to the fixture model is this per-case loopback server. */
async function launch(
	t: Context,
	{
		file,
		cols = 120,
		rows = 40,
		config = {},
		env = {},
		holdSideRequests = false,
		heldWorkerTasks = [],
	}: {
		file?: string;
		cols?: number;
		rows?: number;
		config?: Record<string, unknown>;
		env?: Record<string, string>;
		holdSideRequests?: boolean;
		heldWorkerTasks?: string[];
	} = {},
) {
	const root = t.env.OMP_CONFIG_ROOT;
	t.check(root, "测试运行器提供隔离配置根", root);
	const agent = path.join(root, "profiles", t.profile, "agent");
	const pending: PromiseWithResolvers<Response>[] = [];
	const heldSide: PromiseWithResolvers<Response>[] = [];
	const heldWorkers = new Map<string, PromiseWithResolvers<Response>>();
	let lastToolResult = "";
	let cursor = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 30,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
				return new Response(null, { status: 404 });
			}
			const { model, messages, tools, stream } = (await request.json()) as {
				model?: string;
				messages?: { role: string; content?: unknown }[];
				tools?: { function?: { name: string } }[];
				stream?: boolean;
			};
			if (model !== MODEL) return new Response(null, { status: 400 });
			for (const task of heldWorkerTasks) {
				if (!messages?.some(message => message.role === "user" && JSON.stringify(message.content)?.includes(task)))
					continue;
				const previous = heldWorkers.get(task);
				if (previous) return previous.promise;
				const worker = Promise.withResolvers<Response>();
				heldWorkers.set(task, worker);
				return worker.promise;
			}
			const names = tools?.flatMap(tool => tool.function?.name ?? []) ?? [];
			if (!names.includes("bash")) {
				if (holdSideRequests) {
					const response = Promise.withResolvers<Response>();
					heldSide.push(response);
					return response.promise;
				}
				// A side request (such as title generation) cannot consume the next tool reply.
				const message = { role: "assistant", content: "Compact fixture" };
				if (stream) return completion("side", message, "stop");
				return Response.json({
					id: "side",
					object: "chat.completion",
					created: 1,
					model: MODEL,
					choices: [{ index: 0, message, finish_reason: "stop" }],
				});
			}
			const response = Promise.withResolvers<Response>();
			pending.push(response);
			t.capture(
				`loopback-request-${pending.length}`,
				JSON.stringify({ roles: messages?.map(message => message.role), tools: names }),
			);
			const toolResult = messages?.at(-1);
			if (toolResult?.role === "tool" && typeof toolResult.content === "string") {
				lastToolResult = toolResult.content.slice(0, 512);
				t.capture("last fixture tool result", lastToolResult);
			}
			return response.promise;
		},
	});
	t.defer(() => {
		for (const response of [...pending, ...heldSide, ...heldWorkers.values()])
			response.resolve(new Response(null, { status: 503 }));
		server.stop(true);
	});
	await Bun.write(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				[MODEL]: {
					baseUrl: `${server.url.origin}/v1`,
					api: "openai-completions",
					type: "vllm",
					auth: "none",
					models: [
						{ id: MODEL, name: "Compact fixture", reasoning: true, contextWindow: 100_000, maxTokens: 4096 },
					],
				},
			},
		}),
	);
	const configFile = path.join(t.dir, "compact-settings.yml");
	await Bun.write(
		configFile,
		JSON.stringify({
			startup: { setupWizard: false, quiet: true },
			symbolPreset: "unicode",
			tui: { screen: "fullscreen" },
			prewalk: { enabled: false },
			composer: { predictions: "off" },
			retry: { enabled: false, modelFallback: false },
			title: { refreshOnReplan: false },
			...config,
		}),
	);
	const terminalSession = await terminal(
		t,
		[
			"--config",
			configFile,
			"--no-extensions",
			"--model",
			`${MODEL}/${MODEL}`,
			"--models",
			`${MODEL}/${MODEL}`,
			"--thinking",
			"medium",
			...(file ? ["--session", file] : ["--no-session"]),
		],
		{ cols, rows, env },
	);
	const ui = {
		...terminalSession,
		wait(text: string | RegExp, timeoutMs = 7500) {
			return terminalSession.wait(text, timeoutMs);
		},
	};
	function completion(id: string, delta: Record<string, unknown>, finishReason: string): Response {
		const chunk = {
			id,
			object: "chat.completion.chunk",
			created: 1,
			model: MODEL,
			choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finishReason }],
		};
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	}
	async function send(delta: Record<string, unknown>, finishReason: string) {
		const index = cursor++;
		await t.wait(() => pending.length > index, `模拟模型收到第 ${index + 1} 个请求`, 6000);
		pending[index]!.resolve(completion(`chunk-${index}`, delta, finishReason));
	}
	return {
		ui,
		get lastToolResult() {
			return lastToolResult;
		},
		waitForSideRequest() {
			return t.wait(() => heldSide.length > 0, "压缩请求实际到达回环服务", 6000);
		},
		waitForWorkers() {
			return t.wait(() => heldWorkers.size === heldWorkerTasks.length, "每个独立任务都到达本例的回环模型", 6500);
		},
		calls(calls: Call[], thinking?: string) {
			return send(
				{
					...(thinking ? { reasoning_content: thinking } : {}),
					tool_calls: calls.map(({ name, args }, index) => ({
						index,
						id: `call_${cursor}_${index}`,
						type: "function",
						function: { name, arguments: JSON.stringify(args) },
					})),
				},
				"tool_calls",
			);
		},
		answer(text: string) {
			return send({ content: text }, "stop");
		},
		async error(status: number, message: string) {
			const index = cursor++;
			await t.wait(() => pending.length > index, "模拟模型收到可失败的请求", 6000);
			pending[index]!.resolve(
				Response.json(
					{ error: { message, type: "server_error" } },
					{
						status,
						headers: { rate_limit_type: "max_parallel_requests" },
					},
				),
			);
		},
	};
}

async function nativeTern(t: Context, args: string[]) {
	const tern = Bun.which("tern", { PATH: t.env.PATH });
	if (!tern) t.block("未安装 Tern；不能连接现有终端来代替本例的隔离原生界面");
	const socket = `\\\\.\\pipe\\omp-e2e-compact-${crypto.randomUUID()}`;
	const control = path.join(t.dir, "compact-control.sock");
	const offline = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 404 }) });
	t.defer(() => {
		offline.stop(true);
	});
	const proxy = offline.url.origin;
	const env = {
		TERN_CONFIG_DIR: path.join(t.dir, "tern-config"),
		TERN_DAEMON_SOCKET: socket,
		STENCIL_LOG_DIR: path.join(t.dir, "tern-logs"),
		TERN_AUTH_URL: proxy,
		TERN_BUILD_URL: proxy,
		HTTP_PROXY: proxy,
		HTTPS_PROXY: proxy,
		ALL_PROXY: proxy,
		NO_PROXY: "127.0.0.1,localhost",
	};
	const run = (argv: string[]) => t.run([tern, ...argv], { env });
	const daemon = Bun.spawn([tern, "daemon", "--socket", socket], {
		cwd: t.cwd,
		env: { ...t.env, ...env },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
		signal: t.signal,
	});
	const daemonLog = new Response(daemon.stderr).text();
	t.defer(async () => {
		daemon.kill();
		t.capture("本例 Tern 守护进程", await daemonLog);
		await daemon.exited;
	});
	const window = Bun.spawn([tern, "--control", control, t.cwd], {
		cwd: t.cwd,
		env: { ...t.env, ...env },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
		signal: t.signal,
	});
	const windowLog = new Response(window.stderr).text();
	t.defer(async () => {
		try {
			const stop = Bun.spawn([tern, "daemon", "stop", "--socket", socket], {
				cwd: t.cwd,
				env: { ...t.env, ...env },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				timeout: 5000,
			});
			await stop.exited;
		} finally {
			window.kill();
			t.capture("本例 Tern 窗口", await windowLog);
			await window.exited;
		}
	});
	let probe = "";
	try {
		await t.wait(
			async () => {
				const r = await run(["ctl", "--control", control, "state"]);
				probe = r.stderr;
				return r.code === 0;
			},
			"本例的独立 Tern 控制端点可用",
			6500,
		);
		await t.wait(
			async () => {
				const r = await run(["ls", "--json"]);
				probe = r.stderr;
				return r.code === 0;
			},
			"本例守护进程中的 Tern 窗口已启动",
			5000,
		);
	} catch {
		t.block(`无法启动本例的隔离原生终端，不连接现有终端：${probe}`);
	}
	const launcher = path.join(t.dir, "run-compact-in-tern.ts");
	await Bun.write(
		launcher,
		`
const { TERN_PANE, TERN_PANE_SOCKET, TERM_PROGRAM } = process.env;
if (!TERN_PANE || TERN_PANE_SOCKET?.toLowerCase() !== ${JSON.stringify(socket.toLowerCase())}) {
	console.error("Fixture can launch only in its own isolated Tern pane.");
	process.exit(77);
}
const child = Bun.spawn(${JSON.stringify(t.cliArgs(args))}, {
	cwd: ${JSON.stringify(t.cwd)},
	env: { ...${JSON.stringify({ ...t.env, ...env })}, TERN_PANE, TERN_PANE_SOCKET, TERM_PROGRAM },
	stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(await child.exited);
`,
	);
	const session = "compact-native";
	const start = await run([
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
	]);
	t.check(start.code === 0, "真实 OMP 在本例新建的 Tern 窗格启动", start);
	const target = `${session}/@focused`;
	t.equal((await run(["focus", target])).code, 0);
	async function capture() {
		const result = await run(["capture", target, "--surfaces"]);
		if (result.code === 0) t.capture("本例 Tern 原生画面", result.stdout);
		return result.stdout;
	}
	async function ctl(...command: string[]) {
		const result = await run(["ctl", "--control", control, ...command]);
		t.check(result.code === 0, `原生界面接收 ${command[0]} 事件`, result);
	}
	return {
		async wait(text: string | RegExp): Promise<string> {
			let screen = "";
			await t.wait(
				async () => {
					screen = await capture();
					if (screen.includes("Fixture can launch only in its own isolated Tern pane."))
						t.block("原生窗格未连接本例指定的守护进程；拒绝连接其他窗格");
					return typeof text === "string" ? screen.includes(text) : text.test(screen);
				},
				`隔离 Tern 原生画面显示 ${String(text)}`,
				6500,
			);
			return screen;
		},
		async paste(text: string) {
			const result = await run(["send", target, "paste", text]);
			t.check(result.code === 0, "真实粘贴送入本例原生窗格", result);
		},
		async keys(chord: string) {
			const result = await run(["send", target, "keys", chord]);
			t.check(result.code === 0, `真实按键 ${chord} 送入本例原生窗格`, result);
		},
		async dismissWelcome() {
			for (let i = 0; i < 2; i++) {
				const tree = await run(["ctl", "--control", control, "tree", ".tn-signin-layer"]);
				if (!tree.stdout.includes("tn-signin-layer")) return;
				await ctl("key", "Escape");
			}
		},
	};
}

export default [
	test("展开差异：Ctrl+O 翻页、定位文件和行号，Esc 返回未发送的多行草稿", async (t: Context) => {
		const history = savedSession(t);
		history.user("Inspect the fixture additions");
		recordedEdit(history, "paging-first.txt", longDiff("alpha-diff"));
		recordedEdit(history, "paging-last.txt", longDiff("omega-diff"));
		history.answer("Fixture review complete");
		await history.write();
		const { ui } = await launch(t, { file: history.file, rows: 30 });
		const folded = /2 项变更[^\n]*修改 2[^\n]*\+144\/-0[^\n]*Ctrl\+O 展开/;
		t.step("恢复最终回答，确认差异只占一行统计");
		const restored = await ui.wait(folded);
		has(t, restored, "Fixture review complete", "已完成");
		lacks(t, restored, "alpha-diff-01", "omega-diff-72");
		await ui.paste("Unsent draft first\nUnsent draft second");
		await ui.wait("Unsent draft second");
		t.step("打开文件差异，PageDown 前进后 PageUp 回到原页");
		await ui.keys("ctrl+o");
		const first = await ui.wait(/paging-first\.txt · 1\/2 · 1–\d+\/\d+[^\n]*PgUp\/PgDn · Esc/);
		has(t, first, "alpha-diff-01");
		t.equal(cardCount(first, "Edit", "paging-first.txt"), 1);
		await ui.keys("pagedown");
		const next = await ui.wait(/paging-first\.txt · 1\/2 · (?:[2-9]|[1-9]\d+)–\d+\/\d+[^\n]*PgUp\/PgDn · Esc/);
		lacks(t, next, "alpha-diff-01");
		await ui.keys("pageup");
		has(t, await ui.wait("alpha-diff-01"), "Unsent draft first", "Unsent draft second");
		await ui.keys("end");
		const tail = await ui.wait("omega-diff-72");
		t.check(/paging-last\.txt · 2\/2 · \d+–\d+\/\d+/.test(tail), "末页提示保留第二个文件及范围", tail);
		await ui.keys("escape");
		has(t, await ui.wait(folded), "Unsent draft first", "Unsent draft second");
		await ui.type("!");
		const edited = await ui.wait("Unsent draft second!");
		lacks(t, edited, "omega-diff-72", "PgUp/PgDn · Esc");
		await ui.keys("ctrl+o");
		await ui.wait("alpha-diff-01");
		await ui.keys("ctrl+o");
		has(t, await ui.wait(folded), "Unsent draft second!");
	}),

	test(
		"隔离 Tern 原生界面只循环三种显示模式，拒绝紧凑且不改写偏好",
		async (t: Context) => {
			const history = savedSession(t);
			history.user("Review the native display fixture");
			history.tool(
				{ name: "write", args: { path: "native-fixture.txt", i: "Try the native fixture" } },
				{},
				"NATIVE_DETAILED_FIXTURE",
				true,
			);
			history.answer("Native display fixture answer");
			await history.write();
			const agent = await saveModels(t);
			const config = path.join(agent, "config.yml");
			await Bun.write(
				config,
				JSON.stringify({
					display: { toolActivity: "compact" },
					startup: { setupWizard: false, quiet: true },
				}),
			);
			const ui = await nativeTern(t, [
				"--no-extensions",
				"--model",
				"acceptance/plain-fixture",
				"--session",
				history.file,
			]);
			const initial = await ui.wait("NATIVE_DETAILED_FIXTURE");
			has(t, initial, "Native display fixture answer");
			await ui.dismissWelcome();
			await ui.paste("/display compact");
			await ui.keys("Enter");
			has(t, await ui.wait("Tern 不支持紧凑模式"), "NATIVE_DETAILED_FIXTURE");
			const persisted = await Bun.file(config).text();
			t.check(
				/toolActivity["']?\s*:\s*["']?compact/.test(persisted),
				"原生回退及拒绝未覆盖已保存的 compact 偏好",
				persisted,
			);
			for (const status of ["Tool activity: concise", "Display mode: clean", "Tool activity: detailed"]) {
				await ui.keys("Ctrl+Shift+O");
				const screen = await ui.wait(status);
				t.check(!TITLE.test(screen), "原生快捷键循环不进入紧凑状态区", screen);
			}
		},
		{ timeoutMs: 38_000 },
	),

	test("四种显示模式命令与快捷键循环：同一转录和六行状态恢复，不重复也不显示输出正文", async (t: Context) => {
		const history = savedSession(t);
		history.user("Compare fixture activity");
		history.assistant([
			{ type: "thinking", thinking: "Fixture reasoning body.\nKeep this last reasoning sentence." },
		]);
		history.tool(
			{ name: "read", args: { path: "src/source.txt", i: "Review the source" } },
			{},
			"READ OUTPUT MARKER",
		);
		history.tool(
			{ name: "write", args: { path: "bad.txt", i: "Write the failing sample" } },
			{},
			"WRITE FAILURE MARKER",
			true,
		);
		recordedEdit(history, "old.txt", "-1|removed", { op: "delete" });
		history.tool(
			{ name: "edit", args: { path: "from.txt", i: "Move the sample" } },
			{ sourcePath: "from.txt", path: "to.txt" },
		);
		await history.write();
		const { ui } = await launch(t, { file: history.file, rows: 55, env: { TERM_PROGRAM: "Tern" } });
		const before = await ui.wait(/等待输入[\s\S]*from\.txt → to\.txt/);
		const rows = activity(t, before);
		t.equal(rows.length, 6);
		t.check(/^思考\s+/.test(rows[0]!) && /^omp\s+/.test(rows[1]!), "摘要和 OMP 行不带工具图标", rows);
		has(t, rows.join("\n"), "Keep this last reasoning sentence.");
		for (const expected of [
			/[✔✓] read src[\\/]source\.txt · Review the source/,
			/[✘✗×] write bad\.txt · Write the failing sample/,
			/🗑\uFE0F? edit old\.txt/,
			/➜ edit from\.txt → to\.txt · Move the sample/,
		])
			t.check(
				rows.some(row => expected.test(row)),
				`独立工具行符合 ${expected}`,
				rows,
			);
		lacks(t, before, "READ OUTPUT MARKER", "WRITE FAILURE MARKER", "Fixture reasoning body.");
		await ui.keys("alt+p");
		await ui.paste("Draft survives mode cycling");
		t.equal(activity(t, await ui.wait("Draft survives mode cycling")), rows);
		for (const [mode, status] of [
			["detailed", "Tool activity: detailed"],
			["concise", "Tool activity: concise"],
			["clean", "Display mode: clean"],
			["compact", "已切换到紧凑模式"],
		] as const) {
			t.step(`按 Ctrl+Shift+O 切到 ${mode}`);
			await ui.keys("ctrl+shift+o");
			const screen = await ui.wait(status);
			has(t, screen, "Compare fixture activity", "Draft survives mode cycling");
			if (mode === "compact") t.equal(activity(t, screen), rows);
			else t.check(!TITLE.test(screen), `${mode} 不渲染紧凑状态区`, screen);
			if (mode === "detailed") has(t, screen, "Read src/source.txt", "WRITE FAILURE MARKER");
			else if (mode === "concise")
				has(t, screen, "Review the source", "Write the failing sample", "WRITE FAILURE MARKER");
			else lacks(t, screen, "READ OUTPUT MARKER", "WRITE FAILURE MARKER");
			if (mode === "clean") lacks(t, screen, "Review the source", "Write the failing sample");
		}
		await ui.keys("ctrl+u");
		await submit(ui, "/display clean");
		const clean = await ui.wait("Display mode: clean");
		t.check(!TITLE.test(clean), "/display clean 也移除紧凑区", clean);
		await submit(ui, "/display compact");
		t.equal(activity(t, await ui.wait("已切换到紧凑模式")), rows);
		// ConPTY clamps requests narrower than 20 columns. The ≤5-column gate
		// is outside this real terminal's supported dimensions.
		await ui.resize(20, 30);
		await ui.paste("z");
		const narrow = await ui.wait(/╰─ z/);
		t.equal(activity(t, narrow).length, 6);
		lacks(t, narrow, "Review the source");
		await ui.resize(120, 55);
		t.equal(activity(t, await ui.wait(/omp\s+等待输入/)), rows);
	}),

	...(["detailed", "concise", "clean", "compact"] as const).map(mode =>
		test(`待办在 ${mode} 更新面板，且不改变 Bash 工具转录的收放`, async (t: Context) => {
			const history = savedSession(t);
			history.user("Prepare fixture tasks");
			history.answer("Ready for fixture input");
			await history.write();
			const model = await launch(t, { file: history.file, config: { display: { toolActivity: mode } } });
			const { ui } = model;
			await ui.wait("Ready for fixture input");
			await submit(ui, "Set and advance fixture tasks");
			await model.calls([
				{ name: "todo", args: { op: "init", items: ["Inspect fixture", "Verify fixture", "Close fixture"] } },
			]);
			const initial = await ui.wait("Verify fixture");
			has(t, initial, "Inspect fixture", "Close fixture");
			await model.calls([{ name: "todo", args: { op: "done", task: "Inspect fixture" } }]);
			const updated = await ui.wait(/(?:✔|✓|☑|▣|\[x\])\s+Inspect fixture/i);
			has(t, updated, "Verify fixture");
			const lines = updated.split("\n");
			const cells = ["Inspect fixture", "Verify fixture", "Close fixture"].map(marker => {
				const row = lines.findLastIndex(line => /[├└]─\s+\S+\s/.test(line) && line.includes(marker));
				const line = lines[row];
				t.check(row >= 0 && line, `待办面板含 ${marker}，而非只在工具转录中出现`, updated);
				const col = Bun.stringWidth(line.slice(0, line.indexOf(marker)));
				const cell = ui.cell(col, row);
				t.check(cell && cell.text === marker[0], `读取待办 ${marker} 的首字符样式`, cell);
				return cell;
			});
			const [closed, active, pending] = cells;
			t.check(closed!.strikethrough && !active!.strikethrough, "已完成待办保留删除线，进行中的任务不划掉", cells);
			if (mode === "compact") {
				has(t, updated, "❯ Verify fixture");
				t.check(
					active!.bold &&
						!active!.dim &&
						closed!.dim &&
						active!.fg !== closed!.fg &&
						active!.fg !== pending!.fg &&
						!pending!.bold,
					"紧凑模式突出当前任务并降亮已完成任务",
					cells,
				);
			} else {
				lacks(t, updated, "❯ Verify fixture");
				t.check(!active!.bold && !closed!.dim, `${mode} 不继承紧凑待办的加粗和渐暗`, cells);
			}
			await model.calls([
				{ name: "bash", args: { i: "Run fixture smoke check", command: "printf 'SECOND_BASH_OUTPUT\\n'" } },
			]);
			if (mode === "compact") {
				await model.calls([{ name: "todo", args: { op: "done", task: ["Verify fixture", "Close fixture"] } }]);
				await ui.wait(/(?:✔|✓|☑|▣|\[x\])\s+Close fixture/i);
				await model.answer("Every fixture task is complete");
				const reading = await ui.wait(/Every fixture task is complete[\s\S]*omp\s+已完成/);
				lacks(t, reading, "▣ Close fixture", "☑ Close fixture", "TODO 3/3", "SECOND_BASH_OUTPUT");
			} else {
				await model.answer("Result of fixture checklist");
				const final = await ui.wait("Result of fixture checklist");
				has(t, final, "Verify fixture");
				if (mode === "detailed") has(t, final, "SECOND_BASH_OUTPUT");
				else lacks(t, final, "SECOND_BASH_OUTPUT");
			}
		}),
	),

	test("Bash 派发待办的结构化结果应更新各显示模式的待办面板", async (t: Context) => {
		for (const mode of ["compact", "clean", "concise", "detailed"]) {
			t.step(`${mode}：先确认当前入口能实际派发 todo，再判断面板刷新`);
			const history = savedSession(t, `bash-todo-${mode}.jsonl`);
			history.user("Prepare a Bash-dispatched task");
			history.answer("Ready to run fixture Bash");
			await history.write();
			const model = await launch(t, { file: history.file, config: { display: { toolActivity: mode } } });
			const { ui } = model;
			await ui.wait("Ready to run fixture Bash");
			await submit(ui, "Initialize the checklist through Bash");
			await model.calls([
				{
					name: "bash",
					args: {
						i: "Dispatch one todo from Bash",
						command: `PATH= todo --json '{"op":"init","items":["Nested Bash task","Follow-up task"]}'`,
					},
				},
			]);
			await model.answer("Fixture Bash returned");
			t.check(!model.lastToolResult.includes("[exit code "), "Bash 成功派发待办", model.lastToolResult);
			const final = await ui.wait("Fixture Bash returned");
			const panel = final.split("\n").filter(line => /[├└]─\s+\S+\s/.test(line));
			for (const item of ["Nested Bash task", "Follow-up task"]) {
				t.check(
					panel.some(line => line.includes(item)),
					`${mode} 待办面板显示 ${item}，而非只在命令转录中出现`,
					final,
				);
			}
			await ui.close();
			if (mode === "compact") {
				const reopened = await launch(t, { file: history.file, config: { display: { toolActivity: mode } } });
				await reopened.ui.wait("Fixture Bash returned");
				await reopened.ui.wait(/[├└]─\s+\S+\s+Follow-up task/);
				await reopened.ui.close();
			}
		}
	}),

	test(
		"实时编辑和写入归批：读取不清空，无效编辑不替换，后到的新批从头显示",
		async (t: Context) => {
			const history = savedSession(t);
			history.user("Prepare the isolated edit run");
			history.answer("Ready for live edits");
			await history.write();
			for (const file of ["batch-old-a.txt", "batch-old-b.txt", "batch-new-a.txt", "batch-new-b.txt"]) {
				await Bun.write(path.join(t.cwd, file), "original fixture line\n");
			}
			const model = await launch(t, { file: history.file, rows: 48 });
			const { ui } = model;
			await ui.wait("Ready for live edits");
			await submit(ui, "Run the isolated edit sequence");
			const edit = (file: string, old: string, next: string): Call => ({
				name: "edit",
				args: {
					i: `Edit ${file}`,
					input: `@@:open ${file}\n@@:find\n${old}\n@@:rep\n${next}`,
				},
			});
			const editFromOriginal = (file: string, next: string) => edit(file, "original fixture line", next);
			await model.calls([editFromOriginal("batch-old-a.txt", "old-batch-a changed")]);
			await ui.wait(/Edit:.*batch-old-a\.txt/);
			await model.calls([editFromOriginal("batch-old-b.txt", "old-batch-b changed")]);
			await ui.wait(/Edit:.*batch-old-b\.txt/);
			await model.calls([
				{
					name: "write",
					args: { path: "batch-written.txt", content: "new write body\n", i: "Write the extra text file" },
				},
			]);
			const old = await ui.wait(/Write:.*batch-written\.txt/);
			t.equal(cardCount(old, "Edit", "batch-old-a.txt"), 1);
			t.equal(cardCount(old, "Edit", "batch-old-b.txt"), 1);
			t.equal(cardCount(old, "Write", "batch-written.txt"), 1);
			t.equal(cardCount(old, "Edit", "batch-written.txt"), 0);
			t.check(/1\s*(?:[│|:]\s*)?new write body/.test(old), "Write 卡显示编号和最终写入正文", old);
			await model.calls([{ name: "read", args: { path: "batch-written.txt", i: "Read across batch boundary" } }]);
			await ui.wait("Read across batch boundary");
			await ui.keys("ctrl+o");
			await ui.wait(/batch-old-a\.txt · 1\/3/);
			await ui.keys("end");
			await ui.wait("new write body");
			await model.calls(
				[edit("batch-new-a.txt", "absent fixture line", "failed body must not render")],
				"Keep the current batch.",
			);
			const failed = await ui.wait(/[✘✗×]\s+edit[^\n]*batch-new-a\.txt/);
			t.equal(cardCount(failed, "Edit", "batch-new-a.txt"), 0);
			t.equal(cardCount(failed, "Write", "batch-written.txt"), 1);
			await model.calls([editFromOriginal("batch-new-a.txt", "new-batch-a changed")]);
			await ui.wait(/batch-new-a\.txt · 1\/1/);
			await model.calls([editFromOriginal("batch-new-b.txt", "new-batch-b changed")]);
			const current = await ui.wait(/batch-new-a\.txt · 1\/2 · 1–/);
			t.equal(cardCount(current, "Edit", "batch-new-a.txt"), 1);
			t.equal(cardCount(current, "Edit", "batch-new-b.txt"), 1);
			for (const file of ["batch-old-a.txt", "batch-old-b.txt", "batch-written.txt"]) {
				t.equal(cardCount(current, file === "batch-written.txt" ? "Write" : "Edit", file), 0);
			}
			t.equal(await Bun.file(path.join(t.cwd, "batch-new-a.txt")).text(), "new-batch-a changed\n");
			t.equal(await Bun.file(path.join(t.cwd, "batch-written.txt")).text(), "new write body\n");
			await model.answer("Live edit run completed");
			await ui.wait("Live edit run completed");
			await ui.keys("escape");
			await ui.wait(/2 项变更 · 修改 2 ·?\s*\+2\/-2/);
		},
		{ timeoutMs: 55_000 },
	),

	test(
		"窗口缩放：差异、待办、活动与草稿同屏，缩矮先裁差异、恢复后保留展开",
		async (t: Context) => {
			const history = savedSession(t);
			history.user("Prepare layout trial");
			history.answer("Ready for the layout trial");
			await history.write();
			const model = await launch(t, { file: history.file, rows: 50 });
			const { ui } = model;
			await ui.wait("Ready for the layout trial");
			await submit(ui, "Show active layout trial");
			const tasks = numbered("Layout task", 18);
			await model.calls([{ name: "todo", args: { op: "init", items: tasks } }], "Preserve this layout reasoning.");
			await ui.wait(tasks[0]!);
			await model.calls([
				{
					name: "write",
					args: {
						path: "layout-written.txt",
						content: `${numbered("layout-body", 75).join("\n")}\n`,
						i: "Create long layout sample",
					},
				},
			]);
			await ui.wait(/Write:.*layout-written\.txt.*Ctrl\+O 展开/);
			await ui.paste("Layout draft one\nLayout draft two");
			const preview = await ui.wait("Layout draft two");
			const order = [
				"Show active layout trial",
				"layout-body-01",
				tasks[0]!,
				"紧凑",
				"Layout draft one",
				"Layout draft two",
			].map(marker => preview.indexOf(marker));
			t.check(
				order.every((offset, i) => offset > (i ? order[i - 1]! : -1)),
				"默认预览中对话、差异、待办、活动和草稿依次同屏",
				preview,
			);
			await ui.keys("ctrl+o");
			const wide = await ui.wait(/layout-written\.txt · 1\/1 · 1–\d+/);
			const wideRows = wide.split("\n").filter(row => row.includes("layout-body-")).length;
			for (const [step, height] of [39, 29, 23, 17, 11].entries()) {
				await ui.resize(120, height);
				await ui.type("!");
				const draft = `Layout draft two${"!".repeat(step + 1)}`;
				const screen = await ui.wait(draft);
				has(t, screen, "Layout draft one", "Compact fixture");
				if (height <= 23 && height >= 17) has(t, screen, "TODO 0/18", tasks[0]!);
				if (height <= 29) {
					t.check(
						screen.split("\n").filter(row => row.includes("layout-body-")).length < wideRows,
						"缩矮减少预览正文而不减少草稿",
						screen,
					);
				}
				if (TITLE.test(screen)) {
					const cap = height >= 24 ? 6 : height >= 18 ? 4 : height >= 12 ? 3 : 2;
					t.check(activity(t, screen).length <= cap, `${height} 行窗口的状态框最多 ${cap} 行内容`, screen);
				}
			}
			await ui.resize(120, 50);
			const grown = await ui.wait(`layout-body-${String(wideRows).padStart(2, "0")}`);
			has(t, grown, "Layout draft one", "Layout draft two!!!!!", tasks[0]!);
			t.equal(grown.split("\n").filter(row => row.includes("layout-body-")).length, wideRows);
			await ui.keys("end");
			has(t, await ui.wait("layout-body-75"), "Layout draft two!!!!!");
			await ui.keys("escape");
			await model.answer("The layout trial is complete");
			await ui.wait("The layout trial is complete");
		},
		{ timeoutMs: 40_000 },
	),

	test("短终端使用 /todo expand 浏览首末待办，Esc 恢复当前任务摘要", async t => {
		const history = savedSession(t);
		history.user("Prepare a long task list");
		history.answer("Ready for a long list");
		await history.write();
		const model = await launch(t, { file: history.file, rows: 17 });
		const { ui } = model;
		await ui.wait("Ready for a long list");
		await submit(ui, "Create fixture task list");
		const tasks = numbered("Paging task", 22);
		await model.calls([{ name: "todo", args: { op: "init", items: tasks, i: "Build pageable checklist" } }]);
		const folded = /TODO 0\/22[^\n]*Paging task-01/;
		lacks(t, await ui.wait(folded), tasks[1]!);
		await model.answer("List ready");
		await ui.wait("List ready");
		await submit(ui, "/todo expand");
		const initial = await ui.wait(tasks[1]!);
		lacks(t, initial, tasks.at(-1)!);
		await ui.keys("end");
		lacks(t, await ui.wait(tasks.at(-1)!), tasks[0]!);
		await ui.keys("home");
		lacks(t, await ui.wait(tasks[0]!), tasks.at(-1)!);
		await ui.keys("pagedown");
		await t.wait(async () => !(await ui.screen()).includes(tasks[0]!), "PageDown 移出待办首项");
		await ui.keys("pageup");
		await ui.wait(tasks[0]!);
		await ui.keys("escape");
		lacks(t, await ui.wait(folded), tasks[1]!, tasks.at(-1)!);
	}),

	test("阅读布局隐藏过期思考，F4 逐条浏览聚合工具，返回不改草稿", async t => {
		const history = savedSession(t);
		history.user("Read fixture files");
		history.assistant([{ type: "thinking", thinking: "Expired reasoning for a completed turn." }]);
		const files = numbered("fixture-read", 24).map(file => `${file}.txt`);
		for (const file of files)
			history.tool({ name: "read", args: { path: file, i: `Inspect ${file}` } }, {}, "HIDDEN RESULT TEXT");
		history.answer("All fixture reads are complete");
		await history.write();
		const { ui } = await launch(t, { file: history.file, rows: 24 });
		const completed = await ui.wait(/已完成 · 24 次调用[\s\S]*fixture-read-24\.txt/);
		const folded = activity(t, completed);
		t.equal(folded.length, 2);
		has(t, folded[1]!, "read ×24", files.at(-1)!);
		lacks(t, completed, "Expired reasoning", files[0]!, "HIDDEN RESULT TEXT");
		await ui.paste("Draft to protect");
		await ui.wait("Draft to protect");
		await ui.keys("f4");
		const first = await ui.wait(/工具 1\/\d+ · PgUp\/PgDn · Esc/);
		has(t, first, files.at(-1)!);
		lacks(t, first, files[0]!);
		await ui.keys("end");
		await ui.wait(files[0]!);
		await ui.keys("home");
		await ui.wait(/工具 1\/\d+ · PgUp\/PgDn · Esc/);
		await ui.keys("pagedown");
		await ui.wait(/工具 2\/\d+ · PgUp\/PgDn · Esc/);
		await ui.keys("pageup");
		await ui.wait(/工具 1\/\d+ · PgUp\/PgDn · Esc/);
		await ui.keys("escape");
		t.equal(activity(t, await ui.wait(/已完成 · 24 次调用/)), folded);
		await ui.type("!");
		has(t, await ui.wait("Draft to protect!"), "All fixture reads are complete");
	}),

	test("恢复旧写入与 /tree 回跳：只显示所在轮次批次，提交原文不是最终文件差异", async (t: Context) => {
		const history = savedSession(t);
		history.user("Fixture earlier question");
		recordedEdit(history, "earlier-edit.txt", "-1|before\n+1|Earlier branch body");
		history.answer("Earlier tree destination");
		const shared = history.user("Fixture branching question");
		recordedEdit(history, "sibling-edit.txt", "-1|before\n+1|Sibling branch body");
		history.answer("Sibling tree destination");
		history.branch(shared);
		const submitted = `Dropped legacy submission\n${"x".repeat(120_000)}`;
		const filename = "legacy-write.txt";
		await Bun.write(path.join(t.cwd, filename), "Actual disk contents, different from submitted text\n");
		history.tool(
			{ name: "write", args: { path: filename, content: submitted } },
			{ resolvedPath: path.join(t.cwd, filename) },
		);
		history.tool({ name: "read", args: { path: "some-other-file.txt" } });
		history.answer("Latest tree destination");
		await history.write();
		const { ui } = await launch(t, { file: history.file, rows: 44 });
		const folded = /写入 legacy-write\.txt[^\n]*Ctrl\+O 展开/;
		const initial = await ui.wait(folded);
		t.check(!/写入 legacy-write\.txt[^\n]*\+0\/-0/.test(initial), "未知增删行数不能记为零", initial);
		await ui.keys("ctrl+o");
		const expanded = await ui.wait("提交原文（已截断，未记录最终文件内容）");
		has(t, expanded, "Dropped legacy submission");
		lacks(t, expanded, "Actual disk contents", "Sibling branch body", "Earlier branch body");
		t.equal(cardCount(expanded, "Write", filename), 1);
		await ui.keys("escape");
		await ui.wait(folded);
		for (const [destination, file, body] of [
			["Sibling tree destination", "sibling-edit.txt", "Sibling branch body"],
			["Earlier tree destination", "earlier-edit.txt", "Earlier branch body"],
		] as const) {
			await submit(ui, "/tree");
			await ui.wait("Session Tree");
			if (destination === "Earlier tree destination") await ui.keys("alt+d");
			await ui.type(destination);
			await ui.keys("enter");
			const branchSummary = new RegExp(`修改 ${file}[^\\n]*Ctrl\\+O 展开`);
			await ui.wait(branchSummary);
			await ui.keys("ctrl+o");
			const selected = await ui.wait(body);
			t.equal(cardCount(selected, "Edit", file), 1);
			t.equal(cardCount(selected, "Write", filename), 0);
			lacks(t, selected, body === "Sibling branch body" ? "Earlier branch body" : "Sibling branch body");
			await ui.keys("escape");
			await ui.wait(branchSummary);
		}
	}),

	test("覆盖 UTF-16 和二进制旧文件：Write 只显示最终写入文本，长预览说明已截断", async (t: Context) => {
		const history = savedSession(t);
		history.user("Prepare files with non-UTF-8 contents");
		history.answer("Ready for isolated overwrite");
		await history.write();
		const utf16Name = "previous-utf16.txt";
		const binaryName = "previous-binary.bin";
		const utf16 = path.join(t.cwd, utf16Name);
		const binary = path.join(t.cwd, binaryName);
		await Bun.write(utf16, Buffer.from("\uFEFFLEGACY_UTF16_SENTINEL\r\n", "utf16le"));
		await Bun.write(binary, Buffer.concat([Buffer.from([0, 0xff, 0, 0xfe]), Buffer.from("LEGACY_BINARY_SENTINEL")]));
		const model = await launch(t, { file: history.file, rows: 46 });
		const { ui } = model;
		await ui.wait("Ready for isolated overwrite");
		await submit(ui, "Replace two isolated fixture files");
		const newUtf16 = "New text for the UTF-16 fixture\n";
		const newBinary = `Visible replacement head\n${"replacement body\n".repeat(6800)}Tail still on disk\n`;
		await model.calls([
			{ name: "write", args: { path: utf16Name, content: newUtf16, i: "Replace the UTF-16 fixture" } },
		]);
		const first = await ui.wait("New text for the UTF-16 fixture");
		t.equal(cardCount(first, "Write", utf16Name), 1);
		t.equal(cardCount(first, "Edit", utf16Name), 0);
		lacks(t, first, "LEGACY_UTF16_SENTINEL");
		await model.calls([
			{ name: "write", args: { path: binaryName, content: newBinary, i: "Replace the binary fixture" } },
		]);
		await ui.wait(/Write:.*previous-binary\.bin/);
		await ui.keys("ctrl+o");
		await ui.wait("PgUp/PgDn · Esc");
		await ui.keys("end");
		const end = await ui.wait("写入预览已截断");
		lacks(t, end, "Tail still on disk", "LEGACY_BINARY_SENTINEL", "LEGACY_UTF16_SENTINEL");
		await ui.keys("home");
		const beginning = await ui.wait(/Write:.*previous-utf16\.txt/);
		t.equal(cardCount(beginning, "Write", binaryName), 1);
		t.equal(cardCount(beginning, "Edit", binaryName), 0);
		has(t, beginning, "Visible replacement head");
		lacks(t, beginning, "LEGACY_BINARY_SENTINEL", "LEGACY_UTF16_SENTINEL");
		t.equal(await Bun.file(utf16).text(), newUtf16);
		t.equal(await Bun.file(binary).text(), newBinary);
	}),

	test(
		"后台评估的实时迟到差异：实际写入发生在新批次后，旧卡仍不得返回",
		async (t: Context) => {
			// File tracking needs an eligible worktree, independent of the parent checkout's ignore rules.
			const repository = await t.run(["git", "init", "--quiet", "--template=", "--initial-branch=main"], {
				env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(t.dir, "fixture.gitconfig") },
			});
			t.check(repository.code === 0, "只在本例隔离目录初始化可追踪工作区", repository);
			const history = savedSession(t);
			history.user("Prepare the isolated late-edit trial");
			history.answer("Ready to launch a late file change");
			await history.write();
			const earlier = path.join(t.cwd, "earlier-live.txt");
			const gate = path.join(t.dir, "release-earlier");
			await Bun.write(earlier, "Before the delayed edit\n");
			await Bun.write(path.join(t.cwd, "between-live.txt"), "This read separates two batches\n");
			const model = await launch(t, { file: history.file, rows: 42 });
			const { ui } = model;
			await ui.wait("Ready to launch a late file change");
			await submit(ui, "Change the late file and then a separate file");
			const quotedGate = gate.replaceAll("\\", "/").replaceAll("'", `'"'"'`);
			const waitForGate = `while [ ! -e '${quotedGate}' ]; do sleep 0.05; done`;
			await model.calls([
				{
					name: "eval",
					args: {
						language: "js",
						title: "Hold the earlier edit",
						timeout: 1,
						code:
							`await tool.bash({ command: ${JSON.stringify(waitForGate)}, timeout: 20 });\n` +
							`await write(${JSON.stringify(earlier)}, "Late earlier file content\\n");`,
					},
				},
			]);
			await ui.wait(/\bbg\s+#.*Hold the earlier edit/);
			await model.calls([{ name: "read", args: { path: "between-live.txt", i: "Separate the two edit batches" } }]);
			await model.calls([
				{
					name: "write",
					args: {
						path: "later-live.txt",
						content: "Later batch is visible first\n",
						i: "Write the new batch",
					},
				},
			]);
			await ui.wait("Later batch is visible first");
			t.equal(await Bun.file(earlier).text(), "Before the delayed edit\n");
			await Bun.write(gate, "");
			await ui.wait(/\bdone\s+#.*Hold the earlier edit/);
			t.equal(await Bun.file(earlier).text(), "Late earlier file content\n");
			const observation: { changes?: { inner?: { diff?: string; path?: string } }[] } = {};
			await t.wait(
				async () => {
					const entries = Bun.JSONL.parse(await Bun.file(history.file).text()) as {
						customType?: string;
						data?: { toolName?: string; result?: { details?: typeof observation } };
					}[];
					const job = entries.find(entry => entry.customType === "job_result" && entry.data?.toolName === "eval");
					if (!job) return false;
					observation.changes = job.data?.result?.details?.changes;
					t.capture(
						"后台评估已完成",
						JSON.stringify({ tool: job.data?.toolName, changes: observation.changes?.length ?? 0 }),
					);
					return true;
				},
				"后台评估已保存终态报告",
				4000,
			);
			await ui.keys("ctrl+o");
			const retained = await ui.wait(/later-live\.txt · 1\/1/);
			t.equal(cardCount(retained, "Write", "later-live.txt"), 1);
			t.equal(cardCount(retained, "Edit", "earlier-live.txt"), 0);
			lacks(t, retained, "Late earlier file content");
			t.check(
				observation.changes?.some(change => {
					const reported = change.inner?.path;
					return (
						reported &&
						path.normalize(reported).toLowerCase() === path.normalize(earlier).toLowerCase() &&
						change.inner?.diff?.includes("Late earlier file content")
					);
				}),
				"后台任务确实报告了旧批文件的迟到结构化差异",
				observation.changes,
			);
		},
		{ trackFileChanges: true },
	),

	test("恢复乱序完成的并行文件调用：较早批次的迟到结果不能覆盖最新批次", async t => {
		const history = savedSession(t);
		history.user("Replay fixtures with out-of-order tool completion");
		history.assistant([
			{ type: "toolCall", id: "early", name: "edit", arguments: { path: "early-batch.txt" } },
			{ type: "toolCall", id: "between", name: "read", arguments: { path: "boundary.txt" } },
			{ type: "toolCall", id: "late", name: "edit", arguments: { path: "current-batch.txt" } },
		]);
		history.result("between", "read");
		history.result("late", "edit", {
			path: "current-batch.txt",
			op: "update",
			diff: "+1|Current batch content",
		});
		history.result("early", "edit", {
			path: "early-batch.txt",
			op: "update",
			diff: "+1|Stale diff that completed last",
		});
		history.answer("Parallel changes were saved");
		await history.write();
		const { ui } = await launch(t, { file: history.file });
		const folded = await ui.wait(/修改 current-batch\.txt[^\n]*\+1\/-0[^\n]*Ctrl\+O 展开/);
		has(t, folded, "Parallel changes were saved");
		await ui.keys("ctrl+o");
		const expanded = await ui.wait("Current batch content");
		t.equal(cardCount(expanded, "Edit", "current-batch.txt"), 1);
		t.equal(cardCount(expanded, "Edit", "early-batch.txt"), 0);
		lacks(t, expanded, "Stale diff that completed last", " · 1/2 · ");
	}),

	test("结构化 Bash 文件报告回放：部分失败不生成成功卡，命令文字不能产生差异", async (t: Context) => {
		const history = savedSession(t);
		history.user("Inspect nested tool fixtures");
		const nested = (file: string, exitCode: number, body: string) => ({
			tool: "edit",
			mode: "execute",
			exitCode,
			inner: { path: file, op: "update", diff: `-1|old\n+1|${body}` },
		});
		history.tool(
			{ name: "bash", args: { command: "echo not-a-file-change", i: "Run nested edit fixture" } },
			{
				exitCode: 1,
				toolCommands: [
					nested("nested-ok.txt", 0, "nested confirmed text"),
					nested("nested-fail.txt", 1, "nested failure text"),
				],
			},
			"Nested shell failure output",
			true,
		);
		history.tool({
			name: "bash",
			args: { command: "echo edit pretend.txt", i: "Inspect shell without structural output" },
		});
		history.answer("Done inspecting nested results");
		await history.write();
		const { ui } = await launch(t, { file: history.file });
		const folded = /修改 nested-ok\.txt[^\n]*Ctrl\+O 展开/;
		await ui.wait(folded);
		await ui.keys("ctrl+o");
		const expanded = await ui.wait("nested confirmed text");
		t.equal(cardCount(expanded, "Edit", "nested-ok.txt"), 1);
		t.equal(cardCount(expanded, "Edit", "nested-fail.txt"), 0);
		t.equal(cardCount(expanded, "Edit", "pretend.txt"), 0);
		lacks(t, expanded, "nested failure text", "Nested shell failure output");
		await ui.keys("escape");
		await ui.wait(folded);
		await submit(ui, "/clear");
		await t.wait(
			async () => !(await ui.screen()).includes("Done inspecting nested results"),
			"旧会话从终端移除",
			5000,
		);
		await ui.paste("Draft of the new session");
		const cleared = await ui.wait("Draft of the new session");
		t.check(!TITLE.test(cleared), "新会话归零且不预留活动框", cleared);
		lacks(t, cleared, "nested-ok.txt", "Done inspecting nested results");
	}),

	test("紧凑摘要随真实工具调用更新；等待回答与中断结果只出现在 OMP 行", async (t: Context) => {
		const history = savedSession(t);
		history.user("Prepare an interactive fixture");
		history.answer("Ready for the interactive fixture");
		await history.write();
		const model = await launch(t, { file: history.file, config: { expandThinkingBlocks: true } });
		const { ui } = model;
		await ui.wait("Ready for the interactive fixture");
		await ui.keys("alt+p");
		await submit(ui, "Run the interactive fixture");
		await model.calls(
			[
				{
					name: "ask",
					args: {
						i: "Wait for the fixture choice",
						html: '<form><p>Pick a fixture value</p><label><input type="radio" name="choice" value="sample" checked>Sample</label></form>',
					},
				},
			],
			"Old internal reasoning.\nKeep the first fixture summary.",
		);
		const asking = await ui.wait(/omp\s+等待你回答/);
		const askRows = activity(t, asking);
		has(t, askRows.join("\n"), "Keep the first fixture summary.");
		lacks(t, asking, "Old internal reasoning.");
		await ui.keys("tab");
		await ui.keys("enter");
		await model.calls(
			[{ name: "bash", args: { command: "sleep 20", timeout: 25, i: "Hold the fixture process" } }],
			"Updated internal reasoning.\nKeep the new fixture summary.",
		);
		const running = await ui.wait(/omp\s+正在执行命令[\s\S]*Hold the fixture process/);
		const activeRows = activity(t, running);
		const runningRow = activeRows.find(row => row.includes("Hold the fixture process"));
		t.check(runningRow, "正在运行的 Bash 有一条内容行", running);
		const spinner = /\d{2}:\d{2}:\d{2}\s+(\S+)\s+bash\s+Hold the fixture process/;
		const glyph = spinner.exec(runningRow)?.[1];
		t.check(glyph, "Bash 行有独立运行字形", runningRow);
		await t.wait(
			async () => {
				const frame = spinner.exec(await ui.screen())?.[1];
				return !!frame && frame !== glyph;
			},
			"仍在运行时 Bash 行的状态字形换帧",
			3000,
		);
		has(t, activeRows.join("\n"), "Keep the new fixture summary.");
		lacks(t, running, "Keep the first fixture summary.", "Updated internal reasoning.", "Working…");
		await ui.keys("escape");
		const interrupted = await ui.wait(/omp\s+已中断[^\n]*F5 重试/i);
		const stoppedRows = activity(t, interrupted);
		t.check(
			stoppedRows.some(
				row => /\b\d{2}:\d{2}:\d{2}\s+\S+\s+bash\s+Hold the fixture process/.test(row) && row !== runningRow,
			),
			"中断后的 Bash 记录更新为终态而非保留运行帧",
			stoppedRows,
		);
		lacks(t, interrupted, "已完成", "Working…");
	}),

	test("手动压缩显示 OMP 动作和 Esc；取消后原对话和待发送草稿仍在", async (t: Context) => {
		const history = savedSession(t);
		history.user("Keep the original discussion");
		history.answer("Original answer " + "fixture measurement ".repeat(300));
		history.user("Keep the latest fixture question");
		history.answer("Latest fixture answer");
		await history.write();
		const model = await launch(t, {
			file: history.file,
			holdSideRequests: true,
			config: { compaction: { keepRecentTokens: 32 } },
		});
		const { ui } = model;
		await ui.wait("Latest fixture answer");
		await submit(ui, "/compact soft");
		await model.waitForSideRequest();
		const running = await ui.wait(/omp\s+正在压缩上下文[^\n]*Esc/);
		lacks(t, running, "Working…", "Compacting context…");
		await ui.paste("Keep the compaction draft");
		await ui.wait("Keep the compaction draft");
		await ui.keys("escape");
		const canceled = await ui.wait(/(?:Compaction|Compact|Soft)[^\n]*cancelled/i);
		has(t, canceled, "Latest fixture answer", "Keep the compaction draft");
		lacks(t, canceled, "正在压缩上下文");
	}),

	test("五个后台 Bash 任务优先占四行，超出项提示 +1 (/jobs)，每行有自己的运行字形", async (t: Context) => {
		const history = savedSession(t);
		history.user("Prepare several isolated jobs");
		history.answer("Ready for fixture jobs");
		await history.write();
		const model = await launch(t, { file: history.file });
		const { ui } = model;
		await ui.wait("Ready for fixture jobs");
		await submit(ui, "Run five harmless local jobs");
		await model.calls([
			{
				name: "bash",
				args: {
					command: [14, 15, 16, 17, 18].map(seconds => `sleep ${seconds} &`).join("\n"),
					timeout: 20,
					i: "Start five bounded fixture jobs",
				},
			},
		]);
		const active = await ui.wait("+1 (/jobs)");
		const jobs = activity(t, active).filter(row => /\bbg\s+#/.test(row));
		t.equal(jobs.length, 4);
		const ids = new Set(jobs.map(row => /\bbg\s+#(\S+)/.exec(row)?.[1]));
		t.equal(ids.size, 4);
		t.check(
			jobs.every(row => /^\S+\s+bg\s+#/.test(row)),
			"每个可见后台任务有独立字形",
			jobs,
		);
		lacks(t, active, "Working…", "已完成");
		await model.calls([{ name: "wait", args: {} }]);
		const waiting = await ui.wait(/\bomp\s+等待 5 个后台任务[\s\S]*\bwait\s+#/);
		const waitRows = activity(t, waiting);
		t.check(/\bwait\s+#/.test(waitRows[1]!), "进入 wait 后等待对象排在内容区首行", waitRows);
		lacks(t, waiting, "已完成");
	}),

	test("四个未等待的子代理不挤占工具行、不计入 +N，主动等待时才进入 wait 行", async (t: Context) => {
		const history = savedSession(t);
		history.user("Prepare a parent session for the worker trial");
		history.answer("Ready to dispatch isolated workers");
		await history.write();
		const heldWorkerTasks = numbered("Observe detached fixture assignment", 4);
		const workers = numbered("fixture-worker", heldWorkerTasks.length);
		const local = `${MODEL}/${MODEL}`;
		const model = await launch(t, {
			file: history.file,
			heldWorkerTasks,
			config: {
				modelRoles: { default: local, smol: local, slow: local, tiny: local, plan: local },
				task: { structured: true, prewalk: false },
			},
		});
		const { ui } = model;
		await ui.wait("Ready to dispatch isolated workers");
		await submit(ui, "Dispatch four independent fixture workers and continue");
		await model.calls([
			{
				name: "task",
				args: {
					intent: "Dispatch four fixture workers",
					context: "Stay inside the temporary test project. Do not contact external services.",
					tasks: heldWorkerTasks.map((task, i) => ({
						name: workers[i],
						agent: "task",
						task,
						solutionSpace: "Report fixture state without changing files.",
						outputSchema: {
							type: "object",
							properties: { result: { type: "string" } },
							required: ["result"],
						},
					})),
				},
			},
		]);
		await model.waitForWorkers();
		await model.calls([
			{
				name: "write",
				args: {
					path: "parent-visible.txt",
					content: "New text from the parent\n",
					i: "Record the parent work",
				},
			},
		]);
		const working = await ui.wait(/\bwrite parent-visible\.txt · Record the parent work/);
		const workingRows = activity(t, working);
		t.check(
			!workingRows.some(row => /\b(?:bg|wait)\s+#|\+\d+\s+\(\/jobs\)/.test(row)),
			"四个确认在运行的子代理既不占 bg 行也不计入 +N",
			workingRows,
		);
		t.equal(await Bun.file(path.join(t.cwd, "parent-visible.txt")).text(), "New text from the parent\n");
		await model.calls([{ name: "wait", args: {} }]);
		const waiting = await ui.wait(/omp\s+等待 4 个子代理[\s\S]*\bwait\s+#/);
		const waitingRows = activity(t, waiting);
		t.check(
			/\bwait\s+#/.test(waitingRows[1]!) && waitingRows.some(row => row.includes(workers[0]!)),
			"主动等待后，同一子代理改为可见的 wait 记录",
			waitingRows,
		);
	}),

	test("重试倒计时在 OMP 行按秒更新，窄窗保留 Esc，取消不误报成功", async (t: Context) => {
		const { ui, error } = await launch(t, {
			config: { retry: { enabled: true, modelFallback: false, baseDelayMs: 15_000, maxDelayMs: 15_000 } },
		});
		await ui.wait("Compact fixture");
		await submit(ui, "Send a retry fixture request");
		await error(429, "The gateway is at its parallel request limit");
		const current = await ui.wait(/\bomp\s+\d+ 秒后重试[^\n]*Esc 取消/);
		const seconds = Number(/(\d+) 秒后重试/.exec(current)?.[1]);
		t.check(seconds > 2, "出现可观察的非零重试倒计时", current);
		await ui.wait(new RegExp(`\\bomp\\s+${seconds - 1} 秒后重试`));
		await ui.resize(28, 24);
		const narrow = await ui.wait(/\bomp[^\n]*Esc/);
		t.check(!narrow.includes("0ms 后重试"), "窄窗也不显示 0ms 倒计时", narrow);
		await ui.keys("escape");
		await ui.resize(120, 40);
		const canceled = await ui.wait(/\bomp\s+已取消重试/);
		lacks(t, canceled, "已完成", "秒后重试");
	}),
];
