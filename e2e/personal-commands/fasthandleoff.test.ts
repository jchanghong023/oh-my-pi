import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import {
	answer,
	checkHandoff,
	configure,
	content,
	type ObjectFrame,
	provider,
	refusal,
	type RequestFrame,
	startup,
	visionStartup,
} from "../bounded-context-recovery/fixture";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "../terminal-interaction/fixture";

const command = "/fasthandleoff";
const rule = "FIXED-RULE: never change the public API.";
const focus = "重点保留已确认的接口约定";
const summary = "## Goal\nDECISION-KEPT: GET /status returns 204; verify routes.ts next.";
const report = "status=204";
const original = "请核对 routes.txt 中的健康检查接口约定。";
const earlier = ["先列出接口。", "只检查状态码。", "忽略示例。", "结果写入报告。", "使用纯文本。"];
const recentRead = "routes.txt:2-3:raw";
const evidence = "OLD-TOOL-EVIDENCE";
const reply = "The health check returns HTTP 204.";
const divider = /Handed off\s*·\s*([\d.]+K?)\s*→\s*([\d.]+K?)/i;
const input = (request: RequestFrame) => JSON.stringify(request.body.input);

const routes = Array.from({ length: 60 }, (_, i) => `GET /api/v1/resources/${i} 200 OK`).join("\n");
async function setup(t: Context, configured: boolean) {
	const sessions = path.join(t.dir, "sessions");
	const queue: (string | Response)[] = [];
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
	const args = [
		...startup,
		"--no-extensions",
		"--system-prompt",
		rule,
		"--tools",
		"read,write",
		"--only-mcp",
		"fixture-no-mcp-server",
		"--session-dir",
		sessions,
	];
	async function open(resume = false) {
		const source = resume ? ["--continue"] : [];
		const ui = await terminal(t, [...args, ...source], { cols: 155, rows: 42 });
		await ui.wait(/e2e-main/i);
		return ui;
	}
	let ui = await open();
	const requests = remote.requests;
	async function turn(message: string, expected: string, ...tools: Response[]) {
		const start = requests.length;
		queue.push(...tools, expected);
		const question = message.replace(/^\/skill:\S+\s+/, "");
		await ui.type(message);
		await ui.wait(question);
		await ui.keys("enter");
		await ui.wait(expected);
		t.equal(
			requests.slice(start).map(r => r.body.model),
			Array(tools.length + 1).fill("e2e-main"),
		);
		const request = requests[start]!;
		t.check(input(request).includes(question), "主模型收到本轮提问", question);
		return request;
	}
	async function seed() {
		await Bun.write(path.join(t.cwd, "routes.txt"), `${evidence} GET /status 204\n${routes}`);
		const tool = sse(toolEvents("read", JSON.stringify({ path: "routes.txt" }), "resp_old", "call_old"));
		// The last assistant batch contains two calls; neither the earlier read nor the final text is that batch.
		const batch = toolEvents(
			"write",
			JSON.stringify({ path: "report.txt", content: report }),
			"resp_report",
			"call_report",
		);
		const read = toolEvents("read", JSON.stringify({ path: recentRead }), "resp_check", "call_check");
		batch.splice(-1, 0, ...read.slice(1, -1).map(event => ({ ...event, output_index: 1 })));
		const response = batch.at(-1)!.response as ObjectFrame;
		(response.output as unknown[]).push(read.at(-2)!.item);
		if (configured) {
			for (const [i, instruction] of earlier.entries()) await turn(instruction, `Noted requirement ${i}.`);
		}
		const first = await turn(original, reply, tool, sse(batch));
		t.equal((await Bun.file(path.join(t.cwd, "report.txt")).text()).trim(), report);
		t.check(input(requests.at(-1)!).includes(evidence), "读取真实文件后再交接", requests.length);
		return first;
	}
	async function start(topic: string, ...additionalCalls: string[]) {
		queue.push(summary);
		const index = requests.length;
		await submit(ui, topic ? `${command} ${topic}` : command);
		await t.wait(() => requests.length > index, "收到独立摘要请求");
		const request = requests[index]!;
		t.equal(request.body.model, "e2e-main");
		t.equal(request.body.tools, requests[0]!.body.tools);
		t.equal(request.body.tool_choice, "none");
		t.equal(JSON.stringify(request.body).includes(rule), true);
		const items = request.body.input as ObjectFrame[];
		const calls = items.filter(item => item.type === "function_call");
		t.equal(
			calls.map(call => call.name),
			["read", "write", "read", ...additionalCalls],
		);
		t.equal(
			items.filter(item => item.type === "function_call_output").map(item => item.call_id),
			calls.map(call => call.call_id),
		);
		t.equal(
			items.some(item => item.role === "assistant" && content(item).includes(reply)),
			true,
		);
		t.equal(items.at(-1)?.role, "user");
		t.equal(content(items.at(-1)!).includes(focus), topic === focus);
		return input(request);
	}
	async function logs() {
		const files = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: sessions, absolute: true }));
		return Promise.all(files.map(file => Bun.file(file).text()));
	}
	return {
		ui,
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

function committed(t: Context, request: RequestFrame, configured: boolean, ...questions: string[]) {
	const excerpts = configured ? [...earlier.slice(1), original] : [original];
	const document = checkHandoff(t, request, summary, excerpts, ...questions);
	t.equal(document.includes(earlier[0]!), false);
	t.equal(document.includes('"path":"routes.txt"'), false);
	t.check(/write.*"path":"report.txt"/.test(document) && document.includes(report), "保留写入目标和内容", document);
	t.check(document.indexOf(recentRead) > document.indexOf(report), "保留末轮并行读取及其范围和顺序", document);
	const text = input(request);
	t.equal(text.includes(evidence), false);
	t.equal(text.includes(reply), false);
	t.equal(text.includes(command), false);
	t.equal(text.includes("routes.txt (Read)"), true);
	t.equal(text.includes("report.txt (Write)"), true);
	t.equal(JSON.stringify(request.body).includes(rule), true);
}

export default [
	test("打印模式快速交接后继续会话使用摘要", async (t: Context) => {
		const pending = "请核对额外的路由。";
		const unread = "GET /unread-route 301";
		await Bun.write(path.join(t.cwd, "extra.txt"), unread);
		const remote = provider(t, {
			http(request, index) {
				if (index === 2)
					return sse(toolEvents("read", JSON.stringify({ path: "extra.txt" }), "resp_extra", "call_extra"));
				if (index === 3) return refusal(400, "No reply after reading");
				return answer(request.body.tool_choice === "none" ? summary : reply, index);
			},
		});
		await configure(t, remote.url, { compaction: { enabled: false, idleEnabled: false } }, remote.url);
		const args = [
			...visionStartup,
			"--no-extensions",
			"--tools",
			"read",
			"--session-dir",
			path.join(t.dir, "sessions"),
			"-p",
		];
		const tail = "完成后列出需更新的路由。";
		await Bun.write(
			path.join(t.cwd, "routes.png"),
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+evZkAAAAASUVORK5CYII=",
				"base64",
			),
		);
		// Piped text precedes the attachment's <file> line, keeping the question first in the excerpt.
		const seed = await t.cli([...args, "@routes.png", `${routes}\n${tail}`], { stdin: original });
		t.equal(seed.code, 0);
		t.equal(
			remote.requests.map(r => r.body.model),
			["e2e-vision"],
		);
		t.check(input(remote.requests[0]!).includes(original), "主模型收到接口核对请求", original);
		// The CLI can transcode the attachment before the first turn. Compare the actual model inputs.
		function images(request: RequestFrame) {
			const items = request.body.input as ObjectFrame[];
			return items.flatMap(item => {
				if (!Array.isArray(item.content)) return [];
				return (item.content as ObjectFrame[]).filter(part => part.type === "input_image");
			});
		}
		const sentImages = images(remote.requests[0]!);
		t.check(
			sentImages.length === 1 && /^data:image\/[^;]+;base64,.+/.test(String(sentImages[0]?.image_url)),
			"主模型直接收到路由图片",
			seed.stderr,
		);
		t.step("工具已返回但下一次请求失败，手动交接不把未读结果算作已处理历史");
		const failed = await t.cli([...args, "-c", pending]);
		t.check(
			failed.code !== 0 && input(remote.requests[2]!).includes(unread),
			"读完文件后模型请求失败",
			failed.stderr,
		);
		const handoff = await t.cli([...args, "-c", `${command} ${focus}`]);
		t.equal(handoff.code, 0);
		t.equal(
			remote.requests.map(r => r.body.model),
			Array(4).fill("e2e-vision"),
		);
		const digest = remote.requests[3]!;
		t.step("普通快速交接保留主模型收到的完整路由图片");
		t.equal(images(digest), sentImages);
		t.check(input(digest).includes("GET /api/v1/resources/59"), "窗口充足时保留完整路由清单", digest.body.model);
		t.equal(input(digest).includes("extra.txt"), false);
		t.equal(input(digest).includes(unread), false);
		t.equal(digest.body.tools, remote.requests[0]!.body.tools);
		t.equal(digest.body.tool_choice, "none");
		t.equal(JSON.stringify(digest.body).includes(focus), true);

		const question = "接下来核对哪个文件？";
		const next = await t.cli([...args, "-c", question]);
		t.equal(next.code, 0);
		t.equal(
			remote.requests.map(r => r.body.model),
			Array(5).fill("e2e-vision"),
		);
		const continued = remote.requests[4]!;
		const resumed = checkHandoff(t, continued, summary, [original, tail], pending, question);
		const items = continued.body.input as ObjectFrame[];
		const pair = items.filter(item => item.type === "function_call" || item.type === "function_call_output");
		t.equal(
			pair.map(item => item.type),
			["function_call", "function_call_output"],
		);
		t.equal(pair[0]!.call_id, pair[1]!.call_id);
		t.equal(input(continued).split(unread).length - 1, 1);
		t.equal(resumed.includes("GET /api/v1/resources/"), false);
	}),
	test("执行 /shake 后仍能快速交接，保留用户主动调用的技能及参数", async (t: Context) => {
		const h = await setup(t, false);
		await h.seed();
		const skill = "/skill:jch-fushu 健康检查接口只改文档，不改返回码。";
		const invoked = await h.turn(skill, "只更新文档，接口返回码保持不变。");
		const bodyMarker = "不另写调研报告";
		t.check(input(invoked).includes(bodyMarker), "主模型收到展开的内置技能", skill);
		t.step("再读一份完整路由表，让先前的工具输出退出近期工作区");
		const inventory = Array.from({ length: 600 }, (_, i) => `GET /service/${i}/details HTTP 200 OK`).join("\n");
		await Bun.write(path.join(t.cwd, "inventory.txt"), inventory);
		const review = "再检查完整服务清单，确认健康检查是否单独列出。";
		const inventoryRead = "inventory.txt:1-600:raw";
		const read = sse(toolEvents("read", JSON.stringify({ path: inventoryRead }), "resp_list", "call_list"));
		await h.turn(review, "清单中未单列健康检查。", read);
		await submit(h.ui, "/shake");
		await h.ui.wait(/Shaken.*(?:tool result|→)/i);
		t.step("在刚整理过的会话中手动交接，继续追问");
		const digest = await h.start(focus, "read");
		t.equal(digest.includes("/service/599/details"), true);
		await h.ui.wait(divider);
		const question = "文档更新时要遵守什么约定？";
		const next = await h.turn(question, "Keep the health check response unchanged.");
		const text = checkHandoff(t, next, summary, [original, skill, review], question);
		t.equal(text.includes(bodyMarker), false);
		t.equal(text.includes(inventoryRead), true);
		t.equal(text.includes("/service/599/details"), false);
		t.equal(text.includes(reply), false);
	}),
	...[true, false].map(configured =>
		test(`${configured ? "已配置 @compress，按重点" : "未配置 @compress，无重点"}仍由当前模型交接并续办`, async (t: Context) => {
			const h = await setup(t, configured);
			const first = await h.seed();
			history(t, await h.start(configured ? focus : ""), true);
			const screen = await h.ui.wait(divider);
			const [, before, after] = screen.match(divider)!;
			const amount = (value: string) => parseFloat(value) * (/k$/i.test(value) ? 1000 : 1);
			t.check(amount(before!) > amount(after!), "交接后显示的上下文用量下降", screen);
			const question = "下一步要检查哪个文件？";
			const next = await h.turn(question, "Check routes.ts next.");
			committed(t, next, configured, question);
			t.equal(next.body.tools, first.body.tools);
			t.equal(JSON.stringify(first.body).includes(rule), true);
			t.equal(input(next).includes(focus), false);
			if (configured) {
				await h.reopen();
				const followup = "健康检查返回什么状态码？";
				const resumed = await h.turn(followup, "The expected status is 204.");
				committed(t, resumed, configured, question, followup);
				t.equal(input(resumed).includes("Check routes.ts next."), true);
				const logs = await h.logs();
				t.equal(logs.length, 1);
				history(t, logs[0]!, true);
				const entries = Bun.JSONL.parse(logs[0]!) as { type: string; message?: ObjectFrame }[];
				const userTurns = entries.flatMap(entry =>
					entry.type === "message" && entry.message?.role === "user" ? [content(entry.message)] : [],
				);
				t.equal(userTurns, [...earlier, original, question, followup]);
			}
		}),
	),
];
