import * as path from "node:path";
import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { answer, configure, provider, refusal, type RequestFrame, startup } from "../bounded-context-recovery/fixture";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "../terminal-interaction/fixture";

const command = "/fasthandleoff";
const rule = "FIXED-RULE: never change the public API.";
const focus = "重点保留已确认的接口约定";
const summary = "DECISION-KEPT: GET /status returns 204; verify routes.ts next.";
const original = "请核对 routes.txt 中的健康检查接口约定。";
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
		"read,bash",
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
	async function seed() {
		await Bun.write(path.join(t.cwd, "routes.txt"), `${evidence} GET /status 204\n${routes}`);
		const tool = sse(toolEvents("read", JSON.stringify({ path: "routes.txt" }), "resp_old", "call_old"));
		const first = await turn(original, reply, tool);
		t.check(input(requests.at(-1)!).includes(evidence), "读取真实文件后再交接", requests.length);
		return first;
	}
	async function start(topic: string) {
		queue.push(summary);
		const index = requests.length;
		await submit(ui, topic ? `${command} ${topic}` : command);
		await t.wait(() => requests.length > index, "收到独立摘要请求");
		const request = requests[index]!;
		t.equal(request.body.model, configured ? "digest" : "e2e-main");
		t.equal(request.body.tools ?? [], []);
		const text = JSON.stringify(request.body);
		t.equal(text.includes(focus), topic === focus);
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

function committed(t: Context, request: RequestFrame) {
	const text = input(request);
	history(t, text, false);
	t.equal(text.split(summary).length - 1, 1);
	t.equal(text.includes(command), false);
	t.equal(JSON.stringify(request.body).includes(rule), true);
}

export default [
	test("打印模式快速交接后继续会话使用摘要", async (t: Context) => {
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
		const seed = await t.cli(args, { stdin: `${original}\n${routes}` });
		t.equal(seed.code, 0);
		t.equal(
			remote.requests.map(r => r.body.model),
			["e2e-main"],
		);
		t.check(input(remote.requests[0]!).includes(original), "主模型收到接口核对请求", original);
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
	...[true, false].map(configured =>
		test(`${configured ? "@compress 按重点" : "当前模型无重点"}交接后只用摘要续办`, async (t: Context) => {
			const h = await setup(t, configured);
			const first = await h.seed();
			history(t, await h.start(configured ? focus : ""), true);
			const screen = await h.ui.wait(divider);
			const [, before, after] = screen.match(divider)!;
			const amount = (value: string) => parseFloat(value) * (/k$/i.test(value) ? 1000 : 1);
			t.check(amount(before!) > amount(after!), "交接后显示的上下文用量下降", screen);
			const next = await h.turn("下一步要检查哪个文件？", "Check routes.ts next.");
			committed(t, next);
			t.equal(next.body.tools, first.body.tools);
			t.equal(JSON.stringify(first.body).includes(rule), true);
			t.equal(input(next).includes(focus), false);
			if (configured) {
				await h.reopen();
				const resumed = await h.turn("健康检查返回什么状态码？", "The expected status is 204.");
				committed(t, resumed);
				t.equal(input(resumed).includes("Check routes.ts next."), true);
				const logs = await h.logs();
				t.equal(logs.length, 1);
				history(t, logs[0]!, true);
			}
		}),
	),
];
