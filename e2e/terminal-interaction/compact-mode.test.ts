import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";
import { launchTern } from "../helpers/tern";
import { saveModels } from "./fixture";

type Call = { name: string; args: Record<string, unknown> };
type Block =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

const MODEL = "compact-fixture";
const START = Date.UTC(2026, 0, 1, 9);
const TITLE = /[╭┌][^\n]*紧凑/;
const END = /[╰└]─+[╯┘]/;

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
	tool(call: Call, details?: Record<string, unknown>, text?: string): string;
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
	const result = (id: string, name: string, details: Record<string, unknown> = {}, text = "") =>
		message({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: text ? [{ type: "text", text }] : [],
			details,
			isError: false,
		});
	return {
		file,
		assistant,
		user(text: string) {
			return message({ role: "user", content: text });
		},
		answer(text: string) {
			return assistant([{ type: "text", text }]);
		},
		branch(id: string) {
			parentId = id;
		},
		tool(call: Call, details?: Record<string, unknown>, text?: string) {
			const id = `call_${entries.length}`;
			assistant([{ type: "toolCall", id, name: call.name, arguments: call.args }]);
			return result(id, call.name, details, text);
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
	}: {
		file?: string;
		cols?: number;
		rows?: number;
		config?: Record<string, unknown>;
		env?: Record<string, string>;
	} = {},
) {
	const root = t.env.OMP_CONFIG_ROOT;
	t.check(root, "测试运行器提供隔离配置根", root);
	const agent = path.join(root, "profiles", t.profile, "agent");
	const pending: PromiseWithResolvers<Response>[] = [];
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
			const names = tools?.flatMap(tool => tool.function?.name ?? []) ?? [];
			// Ephemeral turns retain the main tool catalog for caching but discard tool calls.
			const sideTurn = messages?.some(({ role, content }) => {
				if (role !== "user" && role !== "developer") return false;
				const marker = "Ephemeral side-channel turn; reuses current conversation context.";
				return typeof content === "string"
					? content.includes(marker)
					: Array.isArray(content) && content.some(block => block.text?.includes(marker));
			});
			if (!names.includes("bash") || sideTurn) {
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
			return response.promise;
		},
	});
	t.defer(() => {
		for (const response of pending) response.resolve(new Response(null, { status: 503 }));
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
	};
}

async function nativeTern(t: Context, args: string[]) {
	const offline = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 404 }) });
	t.defer(() => {
		offline.stop(true);
	});
	const { pane, capture, ctl } = await launchTern(t, {
		proxy: offline.url.origin,
		session: "compact-native",
		argv: t.cliArgs(args),
	});
	t.equal((await pane("focus")).code, 0);
	return {
		async wait(text: string | RegExp): Promise<string> {
			let screen = "";
			await t.wait(
				async () => {
					screen = (await capture("surfaces")).stdout;
					return typeof text === "string" ? screen.includes(text) : text.test(screen);
				},
				`隔离 Tern 原生画面显示 ${String(text)}`,
				6500,
			);
			return screen;
		},
		async paste(text: string) {
			const result = await pane("send", "paste", text);
			t.check(result.code === 0, "真实粘贴送入本例原生窗格", result);
		},
		async keys(chord: string) {
			const result = await pane("send", "keys", chord);
			t.check(result.code === 0, `真实按键 ${chord} 送入本例原生窗格`, result);
		},
		async dismissWelcome() {
			for (let i = 0; i < 2; i++) {
				const tree = await ctl("tree", ".tn-signin-layer");
				if (!tree.stdout.includes("tn-signin-layer")) return;
				const dismissed = await ctl("key", "Escape");
				t.check(dismissed.code === 0, "原生界面接收 key 事件", dismissed);
			}
		},
	};
}

export default [
	test("展开差异：Ctrl+O 翻页、定位文件和行号，Esc 返回未发送的多行草稿", async (t: Context) => {
		const history = savedSession(t);
		history.user("Review the changes in both files");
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
		"隔离 Tern 原生界面只循环三种显示模式，不改写紧凑偏好",
		async (t: Context) => {
			const history = savedSession(t);
			history.user("Check the current Git branch");
			history.tool(
				{ name: "bash", args: { command: "git branch --show-current", i: "Check branch" } },
				{ exitCode: 0 },
				"feature/documentation",
			);
			history.answer("The documentation branch is active");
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
			const initial = await ui.wait("feature/documentation");
			has(t, initial, "The documentation branch is active");
			await ui.dismissWelcome();
			const persisted = await Bun.file(config).text();
			t.check(
				/toolActivity["']?\s*:\s*["']?compact/.test(persisted),
				"原生回退未覆盖已保存的 compact 偏好",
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

	test("快捷键循环四种显示模式，保留转录、工具摘要和草稿", async (t: Context) => {
		const history = savedSession(t);
		const request = "Inspect the project and reorganize the text files";
		history.user(request);
		history.assistant([
			{ type: "thinking", thinking: "Fixture reasoning body.\nKeep this last reasoning sentence." },
		]);
		history.tool(
			{ name: "read", args: { path: "src/source.txt", i: "Review the source" } },
			{},
			"READ OUTPUT MARKER",
		);
		history.tool(
			{ name: "bash", args: { command: "git status --short", i: "Check changes" } },
			{ exitCode: 0 },
			"M src/source.txt",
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
			/[✔✓] bash Check changes/,
			/🗑\uFE0F? edit old\.txt/,
			/➜ edit from\.txt → to\.txt · Move the sample/,
		])
			t.check(
				rows.some(row => expected.test(row)),
				`独立工具行符合 ${expected}`,
				rows,
			);
		lacks(t, before, "READ OUTPUT MARKER", "M src/source.txt", "Fixture reasoning body.");
		await ui.keys("alt+p");
		await ui.paste("Draft survives mode cycling");
		t.equal(activity(t, await ui.wait("Draft survives mode cycling")), rows);
		for (const [mode, status] of [
			["detailed", "Tool activity: detailed"],
			["concise", "Tool activity: concise"],
			["clean", "Display mode: clean"],
			["compact", "Display mode: compact; tool details: /display detailed"],
		] as const) {
			t.step(`按 Ctrl+Shift+O 切到 ${mode}`);
			await ui.keys("ctrl+shift+o");
			const screen = await ui.wait(status);
			has(t, screen, request, "Draft survives mode cycling");
			if (mode === "compact") t.equal(activity(t, screen), rows);
			else t.check(!TITLE.test(screen), `${mode} 不渲染紧凑状态区`, screen);
			if (mode === "detailed") has(t, screen, "Read src/source.txt", "M src/source.txt");
			else if (mode === "concise") has(t, screen, "Review the source", "Check changes");
			else lacks(t, screen, "READ OUTPUT MARKER", "M src/source.txt");
			if (mode === "clean") lacks(t, screen, "Review the source", "Check changes");
		}
	}),

	test("紧凑面板突出当前待办，完成后收起清单和 Bash 输出", async (t: Context) => {
		const history = savedSession(t);
		history.user("Plan a release");
		history.answer("Ready to prepare the release");
		await history.write();
		const model = await launch(t, { file: history.file });
		const { ui } = model;
		await ui.wait("Ready to prepare the release");
		await submit(ui, "Check dependencies and run the release checks");
		await model.calls([
			{ name: "todo", args: { op: "init", items: ["Inspect dependencies", "Verify release", "Publish notes"] } },
		]);
		const initial = await ui.wait("Verify release");
		has(t, initial, "Inspect dependencies", "Publish notes");
		await model.calls([{ name: "todo", args: { op: "done", task: "Inspect dependencies" } }]);
		const updated = await ui.wait(/(?:✔|✓|☑|▣|\[x\])\s+Inspect dependencies/i);
		has(t, updated, "Verify release");
		const lines = updated.split("\n");
		const cells = ["Inspect dependencies", "Verify release", "Publish notes"].map(marker => {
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
		has(t, updated, "❯ Verify release");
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
		await model.calls([
			{ name: "bash", args: { i: "Check release status", command: "printf 'SECOND_BASH_OUTPUT\\n'" } },
		]);
		await model.calls([{ name: "todo", args: { op: "done", task: ["Verify release", "Publish notes"] } }]);
		await ui.wait(/(?:✔|✓|☑|▣|\[x\])\s+Publish notes/i);
		await model.answer("Every fixture task is complete");
		const reading = await ui.wait(/Every fixture task is complete[\s\S]*omp\s+已完成/);
		lacks(t, reading, "▣ Publish notes", "☑ Publish notes", "TODO 3/3", "SECOND_BASH_OUTPUT");
	}),

	test("Bash 创建的待办在紧凑面板显示，重开会话仍可查看", async (t: Context) => {
		const history = savedSession(t);
		history.user("Prepare a Bash-dispatched task");
		history.answer("Ready to run fixture Bash");
		await history.write();
		const model = await launch(t, { file: history.file });
		const { ui } = model;
		await ui.wait("Ready to run fixture Bash");
		await submit(ui, "Make a project checklist");
		await model.calls([
			{
				name: "bash",
				args: {
					i: "Create project checklist",
					command: `todo --json '{"op":"init","items":["Inspect dependencies","Update documentation"]}'`,
				},
			},
		]);
		await model.answer("Fixture Bash returned");
		const final = await ui.wait("Fixture Bash returned");
		const panel = final.split("\n").filter(line => /[├└]─\s+\S+\s/.test(line));
		for (const item of ["Inspect dependencies", "Update documentation"]) {
			t.check(
				panel.some(line => line.includes(item)),
				`紧凑待办面板显示 ${item}，而非只在命令转录中出现`,
				final,
			);
		}
		await ui.close();
		const reopened = await launch(t, { file: history.file });
		await reopened.ui.wait("Fixture Bash returned");
		await reopened.ui.wait(/[├└]─\s+\S+\s+Update documentation/);
	}),

	test(
		"实时编辑和写入归批：读取不清空，后到的新批从头显示",
		async (t: Context) => {
			const history = savedSession(t);
			history.user("Review the project notes");
			history.answer("The notes are ready for editing");
			await history.write();
			for (const file of ["batch-old-a.txt", "batch-old-b.txt", "batch-new-a.txt", "batch-new-b.txt"]) {
				await Bun.write(path.join(t.cwd, file), "original fixture line\n");
			}
			const model = await launch(t, { file: history.file, rows: 48 });
			const { ui } = model;
			await ui.wait("The notes are ready for editing");
			await submit(ui, "Update the notes, save a summary and revise the next two files");
			const editFromOriginal = (file: string, next: string): Call => ({
				name: "edit",
				args: {
					i: `Edit ${file}`,
					input: `@@:open ${file}\n@@:find\noriginal fixture line\n@@:rep\n${next}`,
				},
			});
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

			t.step("从编辑轮进入目标访谈，实时和恢复后都只显示访谈轮的调用，不能展开旧差异");
			await submit(ui, "/guided-goal Plan the next revision of the project notes");
			await model.calls([{ name: "read", args: { path: "batch-written.txt", i: "Review the current notes" } }]);
			await ui.wait("Review the current notes");
			await model.answer("Which section should the next revision focus on?");
			const checkInterview = async (currentUi: typeof ui) => {
				await currentUi.wait("Which section should the next revision focus on?");
				const result = await currentUi.wait("已完成 · 1 次调用");
				lacks(t, result, "2 项变更", "Ctrl+O 展开");
				await currentUi.keys("ctrl+o");
				await currentUi.type("Focus on documentation");
				lacks(t, await currentUi.wait("Focus on documentation"), "PgUp/PgDn · Esc", "new-batch-a changed");
				await currentUi.close();
			};
			await checkInterview(ui);
			const reopened = await launch(t, { file: history.file, rows: 48 });
			await checkInterview(reopened.ui);
		},
		{ timeoutMs: 55_000 },
	),

	test(
		"窗口缩放：差异、待办、活动与草稿同屏，缩矮先裁差异、恢复后保留展开",
		async (t: Context) => {
			const history = savedSession(t);
			history.user("Plan a documentation update");
			history.answer("The documentation is ready for review");
			await history.write();
			const model = await launch(t, { file: history.file, rows: 50 });
			const { ui } = model;
			await ui.wait("The documentation is ready for review");
			await submit(ui, "List the tasks and write the draft");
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
				"List the tasks and write the draft",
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
			await ui.resize(120, 20);
			await ui.type("!");
			const screen = await ui.wait("Layout draft two!");
			has(t, screen, "Layout draft one", "Compact fixture", "TODO 0/18", tasks[0]!);
			t.check(
				screen.split("\n").filter(row => row.includes("layout-body-")).length < wideRows,
				"缩矮减少预览正文而不减少草稿",
				screen,
			);
			t.check(activity(t, screen).length <= 4, "短窗口活动区最多四行", screen);
			await ui.resize(120, 50);
			const grown = await ui.wait(`layout-body-${String(wideRows).padStart(2, "0")}`);
			has(t, grown, "Layout draft one", "Layout draft two!", tasks[0]!);
			t.equal(grown.split("\n").filter(row => row.includes("layout-body-")).length, wideRows);
			await ui.keys("end");
			has(t, await ui.wait("layout-body-75"), "Layout draft two!");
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
		await submit(ui, "Create the migration checklist");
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
		await ui.keys("escape");
		lacks(t, await ui.wait(folded), tasks[1]!, tasks.at(-1)!);
	}),

	test("阅读布局隐藏过期思考，F4 逐条浏览聚合工具，返回不改草稿", async t => {
		const history = savedSession(t);
		history.user("Read the project notes");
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
		await ui.keys("pagedown");
		await ui.wait(/工具 2\/\d+ · PgUp\/PgDn · Esc/);
		await ui.keys("end");
		await ui.wait(files[0]!);
		await ui.keys("escape");
		t.equal(activity(t, await ui.wait(/已完成 · 24 次调用/)), folded);
		await ui.type("!");
		has(t, await ui.wait("Draft to protect!"), "All fixture reads are complete");
	}),

	test("恢复旧写入与 /tree 回跳：只显示所在轮次批次，提交原文不是最终文件差异", async (t: Context) => {
		const history = savedSession(t);
		history.user("Update the release notes");
		recordedEdit(history, "earlier-edit.txt", "-1|before\n+1|Earlier branch body");
		history.answer("Earlier tree destination");
		const shared = history.user("Revise the migration guide");
		recordedEdit(history, "sibling-edit.txt", "-1|before\n+1|Sibling branch body");
		history.answer("Sibling tree destination");
		history.branch(shared);
		const submitted = "Original project notes\n";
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
		const expanded = await ui.wait("提交原文（未记录最终文件内容）");
		has(t, expanded, "Original project notes");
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

	test("恢复 Bash 编辑后查看文件差异，清空会话后移除活动和差异", async (t: Context) => {
		const history = savedSession(t);
		history.user("Update the project description");
		history.tool(
			{ name: "bash", args: { command: "edit project.txt", i: "Update project description" } },
			{
				exitCode: 0,
				toolCommands: [
					{
						tool: "edit",
						mode: "execute",
						exitCode: 0,
						inner: { path: "project.txt", op: "update", diff: "-1|old\n+1|Updated project description" },
					},
				],
			},
		);
		history.answer("Done inspecting nested results");
		await history.write();
		const { ui } = await launch(t, { file: history.file });
		const folded = /修改 project\.txt[^\n]*Ctrl\+O 展开/;
		await ui.wait(folded);
		await ui.keys("ctrl+o");
		const expanded = await ui.wait("Updated project description");
		t.equal(cardCount(expanded, "Edit", "project.txt"), 1);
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
		lacks(t, cleared, "project.txt", "Done inspecting nested results");
	}),

	test("紧凑摘要随真实工具调用更新；等待回答后保存选择", async (t: Context) => {
		const history = savedSession(t);
		history.user("Set up the project");
		history.answer("Ready to configure the project");
		await history.write();
		const model = await launch(t, { file: history.file, config: { expandThinkingBlocks: true } });
		const { ui } = model;
		await ui.wait("Ready to configure the project");
		await ui.keys("alt+p");
		await submit(ui, "Ask me which template to use and save my choice");
		await model.calls(
			[
				{
					name: "ask",
					args: {
						i: "Choose a template",
						html: '<form><p>Pick a template</p><label><input type="radio" name="choice" value="sample" checked>Sample</label></form>',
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
			[{ name: "write", args: { path: "choice.txt", content: "Sample", i: "Save the choice" } }],
			"Updated internal reasoning.\nKeep the new fixture summary.",
		);
		const updated = await ui.wait(
			/Keep the new fixture summary.[\s\S]*Write:.*choice\.txt|Write:.*choice\.txt[\s\S]*Keep the new fixture summary./,
		);
		has(t, activity(t, updated).join("\n"), "Keep the new fixture summary.");
		lacks(t, updated, "Keep the first fixture summary.", "Updated internal reasoning.", "Working…");
		await model.answer("Your choice has been saved.");
		await ui.wait("Your choice has been saved.");
		t.equal(await Bun.file(path.join(t.cwd, "choice.txt")).text(), "Sample");
	}),
];
