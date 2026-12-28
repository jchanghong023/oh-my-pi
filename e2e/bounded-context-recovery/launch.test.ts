import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { rpc } from "../helpers/rpc";
import { command, configure, lean, type ObjectFrame, prompt, provider, replies, result, startup } from "./fixture";

const badValues = ["", "0", "-1", "1.5", "80%", "30m", "9007199254740992", "9007199254741k"];

export default [
	...badValues.map(value =>
		test(`无效窗口 ${JSON.stringify(value)} 在发送前以用法错误退出`, async (t: Context) => {
			const remote = provider(t);
			await configure(t, remote.url);
			const sessions = path.join(t.dir, "bad-sessions");
			const flag = value ? [`--max-context=${value}`] : ["--max-context"];
			const outcome = await t.cli([
				...startup,
				...lean,
				"--mode",
				"json",
				"--print",
				"--session-dir",
				sessions,
				...(value ? [...flag, "DO-NOT-SEND"] : flag),
			]);
			t.equal(outcome.code, 2);
			t.equal(outcome.stdout, "");
			t.check(
				/--max-context requires .*token limit \(e\.g\. [^)]+\)/.test(outcome.stderr),
				"stderr 有参数名和合法示例",
				outcome.stderr,
			);
			if (value === "0") t.check(outcome.stderr.includes("Run `omp --help`"), "指向 CLI 帮助", outcome.stderr);
			t.equal(remote.requests.length, 0);
			t.equal(await Array.fromAsync(new Bun.Glob("**/*.jsonl").scan({ cwd: t.dir })), []);
		}),
	),
	...[
		["--pi", "--max-context", "--", "update", "--check"],
		["--print", "--mode", "json", "--max-context", "--", "update"],
	].map(args =>
		test(`缺失容量时拒绝执行 -- 后的 update（${args[0]}）`, async (t: Context) => {
			// Fail closed even if argument dispatch regresses into the update command.
			const outcome = await t.cli(args, { env: { OMP_OFFLINE: "1" } });
			t.equal(outcome.code, 2);
			t.equal(outcome.stdout, "");
			t.check(
				outcome.stderr.includes("--max-context requires a token limit"),
				"报缺失容量而非更新命令的输出",
				outcome.stderr,
			);
		}),
	),
	test("参数顺序不改变窗口；恢复历史不继承 PI 与窗口，重新指定 64K 才生效", async (t: Context) => {
		const remote = provider(t);
		await configure(t, remote.url);
		const sessions = path.join(t.dir, "saved-sessions");
		const common = [...startup, "--session-dir", sessions];
		const opening = await rpc(t, [...common, "--max-context", "30k"]);
		await prompt(t, opening, "opening", "SAVE-ORIGINAL-GOAL");
		await result(t, opening, "opening");
		const first = await command(t, opening, { type: "get_state" });
		t.equal((first.contextUsage as ObjectFrame).contextWindow, 30_000);
		const normalTools = (first.dumpTools as ObjectFrame[]).map(tool => tool.name);
		await opening.close();
		const continued = await rpc(t, [...common, "-c"]);
		try {
			const state = await command(t, continued, { type: "get_state" });
			t.equal(state.sessionId, first.sessionId);
			t.equal((state.contextUsage as ObjectFrame).contextWindow, 480_000);
			t.equal(await replies(t, continued), ["MODEL-OK"]);
		} finally {
			await continued.close();
		}
		let piTools: unknown[] | undefined;
		for (const [flags, width] of [
			[["--pi", "--max-context", "30000"], 30_000],
			[["--max-context", "30k", "--pi"], 30_000],
			[["--pi"], 480_000],
			[["-c", "--pi", "--max-context", "64K"], 64_000],
		] as const) {
			const client = await rpc(t, [...common, ...flags, ...(width !== 64_000 ? ["--no-session"] : [])]);
			try {
				if (width !== 64_000) {
					await prompt(t, client, "measure", "MEASURE-WINDOW");
					await result(t, client, "measure");
				}
				const state = await command(t, client, { type: "get_state" });
				t.equal((state.contextUsage as ObjectFrame).contextWindow, width);
				if (width === 64_000) t.equal(state.sessionId, first.sessionId);
				const tools = (state.dumpTools as ObjectFrame[]).map(tool => tool.name);
				t.check(normalTools.includes("openspec") && !tools.includes("openspec"), "仅 PI 精简普通模式工具集", {
					normalTools,
					tools,
				});
				if (piTools) t.equal(tools, piTools);
				piTools = tools;
			} finally {
				await client.close();
			}
		}
	}),
	test("-- 之后的窗口选项作为原始用户消息发送，不启用请求缩减", async (t: Context) => {
		const remote = provider(t);
		await configure(t, remote.url);
		const literal = "--max-context 30k";
		const outcome = await t.cli([...startup, ...lean, "--no-session", "--print", "--", literal]);
		t.equal(outcome.code, 0);
		t.check(outcome.stdout.includes("MODEL-OK"), "返回模型的实际回复", outcome.stdout);
		const turns = remote.requests.filter(request => JSON.stringify(request.body.input).includes(literal));
		t.check(
			turns.length > 0,
			"模型收到含选项名的普通消息",
			remote.requests.map(request => JSON.stringify(request.body.input).slice(-200)),
		);
	}),
	test("运行中切换模型取启动限制和模型窗口的较小值", async t => {
		const remote = provider(t);
		await configure(t, remote.url);
		const client = await rpc(t, [...startup, ...lean, "--max-context", "30k", "--no-session"]);
		for (const [model, width] of [
			["e2e-main", 30_000],
			["e2e-small", 16_000],
			["e2e-main", 30_000],
		] as const) {
			await command(t, client, { type: "set_model", provider: "openai", modelId: model });
			const id = `measure-${remote.requests.length}`;
			await prompt(t, client, id, `measure ${model}`);
			await result(t, client, id);
			const state = await command(t, client, { type: "get_state" });
			t.equal((state.contextUsage as ObjectFrame).contextWindow, width);
			t.equal(remote.requests.at(-1)?.body.model, model);
		}
	}),
];
