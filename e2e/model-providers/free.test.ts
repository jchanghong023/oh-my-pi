import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { fence, headless, jsonl, loopbackFallback, modelArgs, reply, service, settings } from "./fixtures";

const free = "opencode-go/free";
const a = "step-5-preview-free";
const b = "glm-5.3-flash";
const c = "deepseek-v4-pro";
const replacement = "fixture-new-free";
const key = "fixture-opencode-key";

function row(id: string, release_date: string, price = 0) {
	return {
		id,
		release_date,
		type: "chat",
		go: { monthly_usage: null },
		cost: { text: { input: { price }, output: { price } } },
	};
}

async function freeService(t: Context) {
	const paid = row(c, "2026-12-20", 1);
	const newest = row(a, "2026-12-02");
	const fixture = {
		rows: [row(b, "2026-12-01"), paid, newest],
	};
	const server = service(t, request => {
		if (request.path === "/stencil/models.json.zstd") return new Response(null, { status: 404 });
		if (request.path === "/go/inference/go/v1/models") return Response.json({ data: fixture.rows });
		if (request.path === "/go/inference/go/v1/chat/completions") {
			return reply(request, `fixture reply from ${request.body.model}`);
		}
		return new Response(null, { status: 404 });
	});
	const env = {
		...(await fence(t, server.origin, { "https://opencode.ai": "/go", "https://catalog.stencil.so": "/stencil" })),
		OPENCODE_API_KEY: key,
	};
	const chats = () => server.requests.filter(r => r.path === "/go/inference/go/v1/chat/completions");
	const refresh = async () => {
		const previous = server.requests.length;
		const run = await t.cli(["models", "refresh", "opencode-go", "--json", "--no-extensions"], { env });
		t.check(run.code === 0, "目录刷新成功", run);
		const discovery = server.requests.slice(previous).filter(r => r.path === "/go/inference/go/v1/models");
		t.check(
			discovery.length > 0 && discovery.every(r => r.method === "GET" && r.auth === `Bearer ${key}`),
			"从测试目录发出经过身份验证的刷新请求",
			discovery,
		);
		return (jsonl(run.stdout).find(line => Array.isArray(line.models))?.models ?? []) as {
			selector: string;
			pricingStatus: string;
			cost: { input: number; output: number };
		}[];
	};
	return { fixture, paid, newest, env, chats, refresh, serverOrigin: server.origin };
}

export default [
	test(
		"免费模型在普通选择界面可搜索，保存默认和轻量角色时保留稳定名称",
		async (t: Context) => {
			const { serverOrigin, env, chats, refresh } = await freeService(t);
			await loopbackFallback(t, `${serverOrigin}/startup/v1`);
			await refresh();
			const ui = await terminal(t, [...modelArgs, "--model", "other/fixture-default"], { env, cols: 140, rows: 38 });
			await ui.wait("fixture-default", 8000);
			t.step("通过临时选择界面搜索免费模型并下调思考");
			await ui.type("/switch");
			await ui.keys("enter");
			await ui.wait("Switch Model", 5000);
			await ui.type(free);
			await ui.wait(/thinking High/i, 5000);
			await ui.keys("left");
			await ui.keys("enter");
			await ui.wait("Session-only model: opencode-go/free", 8000);
			await ui.type("What is a pull request?");
			await ui.keys("enter");
			await ui.wait(`fixture reply from ${a}`, 10000);
			const temporary = chats().filter(r =>
				(r.body.messages as Record<string, unknown>[]).some(
					m => m.role === "user" && JSON.stringify(m.content).includes("What is a pull request?"),
				),
			);
			t.check(temporary.length > 0, "本轮实际发送了用户请求", chats());
			t.equal(
				temporary.map(r => [r.body.model, r.body.reasoning_effort]),
				temporary.map(() => [a, "medium"]),
			);

			t.step("在普通模型界面保存默认及 SMOL 角色，重新打开后核对");
			await ui.type("/model");
			await ui.keys("enter");
			await ui.wait("All models", 5000);
			await ui.type(free);
			await ui.wait(/Free \(latest\)/i, 5000);
			await ui.keys("enter");
			await ui.wait(/default/i, 5000);
			await ui.keys("enter");
			await ui.wait(/default · free →/i, 5000);
			await ui.keys("enter");
			await t.wait(async () => !/default · free →/i.test(await ui.screen()), "完成默认模型思考等级选择", 5000);
			await ui.keys("escape");
			await t.wait(async () => !(await ui.screen()).includes("> opencode-go/free"), "清除模型搜索", 5000);
			await ui.keys("escape");
			await t.wait(async () => !(await ui.screen()).includes("All models"), "返回对话界面", 5000);
			await ui.type("/model");
			await ui.keys("enter");
			await ui.wait("All models", 5000);
			await ui.keys("left");
			await ui.keys("up");
			await ui.wait(/DEFAULT[^\n]*(?:opencode-go|OpenCode Go)\/free/i, 5000);
			await ui.keys("right");
			await ui.keys("down");
			await ui.keys("enter");
			await ui.wait(/Assigning SMOL/i, 8000);
			await ui.type(free);
			await ui.wait(/opencode-go.{0,30}free/i, 8000);
			await ui.keys("enter");
			await ui.wait(/smol · free →/i, 8000);
			await ui.keys("enter");
			await ui.wait(/SMOL[^\n]*(?:opencode-go|OpenCode Go)\/free/i, 8000);
			await ui.close();

			t.step("重启后，默认和轻量角色都通过稳定入口使用真实当前型号");
			const before = chats().length;
			for (const args of [[], ["--model", "@smol"]]) {
				const run = await t.cli([...modelArgs, ...args, "-p", "How do I review a pull request?"], { env });
				t.check(run.code === 0 && run.stdout.includes(`fixture reply from ${a}`), "重新使用所保存的角色", run);
			}
			t.equal(
				chats()
					.slice(before)
					.map(r => r.body.model),
				[a, a],
			);
		},
		{ timeoutMs: 70_000 },
	),
	test(
		"免费入口优先使用较新的免费聊天型号，刷新后自动切换",
		async (t: Context) => {
			const { fixture, paid, newest, env, chats, refresh } = await freeService(t);
			await settings(t, { modelRoles: { default: free } });
			const run = () => t.cli([...headless, "--no-tools", "-p", "Explain Git branches."], { env });
			t.step("目录乱序，较新可确认免费的聊天型号优先");
			const initial = await refresh();
			t.check(
				initial.some(m => m.selector === free),
				"用户可选目录中存在稳定名称",
				free,
			);
			t.equal(initial.find(m => m.selector === `opencode-go/${a}`)?.pricingStatus, "free");
			t.step("未指定思考等级时，底栏显示首选免费型号的最高常规等级");
			const ui = await terminal(t, modelArgs, { env, cols: 140, rows: 38 });
			await ui.wait(/Free \(latest\)[^\n]*[·⋅•][^\n]*\bhigh\b/i, 8000);
			await ui.close();
			const preferred = await run();
			t.check(
				preferred.code === 0 && preferred.stdout.includes(`fixture reply from ${a}`),
				"通过实际首选型号完成对话",
				preferred,
			);
			t.equal(
				chats().map(r => [r.body.model, r.body.reasoning_effort, r.auth]),
				[[a, "high", `Bearer ${key}`]],
			);
			t.step("继续未指定思考等级的会话，仍使用实际型号的最高常规等级");
			const resumed = await t.cli([...headless, "--no-tools", "-c", "-p", "Give an example."], { env });
			t.check(resumed.code === 0 && resumed.stdout.includes(`fixture reply from ${a}`), "继续免费会话", resumed);
			t.check(
				JSON.stringify(chats()[1]?.body.messages).includes("Explain Git branches."),
				"请求带有上轮问题",
				chats(),
			);
			t.equal(chats()[1]?.body.reasoning_effort, "high");
			t.step("公开刷新切换到新型号，无需改角色设置");
			fixture.rows.splice(
				0,
				fixture.rows.length,
				paid,
				{ ...newest, cost: paid.cost },
				row(replacement, "2026-12-25"),
			);
			const repriced = (await refresh()).find(m => m.selector === `opencode-go/${a}`);
			t.equal(repriced?.pricingStatus, "fixed");
			t.equal(repriced?.cost.input, 1);
			t.equal(repriced?.cost.output, 1);
			const updated = await run();
			t.check(
				updated.code === 0 && updated.stdout.includes(`fixture reply from ${replacement}`),
				"保存的同一名称使用新免费型号",
				updated,
			);
			t.equal(
				chats().map(r => r.body.model),
				[a, a, replacement],
			);
		},
		{ timeoutMs: 60_000 },
	),
];
