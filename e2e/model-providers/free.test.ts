import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { fence, jsonl, loopbackFallback, modelArgs, reply, service, settings } from "./fixtures";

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

async function freeService(t: Context, keys: readonly string[] = [key]) {
	const paid = row(c, "2026-12-20", 1);
	const newest = row(a, "2026-12-02");
	const fixture = {
		rows: [
			row(b, "2026-12-01"),
			paid,
			newest,
			{ ...newest, id: "fixture-counts-towards-plan", release_date: "2026-12-22", go: { monthly_usage: 0 } },
			{ ...newest, id: "fixture-unknown-price", release_date: "2026-12-23", cost: undefined },
			{ ...newest, id: "fixture-vector-model", release_date: "2026-12-24", type: "embedding" },
		],
		fail: new Set<string>(),
		partial: false,
		rotateAccount: false,
		rejectedAccount: null as string | null,
	};
	const server = service(t, request => {
		if (request.path === "/stencil/models.json.zstd") return new Response(null, { status: 404 });
		if (request.path === "/go/inference/go/v1/models") return Response.json({ data: fixture.rows });
		if (request.path === "/go/inference/go/v1/chat/completions") {
			if (fixture.rotateAccount && request.body.model === a) {
				fixture.rejectedAccount ??= request.auth;
				if (request.auth === fixture.rejectedAccount) {
					return Response.json({ error: { message: "fixture first account rejected" } }, { status: 403 });
				}
			}
			if (fixture.partial && request.body.model === a) {
				return new Response(
					'data: {"choices":[{"index":0,"delta":{"content":"fixture partial output"}}]}\n\ndata: {"error":{"message":"fixture stream interrupted","code":403}}\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return fixture.fail.has(String(request.body.model))
				? Response.json({ error: { message: "fixture model unavailable" } }, { status: 400 })
				: reply(request, `fixture reply from ${request.body.model}`);
		}
		return new Response(null, { status: 404 });
	});
	const env = {
		...(await fence(t, server.origin, { "https://opencode.ai": "/go", "https://catalog.stencil.so": "/stencil" })),
		...(keys.length === 1 ? { OPENCODE_API_KEY: keys[0] } : {}),
	};
	const chats = () => server.requests.filter(r => r.path === "/go/inference/go/v1/chat/completions");
	const refresh = async () => {
		const previous = server.requests.length;
		const run = await t.cli(["models", "refresh", "opencode-go", "--json", "--no-extensions"], { env });
		t.check(run.code === 0, "目录刷新成功", run);
		const discovery = server.requests.slice(previous).filter(r => r.path === "/go/inference/go/v1/models");
		t.check(
			discovery.length > 0 && discovery.every(r => r.method === "GET" && keys.some(k => r.auth === `Bearer ${k}`)),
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
			await ui.type("Fixture temporary free turn.");
			await ui.keys("enter");
			await ui.wait(`fixture reply from ${a}`, 10000);
			const temporary = chats().filter(r =>
				(r.body.messages as Record<string, unknown>[]).some(
					m => m.role === "user" && JSON.stringify(m.content).includes("Fixture temporary free turn."),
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
				const run = await t.cli([...modelArgs, ...args, "-p", "Fixture persisted free turn."], { env });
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
		"免费路由忽略更新但付费、不明或非聊天候选；刷新后更新并撤下失效入口",
		async (t: Context) => {
			const { fixture, paid, newest, env, chats, refresh } = await freeService(t);
			await settings(t, { modelRoles: { default: free } });
			const run = (...args: string[]) => t.cli([...modelArgs, ...args, "-p", "Answer the fixture."], { env });
			t.step("目录乱序，较新可确认免费的聊天型号优先");
			const initial = await refresh();
			t.check(
				initial.some(m => m.selector === free),
				"用户可选目录中存在稳定名称",
				free,
			);
			t.equal(initial.find(m => m.selector === `opencode-go/${a}`)?.pricingStatus, "free");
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
			const chosen = await run("--thinking", "low");
			t.check(chosen.code === 0, "显式降低思考等级的对话成功", chosen);
			t.equal(chats().at(-1)?.body.reasoning_effort, "low");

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

			t.step("免费目录变空后不可用且不向收费型号发请求");
			fixture.rows.pop();
			const catalog = await refresh();
			t.check(
				catalog.some(m => m.selector === `opencode-go/${c}`) && !catalog.some(m => m.selector === free),
				"收费现实型号仍可见但免费入口已撤下",
				catalog,
			);
			const unavailable = await run("--model", free);
			t.check(
				unavailable.code !== 0 && /model|free/i.test(unavailable.stderr),
				"显式免费入口不可用时按普通错误失败",
				unavailable,
			);
			t.equal(
				chats().map(r => r.body.model),
				[a, a, replacement],
			);
		},
		{ timeoutMs: 60_000 },
	),

	test("免费型号先轮换同一提供商的账号，再考虑切换到下一型号", async (t: Context) => {
		const keys = ["fixture-go-account-one", "fixture-go-account-two"];
		const { fixture, env, chats, refresh } = await freeService(t, keys);
		fixture.rotateAccount = true;
		const imported = await t.cli(["auth", "import", "-"], {
			env,
			stdin: JSON.stringify({
				version: 1,
				credentials: keys.map(key => ({ provider: "opencode-go", credential: { type: "api_key", key } })),
			}),
		});
		t.check(imported.code === 0, "通过公开命令导入两个隔离测试账号", imported);
		await refresh();
		await settings(t, { modelRoles: { default: free }, retry: { enabled: false } });
		t.step("首个实际账号收到拒绝，观察同一用户请求的原生账号轮换");
		const run = await t.cli([...modelArgs, "-p", "Fixture retry within this model."], { env });
		t.check(
			run.code === 0 && run.stdout.includes(`fixture reply from ${a}`),
			"同一免费型号使用另一账号完成请求",
			run,
		);
		t.equal(
			chats().map(r => r.body.model),
			[a, a],
		);
		t.equal(
			chats()
				.map(r => r.auth)
				.sort(),
			keys.map(k => `Bearer ${k}`).sort(),
		);
	}),

	test("免费模型已开始输出后断流，不向其他免费型号重放用户请求", async (t: Context) => {
		const { fixture, env, chats, refresh } = await freeService(t);
		fixture.partial = true;
		await refresh();
		await settings(t, { modelRoles: { default: free }, retry: { enabled: true, modelFallback: false } });
		t.step("一次对话先收到局部正文，再收到流错误");
		const run = await t.cli([...modelArgs, "--mode", "json", "Fixture only send once."], { env });
		t.check(
			run.code === 1 &&
				run.stdout.includes("fixture partial output") &&
				/fixture stream interrupted/.test(`${run.stdout}\n${run.stderr}`),
			"公开事件包含已收到的部分输出与错误，进程失败退出",
			run,
		);
		t.equal(
			chats().map(r => r.body.model),
			[a],
		);
	}),

	...[
		{
			name: "免费首选失败后先尝试免费备用，备用成功不触发付费备用",
			primary: free,
			chain: true,
			failed: [a],
			expected: [a, b],
			success: b,
		},
		{
			name: "免费候选全部失败后才使用配置的上游付费备用",
			primary: free,
			chain: true,
			failed: [a, b],
			expected: [a, b, c],
			success: c,
		},
		{
			name: "没有上游备用时，免费候选耗尽后失败",
			primary: free,
			chain: false,
			failed: [a, b],
			expected: [a, b],
			success: undefined,
		},
		{
			name: "显式选择单个免费型号不会插入免费入口的备用候选",
			primary: `opencode-go/${a}`,
			chain: true,
			failed: [a],
			expected: [a, c],
			success: c,
		},
	].map(({ name, primary, chain, failed, expected, success }) =>
		test(name, async (t: Context) => {
			const { fixture, env, chats, refresh } = await freeService(t);
			fixture.fail = new Set(failed);
			await refresh();
			await settings(t, {
				modelRoles: { default: primary },
				retry: {
					enabled: true,
					modelFallback: true,
					fallbackChains: { default: chain ? [`opencode-go/${c}`] : [] },
				},
			});
			t.step("只触发一次用户请求，核对实际模型的调用顺序");
			const run = await t.cli([...modelArgs, "-p", "Answer the fixture."], { env });
			if (success)
				t.check(run.code === 0 && run.stdout.includes(`fixture reply from ${success}`), `由 ${success} 完成`, run);
			else t.check(run.code === 1 && /fixture model unavailable/i.test(run.stderr), "请求失败且保留模型错误", run);
			t.equal(
				chats().map(r => r.body.model),
				expected,
			);
		}),
	),
];
