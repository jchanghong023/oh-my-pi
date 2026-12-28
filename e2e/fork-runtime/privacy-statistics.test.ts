import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { test, type CommandResult, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { model, onlyFixtureMcp, privacyFixture, reply } from "./privacy-fixture";

const account = "00Ab_12";
const turn = "Local user privacy acceptance input";

async function reservations(dir: string) {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function checkReply(t: Context, result: CommandResult) {
	t.check(result.code === 0 && result.stdout.includes(reply), "收到模型回复并成功退出，不受统计影响", result);
	t.check(
		!/software-usage|8317|would-follow/.test(result.stderr),
		"没有使用上报错误或重定向污染 stderr",
		result.stderr,
	);
}

export default [
	test("单次离线仍上报三字段，跨配置和档案不重试，次日实际使用后才再发出", async (t: Context) => {
		const fixture = await privacyFixture(t, { account, awaitReportOnTurns: [1, 3] });
		const today = { OMP_E2E_PRIVACY_LOCAL_TIME: "2030-01-03T12:00:00" };
		const tomorrow = { OMP_E2E_PRIVACY_LOCAL_TIME: "2030-01-04T12:00:00" };
		// Only this preloaded subprocess path ever receives an absent OMP_OFFLINE.
		delete t.env.OMP_OFFLINE;
		const version = await fixture.run(["--version"]);
		t.check(version.code === 0 && version.stdout.trim().length > 0, "当前 CLI 给出自身版本", version);
		const startup = await fixture.run(["config", "list", "--json"], today);
		t.equal(startup.code, 0);
		t.equal(await reservations(fixture.usage), []);
		t.equal(fixture.reports, []);
		t.step("通过 --offline 把本机用户输入发送到模拟模型");
		checkReply(t, await fixture.prompt(turn, { env: today, args: ["--offline"] }));
		t.equal(fixture.delivered, ["model", "report"]);
		t.equal(fixture.reports.length, 1);
		const report = fixture.reports[0]!;
		const body = { account, product: "OMP", version: version.stdout.trim().replace(/^omp\//, "") };
		t.equal(report.method, "POST");
		t.equal(report.path, "/software-usage");
		t.check(
			report.body && typeof report.body === "object" && !Array.isArray(report.body),
			"顶层统计值是 JSON 对象",
			typeof report.body,
		);
		const payload = report.body as Record<string, unknown>;
		t.equal(Object.keys(payload).sort(), ["account", "product", "version"]);
		t.equal(payload.account, account);
		t.equal(payload.product, "OMP");
		t.equal(payload.version, body.version);
		const { host, connection: _connection, ...headers } = report.headers;
		t.equal(host, new URL(fixture.origin).host);
		t.equal(headers, {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(JSON.stringify(body))),
		});
		const claims = await reservations(fixture.usage);
		t.equal(claims, ["2030-01-03-00ab_12"]);
		t.step("改用不同配置根和档案发送新消息，之前的 HTTP 307 不重试、不跟随");
		checkReply(
			t,
			await fixture.prompt(`${turn}, second profile`, {
				env: today,
				root: nodePath.join(t.dir, "another-root"),
				profile: "privacy-alternate",
			}),
		);
		t.equal(fixture.delivered, ["model", "report", "model"]);
		t.equal(await reservations(fixture.usage), claims);
		t.step("推进到次日本地时间，先启动，再实际提交");
		const maintenance = await fixture.run(["config", "list", "--json"], tomorrow);
		t.equal(maintenance.code, 0);
		t.equal(await reservations(fixture.usage), claims);
		t.equal(fixture.reports.length, 1);
		checkReply(t, await fixture.prompt(`${turn}, next day`, { env: tomorrow }));
		t.equal(fixture.delivered, ["model", "report", "model", "model", "report"]);
		t.equal((await reservations(fixture.usage)).sort(), ["2030-01-03-00ab_12", "2030-01-04-00ab_12"]);
	}),
	test("发送前被请求上限拦截不占用当天名额", async (t: Context) => {
		const fixture = await privacyFixture(t, { account, awaitReportOnTurns: [1] });
		delete t.env.OMP_OFFLINE;
		const instructions = nodePath.join(t.dir, "oversize-system.md");
		await Bun.write(instructions, " instructions".repeat(10_000));
		const refused = await fixture.prompt("This request is blocked locally", {
			args: ["--max-context", "128k", "--system-prompt", instructions, "--no-tools", "--no-session"],
		});
		t.check(
			refused.code !== 0 && /request body exceeds|100000 bytes/i.test(refused.stderr),
			"由本地请求体上限拒绝，而不是模型或网络错误",
			refused,
		);
		t.equal(fixture.delivered, []);
		t.equal(await reservations(fixture.usage), []);
		checkReply(t, await fixture.prompt(turn));
		t.equal(fixture.delivered, ["model", "report"]);
	}),
	test("本地上报名额不可写不影响模型回复，并且没有发起上报", async t => {
		const fixture = await privacyFixture(t, { account });
		delete t.env.OMP_OFFLINE;
		await Bun.write(fixture.usage, "This fixture file blocks creation of the usage state directory.");
		checkReply(t, await fixture.prompt(turn));
		t.equal(fixture.delivered, ["model"]);
		t.equal(await Bun.file(fixture.usage).text(), "This fixture file blocks creation of the usage state directory.");
	}),
	test("中心未返回时模型回复和退出仍完成", async (t: Context) => {
		const fixture = await privacyFixture(t, { account, awaitReportOnTurns: [1], holdReport: true });
		delete t.env.OMP_OFFLINE;
		const completed = fixture.prompt(turn);
		await t.wait(() => fixture.reports.length === 1, "独立进程实际打开上报连接", 15_000);
		// Production gives the report socket a 2 s timeout. Completion inside that
		// deadline distinguishes detached exit from waiting for the report to time out.
		const expires = Promise.withResolvers<undefined>();
		const deadline = setTimeout(() => expires.resolve(undefined), 1_700);
		try {
			const result = await Promise.race([completed, expires.promise]);
			t.check(result, "中心没有应答且未达请求超时时，CLI 已成功退出", result);
			checkReply(t, result);
		} finally {
			clearTimeout(deadline);
		}
	}),
	...(["1", "0", ""] as const).map(value =>
		test(`OMP_OFFLINE=${JSON.stringify(value)} 禁止上报及占用当天名额`, async t => {
			const fixture = await privacyFixture(t, { account });
			checkReply(t, await fixture.prompt(turn, { env: { OMP_OFFLINE: value } }));
			t.equal(fixture.delivered, ["model"]);
			t.equal(await reservations(fixture.usage), []);
		}),
	),
	test("不把带数字的通用登录名当作工号", async t => {
		const fixture = await privacyFixture(t, { account: "Test012" });
		delete t.env.OMP_OFFLINE;
		checkReply(t, await fixture.prompt(turn));
		t.equal(fixture.delivered, ["model"]);
		t.equal(await reservations(fixture.usage), []);
	}),
	test("内网打开模型选择不导入真实会话历史，到普通模式才导入", async (t: Context) => {
		const fixture = await privacyFixture(t, { reviewer: true });
		const { agent, overlay } = await fixture.config();
		checkReply(t, await fixture.prompt("Produce one real local statistics row"));
		const synced = await fixture.run(["stats", "--json"]);
		t.equal(synced.code, 0);
		const summary = JSON.parse(synced.stdout) as { overall: { totalOutputTokens: number } };
		t.equal(summary.overall.totalOutputTokens, 13);
		const agentDb = nodePath.join(agent, "agent.db");
		const marker = "model_perf_backfill_v2";
		{
			using db = new Database(agentDb);
			// Recreate an installation with real stats history and an existing
			// aggregate for another model, before the first historical import.
			db.run("DELETE FROM meta WHERE key IN ('model_perf_backfill', 'model_perf_backfill_v2')");
			db.run("DELETE FROM model_perf");
			db.run(
				"INSERT INTO model_perf (model_key, samples, output_tokens, gen_ms) VALUES ('unrelated/preserved', 3, 90, 1000)",
			);
		}
		function state() {
			using db = new Database(agentDb, { readonly: true });
			return {
				marker: db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(marker)?.value,
				rows: db.query("SELECT model_key, samples, output_tokens FROM model_perf ORDER BY model_key").all(),
			};
		}
		async function openPicker(offline: string) {
			const ui = await terminal(
				fixture.guardedContext,
				["--model", model, "--config", overlay, "--no-session", ...onlyFixtureMcp],
				{
					cols: 150,
					env: fixture.env({ OMP_OFFLINE: offline }),
				},
			);
			await ui.wait(/π-debug[12]/, 7_000);
			await ui.keys("ctrl+t");
			await ui.wait(/Switch Model/i, 7_000);
			return ui;
		}
		const preserved = { model_key: "unrelated/preserved", samples: 3, output_tokens: 90 };
		const company = await openPicker("1");
		t.equal(state(), { marker: undefined, rows: [preserved] });
		await company.close();
		const ordinary = await openPicker("0");
		await t.wait(() => state().marker === "complete", "普通模型选择触发历史导入", 6_000);
		t.equal(state().rows, [{ model_key: model, samples: 1, output_tokens: 13 }, preserved]);
		await ordinary.close();
		t.equal(fixture.chats.length, 1);

		t.step("让本例数据库只缺少性能列，内网仍可打开模型选择和切换模型");
		{
			using db = new Database(agentDb);
			db.run("ALTER TABLE model_perf DROP COLUMN ttft_ms");
		}
		const damaged = await openPicker("1");
		await damaged.type("reviewer");
		await damaged.wait(/reviewer[\s\S]*reviewer/, 5_000);
		await damaged.keys("enter");
		await damaged.wait(/π-debug[12].*reviewer/, 6_000);
		const afterSwitch = "Keep using the isolated database with a missing performance column";
		await damaged.paste(afterSwitch);
		await damaged.wait(afterSwitch, 5_000);
		await damaged.keys("enter");
		await damaged.wait(reply, 8_000);
		const switched = fixture.chats.find(chat =>
			chat.messages.some(
				message => message.role === "user" && JSON.stringify(message.content).includes(afterSwitch),
			),
		);
		t.equal(switched?.model, "reviewer");
		await damaged.close();
		t.equal(state().rows, [{ model_key: model, samples: 1, output_tokens: 13 }, preserved]);
		using db = new Database(agentDb, { readonly: true });
		t.equal(
			db
				.query<{ name: string }, []>("SELECT name FROM pragma_table_info('model_perf') WHERE name = 'ttft_ms'")
				.get(),
			null,
		);
	}),
	test("内网不更新既有模型性能样本，但保留会话用量；恢复普通模式后继续采样", async t => {
		const fixture = await privacyFixture(t);
		const { agent } = await fixture.config();
		function measured(): { samples: number; output_tokens: number } | null {
			using db = new Database(nodePath.join(agent, "agent.db"), { readonly: true });
			return db
				.query<{ samples: number; output_tokens: number }, [string]>(
					"SELECT samples, output_tokens FROM model_perf WHERE model_key = ?",
				)
				.get(model);
		}
		t.step("单次离线仍建立本地性能样本");
		checkReply(t, await fixture.prompt("First statistics turn", { args: ["--offline"] }));
		const initial = { samples: 1, output_tokens: 13 };
		t.equal(measured(), initial);
		t.step("同时启用内网与单次离线，检查已有样本保持不变");
		checkReply(t, await fixture.prompt("Second statistics turn", { env: { OMP_OFFLINE: "1" }, args: ["--offline"] }));
		t.equal(measured(), initial);
		const stats = await fixture.run(["stats", "--json"], { OMP_OFFLINE: "1" });
		t.equal(stats.code, 0);
		const { overall } = JSON.parse(stats.stdout) as {
			overall: { totalOutputTokens: number; successfulRequests: number };
		};
		t.equal(overall.totalOutputTokens, 26);
		t.equal(overall.successfulRequests, 2);
		t.step("切回普通模式，同一存储继续更新样本");
		checkReply(t, await fixture.prompt("Third statistics turn"));
		t.equal(measured(), { samples: 2, output_tokens: 26 });
		t.equal(fixture.chats.length, 3);
	}),
];
