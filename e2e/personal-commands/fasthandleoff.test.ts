import * as path from "node:path";
import { sse, textEvents, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { answer, configure, provider, refusal, type RequestFrame, startup } from "../bounded-context-recovery/fixture";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "../terminal-interaction/fixture";

const command = "/fasthandleoff";
const rule = "FIXED-RULE: never change the public API.";
const focus = "重点保留已确认的接口约定";
const summary = "DECISION-KEPT: GET /status returns 204; verify routes.ts next.";
const original = "ORIGINAL-REQUEST: verify the agreed status endpoint";
const evidence = "OLD-TOOL-EVIDENCE";
const reply = "ORIGINAL-ANSWER";
const failed = "Fast handoff failed to produce a complete summary";
const noSavings = "Fast handoff would not reduce context";
const divider = /Handed off\s*·\s*([\d.]+K?)\s*→\s*([\d.]+K?)/i;
const input = (request: RequestFrame) => JSON.stringify(request.body.input);

// In o200k a letter and a group of 1–3 digits are one token each. Unique pairs avoid the loop guard.
function tokens(count: number) {
	let text = "";
	for (let i = 0; i < Math.floor(count / 2); i++) text += String.fromCharCode(65 + Math.floor(i / 1000)) + (i % 1000);
	return count % 2 ? `${text}Z` : text;
}
// More than /shake's 4000 protected tokens, within one read tool response.
const largeResult = `${tokens(100)}\n`.repeat(60);
const running = /正在压缩上下文|Handing off in the background/;

async function setup(
	t: Context,
	configured = true,
	bounded = false,
	options: { file?: string; tokenizer?: string; digestWindow?: number } = {},
) {
	const sessions = path.join(t.dir, "sessions");
	const queue: (string | Response | Promise<Response>)[] = [];
	const remote = provider(t, {
		http(_request, index) {
			const response = queue.shift();
			if (typeof response === "string") return answer(response, index);
			return response ?? refusal(400, "Unexpected request");
		},
	});
	await configure(
		t,
		remote.url,
		{
			composer: { predictions: false },
			compaction: { enabled: false, idleEnabled: false, keepRecentTokens: 32_000 },
		},
		configured ? remote.url : undefined,
	);
	// Allow complete boundary responses rather than testing the fixture's 1024-token model limit.
	const models = Bun.file(path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml"));
	const catalog = await models.json();
	if (configured) {
		const digest = catalog.providers["e2e-summary"].models[0];
		digest.maxTokens = 8192;
		if (options.digestWindow) digest.contextWindow = options.digestWindow;
	}
	const main = catalog.providers.openai.models[0];
	main.maxTokens = 8192;
	main.tokenizer = options.tokenizer ?? "o200k";
	if (options.file) main.input = ["text", "image"];
	await Bun.write(models, JSON.stringify(catalog));
	const args = [
		...startup,
		"--no-extensions",
		"--system-prompt",
		rule,
		"--tools",
		"read,bash",
		"--only-mcp",
		"fixture-no-mcp-server",
		"--session-dir",
		sessions,
		...(bounded ? ["--max-context", "300k"] : []),
	];
	async function open(resume = false) {
		const source = resume ? ["--continue"] : options.file ? ["--session", options.file] : [];
		const ui = await terminal(t, [...args, ...source], { cols: 155, rows: 42 });
		await ui.wait(/e2e-main/i);
		return ui;
	}
	let ui = await open();
	const requests = remote.requests;
	async function turn(message: string, expected: string, tool?: Response) {
		const start = requests.length;
		if (tool) queue.push(tool);
		queue.push(expected);
		await submit(ui, message);
		await ui.wait(expected);
		t.equal(
			requests.slice(start).map(r => r.body.model),
			tool ? ["e2e-main", "e2e-main"] : ["e2e-main"],
		);
		const request = requests[start]!;
		t.check(input(request).includes(message), "主模型收到本轮提问", message);
		return request;
	}
	async function seed(large = false) {
		const content = large ? largeResult : tokens(800);
		await Bun.write(path.join(t.cwd, "routes.txt"), `${evidence} GET /status 204\n${content}`);
		const tool = sse(toolEvents("read", JSON.stringify({ path: "routes.txt" }), "resp_old", "call_old"));
		const first = await turn(original, reply, tool);
		t.check(input(requests.at(-1)!).includes(evidence), "读取真实文件后再交接", requests.length);
		return first;
	}
	async function start(response: string | Response | Promise<Response>, topic = "", ...continuations: string[]) {
		const index = requests.length;
		queue.push(response, ...continuations);
		await submit(ui, topic ? `${command} ${topic}` : command);
		await t.wait(() => requests.length > index, "收到独立摘要请求");
		const request = requests[index]!;
		t.equal(request.body.model, configured ? "digest" : "e2e-main");
		t.equal(request.body.tools ?? [], []);
		const text = JSON.stringify(request.body);
		t.equal(request.body.max_output_tokens, 4096);
		t.equal(text.includes(command), false);
		t.equal(text.includes(focus), topic === focus);
		return input(request);
	}
	async function logs() {
		const files = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: sessions, absolute: true }));
		return Promise.all(files.map(file => Bun.file(file).text()));
	}
	return {
		ui,
		requests,
		turn,
		seed,
		start,
		logs,
		async reopen() {
			await ui.close();
			ui = await open(true);
			await ui.wait("Handed off");
		},
	};
}

function history(t: Context, text: string, retained: boolean) {
	for (const marker of [original, evidence, reply]) t.equal(text.includes(marker), retained);
}

function committed(t: Context, request: RequestFrame, body = summary) {
	const text = input(request);
	history(t, text, false);
	t.equal(text.split(body).length - 1, 1);
	t.equal(text.includes(command), false);
	t.equal(JSON.stringify(request.body).includes(rule), true);
}

function incomplete() {
	const events = textEvents("PARTIAL-SUMMARY", "resp_length");
	const last = events.at(-1)!;
	last.type = "response.incomplete";
	Object.assign(last.response as object, {
		status: "incomplete",
		incomplete_details: { reason: "max_output_tokens" },
	});
	return sse(events);
}

// Import a session from before the current run. Only the archive text contains the imaged fact.
async function priorSession(t: Context, kind: "remote" | "snapcompact" | "legacy" | "missing") {
	const file = path.join(t.dir, "prior.jsonl");
	const timestamp = new Date().toISOString();
	const header = { type: "session", version: 3, id: crypto.randomUUID(), timestamp, cwd: t.cwd };
	const user = (content: string) => ({ type: "message", message: { role: "user", content, timestamp: Date.now() } });
	const item = { type: "compaction", encrypted_content: "OPAQUE-STATE" };
	const frame = {
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
		mimeType: "image/png",
		cols: 20,
		rows: 1,
		chars: 20,
	};
	const remote = kind === "remote" || kind === "missing";
	const entries = [
		user("CLEARED-FACT"),
		{ type: "reset_boundary" },
		...(kind === "missing" ? [] : [user(`LOCAL-DECISION ${tokens(8000)}`)]),
		{
			type: "compaction",
			method: remote ? "remote" : "snapcompact",
			tokensBefore: 9000,
			firstKeptEntryId: "",
			summary: remote ? "REMOTE-PLACEHOLDER" : "Image archive",
			preserveData: remote
				? { openaiRemoteCompaction: { provider: "openai", replacementHistory: [item], compactionItem: item } }
				: {
						snapcompact: {
							frames: [frame],
							text: kind === "snapcompact" ? "ARCHIVED-DECISION" : undefined,
							totalChars: 20,
							truncatedChars: 0,
						},
					},
		},
		user(`RECENT-FACT ${tokens(8000)}`),
	];
	const rows = entries.map((entry, i) => ({ ...entry, timestamp, id: String(i + 1), parentId: i ? String(i) : null }));
	await Bun.write(file, [header, ...rows].map(row => JSON.stringify(row)).join("\n") + "\n");
	return file;
}

export default [
	test("打印模式仅派发命令行快速交接，管道中的同名命令保留为正文", async (t: Context) => {
		const remote = provider(t, {
			http(request, index) {
				return answer(request.body.model === "digest" ? summary : reply, index);
			},
		});
		await configure(t, remote.url, { compaction: { enabled: false, idleEnabled: false } }, remote.url);
		const args = [
			...startup,
			"--no-extensions",
			"--tools",
			"read",
			"--session-dir",
			path.join(t.dir, "sessions"),
			"-p",
		];
		const seed = await t.cli(args, { stdin: `${command} ${original}\n${tokens(6000)}` });
		t.equal(seed.code, 0);
		t.equal(
			remote.requests.map(r => r.body.model),
			["e2e-main"],
		);
		t.equal(input(remote.requests[0]!).includes(`${command} ${original}`), true);

		const handoff = await t.cli([...args, "-c", `${command} ${focus}`]);
		t.equal(handoff.code, 0);
		t.equal(
			remote.requests.map(r => r.body.model),
			["e2e-main", "digest"],
		);
		const digest = remote.requests[1]!;
		t.equal(digest.body.tools ?? [], []);
		t.equal(JSON.stringify(digest.body).includes(focus), true);

		const next = await t.cli([...args, "-c", "continue"]);
		t.equal(next.code, 0);
		t.equal(
			remote.requests.map(r => r.body.model),
			["e2e-main", "digest", "e2e-main"],
		);
		const resumed = input(remote.requests[2]!);
		t.equal(resumed.includes(summary), true);
		t.equal(resumed.includes(original), false);
	}),
	...[true, false].flatMap(configured =>
		[true, false].map(bounded =>
			test(`${bounded ? "启用" : "不启用"} --max-context，${configured ? "@compress 按重点" : "当前模型无重点"}交接后只用摘要续办`, async (t: Context) => {
				const h = await setup(t, configured, bounded);
				const first = await h.seed();
				history(t, await h.start(summary, configured ? focus : ""), true);
				await h.ui.wait(divider);
				t.equal(h.requests.length, 3);
				const next = await h.turn("NEXT-QUESTION", "NEXT-ANSWER");
				committed(t, next);
				t.equal(next.body.tools, first.body.tools);
				t.equal(JSON.stringify(first.body).includes(rule), true);
				t.equal(input(next).includes(focus), false);
				if (configured && !bounded) {
					await h.reopen();
					const resumed = await h.turn("RESUMED-QUESTION", "RESUMED-ANSWER");
					committed(t, resumed);
					t.equal(input(resumed).includes("NEXT-ANSWER"), true);
					const logs = await h.logs();
					t.equal(logs.length, 1);
					history(t, logs[0]!, true);
				}
			}),
		),
	),
	...(["remote", "snapcompact", "legacy"] as const).map(kind =>
		test(`${kind} 交接恢复可读历史，不引入清空前的消息`, async (t: Context) => {
			const file = await priorSession(t, kind);
			const split = kind === "remote";
			const h = await setup(t, true, false, { file, digestWindow: split ? 15000 : undefined });
			const first = split ? await h.start("FIRST-PART", focus, summary) : await h.start(summary);
			await h.ui.wait(divider);
			t.equal(first.includes(kind === "snapcompact" ? "ARCHIVED-DECISION" : "LOCAL-DECISION"), true);
			t.equal(h.requests.length, split ? 2 : 1);
			const last = input(h.requests.at(-1)!);
			t.equal(last.includes("RECENT-FACT"), true);
			if (split) t.equal(last.includes("FIRST-PART"), true);
			for (const request of h.requests) {
				t.equal(request.body.model, "digest");
				t.equal(/CLEARED-FACT|OPAQUE-STATE|REMOTE-PLACEHOLDER/.test(input(request)), false);
			}
			committed(t, await h.turn("CONTINUE", "CONTINUED"));
		}),
	),
	test("丢失原生压缩之前的本地记录时不拿占位文字交接", async (t: Context) => {
		const h = await setup(t, true, false, { file: await priorSession(t, "missing") });
		await submit(h.ui, command);
		await h.ui.wait("Fast handoff needs the original local history");
		t.equal(h.requests.length, 0);
		t.equal(input(await h.turn("CONTINUE", "STILL-HERE")).includes("RECENT-FACT"), true);
	}),
	test("交接后 /shake 不重复计算已退出上下文的工具输出", async (t: Context) => {
		const h = await setup(t);
		await h.seed(true);
		await h.turn(
			"LATEST",
			"LATEST-ANSWER",
			sse(toolEvents("read", JSON.stringify({ path: "routes.txt" }), "resp_new", "call_new")),
		);
		await h.start(summary);
		await h.ui.wait(divider);
		await submit(h.ui, "/shake");
		await h.ui.wait("Nothing to shake");
		committed(t, await h.turn("CONTINUE", "CONTINUED"));
	}),
	test("只能得到字节上界时不误报摘要已超出 4096 token", async (t: Context) => {
		const h = await setup(t, true, false, { tokenizer: "gemini4" });
		await h.seed(true);
		await h.start(tokens(3000));
		await h.ui.wait("Cannot verify that the fast handoff summary fits 4096 tokens");
		history(t, input(await h.turn("CONTINUE", "STILL-HERE")), true);
	}),
	test("无历史不请求模型；连续交接同一摘要时总量相等，不重复提交", async (t: Context) => {
		const h = await setup(t);
		await submit(h.ui, command);
		await h.ui.wait("Nothing to hand off");
		t.equal(h.requests.length, 0);
		await h.seed();
		await h.start(summary);
		await h.ui.wait(divider);
		const current = await h.start(summary);
		history(t, current, false);
		t.equal(current.includes(summary), true);
		await h.ui.wait(noSavings);
		committed(t, await h.turn("AFTER-EQUALITY", "UNCHANGED-SUMMARY"));
		const [log] = await h.logs();
		t.equal(
			log!
				.trim()
				.split("\n")
				.filter(line => JSON.parse(line).type === "compaction").length,
			1,
		);
	}),
	test("4097 token 不截断提交；4096 token 完整保留，显示含固定开销的前后总量", async (t: Context) => {
		const h = await setup(t);
		await h.seed(true);
		await h.start(tokens(4097));
		await h.ui.wait("Fast handoff summary exceeds 4096 tokens");
		history(t, input(await h.turn("AFTER-OVERFLOW", "STILL-ORIGINAL")), true);
		await h.start(tokens(4096));
		const screen = await h.ui.wait(divider);
		const [, before, after] = screen.match(divider)!;
		const amount = (value: string) => parseFloat(value) * (/k$/i.test(value) ? 1000 : 1);
		t.check(
			amount(before!) > amount(after!) && amount(after!) > 4096,
			"显示总量确实下降，不拿服务端示例用量或摘要长度作总量",
			screen,
		);
		committed(t, await h.turn("AFTER-BOUNDARY", "BOUNDARY-ANSWER"), tokens(4096));
	}),
	...[
		{ name: "总量增加", response: () => tokens(3000), notice: noSavings },
		{ name: "空白摘要", response: () => "   \n" },
		{ name: "未完成摘要", response: incomplete },
		{ name: "独立模型拒绝请求", response: () => refusal(400, "Summary unavailable") },
		{
			name: "摘要模型尝试调用工具",
			response: () =>
				sse(toolEvents("bash", JSON.stringify({ command: "printf x > forbidden" }), "resp_bad", "call_bad")),
		},
	].map(({ name, response, notice }) =>
		test(`${name}时不改发、不写入、原会话继续`, async (t: Context) => {
			const h = await setup(t);
			await h.seed();
			await h.start(response());
			const screen = await h.ui.wait(notice ?? failed);
			t.equal(screen.includes("Handed off"), false);
			t.equal(h.requests.length, 3);
			history(t, input(await h.turn("AFTER-FAILURE", "ORIGINAL-CONTINUES")), true);
			t.equal(await Bun.file(path.join(t.cwd, "forbidden")).exists(), false);
			const [log] = await h.logs();
			t.equal(
				log!
					.trim()
					.split("\n")
					.some(line => JSON.parse(line).type === "compaction"),
				false,
			);
		}),
	),
	test("交接期间补充的消息、实际写入工具与结果按顺序仅保留一次，恢复也不重做", async (t: Context) => {
		const h = await setup(t);
		await h.seed();
		const held = Promise.withResolvers<Response>();
		await h.start(held.promise);
		// The added output alone outweighs the snapshot; both sides of the comparison must include it.
		await Bun.write(path.join(t.cwd, "live.txt"), `LIVE-RESULT\n${"new evidence\n".repeat(700)}`);
		const tool = sse(
			toolEvents("bash", JSON.stringify({ command: "printf x >> effect; cat live.txt" }), "resp_live", "call_live"),
		);
		await h.turn("LIVE-QUESTION", "LIVE-ANSWER", tool);
		held.resolve(answer(summary, 3));
		await h.ui.wait(divider);
		for (const stage of ["NEXT", "RESUMED"]) {
			if (stage === "RESUMED") await h.reopen();
			const request = await h.turn(`${stage}-CHECK`, `${stage}-OK`);
			committed(t, request);
			const items = request.body.input as { type?: string; call_id?: string }[];
			const text = input(request);
			let previous = -1;
			for (const marker of [summary, "LIVE-QUESTION", "cat live.txt", "LIVE-RESULT", "LIVE-ANSWER"]) {
				t.equal(text.split(marker).length - 1, 1);
				t.check(text.indexOf(marker) > previous, "新增记录按原顺序接在摘要后", marker);
				previous = text.indexOf(marker);
			}
			t.equal(
				items.filter(item => item.call_id === "call_live").map(item => item.type),
				["function_call", "function_call_output"],
			);
			t.equal(await Bun.file(path.join(t.cwd, "effect")).text(), "x");
		}
	}),
	...(["escape", "/new", "/clear", "/shake"] as const).map(action =>
		test(`交接期间 ${action} 后迟到的摘要不覆盖新状态`, async (t: Context) => {
			const h = await setup(t);
			await h.seed(true);
			if (action === "/shake") {
				// A second large tool result moves the first outside /shake's protected recent tail.
				await Bun.write(path.join(t.cwd, "new.txt"), `RECENT-EVIDENCE\n${largeResult}`);
				const recent = sse(toolEvents("read", JSON.stringify({ path: "new.txt" }), "resp_recent", "call_recent"));
				await h.turn("RECENT-QUESTION", "RECENT-ANSWER", recent);
			}
			const held = Promise.withResolvers<Response>();
			await h.start(held.promise);
			await h.ui.wait(running);
			if (action === "escape") {
				await h.ui.keys("escape");
				await h.ui.wait(/Handoff cancelled/i);
			} else {
				await submit(h.ui, action);
				if (action === "/shake") await h.ui.wait("Shaken");
				else await t.wait(async () => !(await h.ui.screen()).includes(reply), "原历史已移出当前会话");
			}
			held.resolve(answer("STALE-DIGEST", 99));
			if (action === "/shake") await h.ui.wait("discarded the summary");
			await t.wait(async () => !running.test(await h.ui.screen()), "旧交接已结束");
			const text = input(await h.turn("AFTER-CHANGE", "CURRENT-ANSWER"));
			t.equal(text.includes("STALE-DIGEST"), false);
			if (action === "/shake") {
				t.equal(text.includes("RECENT-ANSWER"), true);
				t.equal(text.includes(evidence), false);
			} else history(t, text, action === "escape");
			const logs = await h.logs();
			t.equal(logs.length, action === "/new" ? 2 : 1);
			t.equal(
				logs.some(log => log.includes("STALE-DIGEST")),
				false,
			);
		}),
	),
];
