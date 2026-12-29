import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";
import { credential, model, onlyFixtureMcp, privacyFixture, reply } from "./privacy-fixture";

const body = "Privacy example request body, never a real user's data.";

async function dumpNames(root: string): Promise<string[]> {
	return (await fs.readdir(root, { recursive: true })).filter(
		file => path.basename(file).endsWith(".json") && file.split(/[\\/]/).includes("http-400-requests"),
	);
}

export default [
	test("启动时凭据代理缺少令牌，只输出一次脱敏失败报告", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const secret = "private-broker-query";
		const result = await fixture.run(["--print", "never sent"], {
			OMP_AUTH_BROKER_URL: `https://127.0.0.1/broker?access=${secret}`,
			OMP_AUTH_BROKER_TOKEN: "",
		});
		t.equal(result.code, 1);
		t.equal(result.stderr.match(/\[Fatal Error\]/g)?.length, 1);
		for (const context of [
			"Startup phase: settings and credentials",
			"OMP_AUTH_BROKER_TOKEN",
			"Working directory:",
		]) {
			t.check(result.stderr.includes(context), `启动诊断含 ${context}`, result.stderr);
		}
		t.check(!`${result.stdout}${result.stderr}`.includes(secret), "启动诊断不显示代理查询凭据", result.stderr);
	}),
	test("config list --json 读取配置失败时只在 stderr 输出一次脱敏诊断，不创建运行日志", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const missing = path.join(t.dir, `${credential}.yml`);
		const result = await fixture.run(["config", "list", "--json", "--config", missing]);
		t.equal(result.code, 1);
		t.equal(result.stdout, "");
		t.equal(result.stderr.match(/\[Fatal Error\]/g)?.length, 1);
		for (const context of ["Config overlay not found", "Startup phase: loading configuration"]) {
			t.check(result.stderr.includes(context), `启动诊断含 ${context}`, result.stderr);
		}
		t.check(!result.stderr.includes(credential), "错误路径中的假密钥已脱敏", result.stderr);
		const tree = await fs.readdir(t.env.OMP_CONFIG_ROOT, { recursive: true });
		t.check(!tree.some(file => path.basename(file) === "logs"), "前台启动失败不访问运行日志目录", tree);
	}),
	test("普通模型拒绝保存脱敏请求诊断；内网拒绝仅保留结果、不另存请求正文", async (t: Context) => {
		const fixture = await privacyFixture(t, { reject: true });
		const ordinary = await fixture.prompt(body, { args: ["--offline", "--no-session"] });
		t.equal(ordinary.code, 1);
		t.check(ordinary.stderr.includes("Loopback rejected the prompt"), "调用方看到普通模式的实际拒绝原因", ordinary);
		const root = t.env.OMP_CONFIG_ROOT;
		const files = await dumpNames(root);
		t.equal(files.length, 1);
		const dump = await Bun.file(path.join(root, files[0]!)).text();
		t.check(dump.includes(body), "普通诊断包含模拟服务拒绝的请求正文", dump);
		t.check(!dump.includes(credential) && !ordinary.stderr.includes(credential), "诊断文件和终端不输出提供商凭据", {
			dump,
			stderr: ordinary.stderr,
		});
		const intranetRoot = path.join(t.dir, "intranet-config");
		const intranet = await fixture.prompt(body, {
			root: intranetRoot,
			env: { OMP_OFFLINE: "1" },
			args: ["--no-session"],
		});
		t.equal(intranet.code, 1);
		t.check(
			intranet.stderr.includes("Loopback rejected the prompt") && !intranet.stderr.includes("raw-http-request="),
			"内网提示拒绝但不引用本地请求正文",
			intranet,
		);
		t.equal(fixture.chats.length, 2);
		t.equal(await dumpNames(intranetRoot), []);
		for (const configRoot of [root, intranetRoot]) {
			const tree = await fs.readdir(configRoot, { recursive: true });
			const logNames = tree.filter(file => /_(?:omp|daemon)\.log$/.test(file));
			for (const name of logNames) {
				const log = await Bun.file(path.join(configRoot, name)).text();
				t.check(!log.includes(body) && !log.includes(credential), "常规运行日志不包含凭据与请求正文", name);
			}
		}
	}),
	test("运行日志达到 20 MiB 后追加时只保留完整尾部，文件名不变", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const { agent, overlay } = await fixture.config();
		const dir = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "logs");
		const logPath = path.join(dir, "error_omp.log");
		const prefix = "Privacy rotation head discarded";
		const suffix = "Privacy rotation tail retained 龍";
		const error = "Privacy reload diagnostic after reaching limit";
		const base = { timestamp: new Date().toISOString(), level: "error", pid: 100 };
		const line = (message: string) => `${JSON.stringify({ ...base, message })}\n`;
		const head = line(prefix);
		const tail = line(suffix);
		const limit = 20 * 1024 * 1024;
		const middle = line("x".repeat(4000));
		const remaining = limit - Buffer.byteLength(head + tail + line(""));
		const full = Math.floor(remaining / middle.length);
		await Bun.write(logPath, head + middle.repeat(full) + line("x".repeat(remaining % middle.length)) + tail);
		t.equal((await fs.stat(logPath)).size, limit);
		const extension = path.join(t.dir, "rotation-extension.ts");
		await Bun.write(extension, "export default function () {}");
		const ui = await terminal(
			fixture.guardedContext,
			["--model", model, "--config", overlay, "--extension", extension, ...onlyFixtureMcp],
			{
				cols: 130,
				env: fixture.env({ OMP_OFFLINE: "1", OMP_LOG_LEVEL: "error" }),
			},
		);
		await ui.wait(/π-debug[12]/, 7_000);
		const prompt = "Establish the persisted session";
		await submit(ui, prompt);
		await ui.wait(reply, 8_000);
		t.equal((await fs.stat(logPath)).size, limit);
		const registry = path.join(agent, "custom-session-files");
		await fs.writeFile(registry, "blocked", { flag: "wx" });
		async function reload(message: string) {
			await Bun.write(extension, `throw new Error(${JSON.stringify(message)});\nexport default function () {}`);
			await submit(ui, "/reload");
		}
		await reload("registration blocked");
		await ui.wait("部分日志未保存", 7_000);
		await fs.unlink(registry);
		await reload(`${error}: ${credential}`);
		await ui.wait("Reloaded", 7_000);
		await t.wait(async () => (await fs.stat(logPath)).size < limit, "后台收到新错误并真正轮转", 7_000);
		const log = await Bun.file(logPath).text();
		const lines = log.trimEnd().split("\n");
		const first = JSON.parse(lines[0]!);
		const last = JSON.parse(lines.at(-1)!);
		const bytes = Buffer.byteLength(log);
		const retained = 10 * 1024 * 1024;
		t.check(
			bytes >= retained - middle.length * 2 &&
				bytes <= retained + 4096 &&
				!log.includes(prefix) &&
				log.includes(suffix),
			"保留末尾 10 MiB 范围内的完整记录及新错误，保留多字节字符",
			{ bytes, keptTail: log.includes(suffix) },
		);
		t.check(
			typeof first.message === "string" && JSON.stringify(last).includes(error) && !log.includes(credential),
			"轮转不留半行，新增错误也脱敏",
			last,
		);
		t.equal(
			(await fs.readdir(dir)).filter(name => name.startsWith("error_omp")),
			["error_omp.log"],
		);
		const sessionsDir = path.join(agent, "sessions");
		const transcript = (await fs.readdir(sessionsDir, { recursive: true })).find(name => name.endsWith(".jsonl"));
		t.check(transcript, "同一命名档案确有持久聊天记录", transcript);
		const session = path.join(sessionsDir, transcript);
		t.check((await Bun.file(session).text()).includes(prompt), "会话文件属于本例前台进程", transcript);
		t.equal((await fs.stat(logPath)).dev, (await fs.stat(session)).dev);
		await ui.close();
	}),
	test("终端最近日志跨进程、跨级别合并，可以载入旧日志且不混入其他会话或档案", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const { overlay } = await fixture.config();
		const active = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile);
		const today = new Date();
		today.setHours(12, 0, 0, 0);
		const yesterday = new Date(today);
		yesterday.setDate(yesterday.getDate() - 1);
		const olderDay = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
		const earlier = "Privacy primary operation completed";
		const later = "Privacy daemon operation timed out";
		const archived = "Privacy archived warning";
		const foreignSession = "Privacy foreign session only";
		const unknownAcp = "Privacy unbound ACP session";
		const foreignProfile = "Privacy foreign profile only";
		function row(date: Date, level: string, pid: number, message: string, sessionId?: string) {
			return `${JSON.stringify({ timestamp: date.toISOString(), level, pid, message, sessionId })}\n`;
		}
		await Promise.all([
			Bun.write(path.join(active, "logs", "info_omp.log"), row(today, "info", 101, earlier)),
			Bun.write(
				path.join(active, "logs", "error_omp.log"),
				`${JSON.stringify({ timestamp: today.toISOString(), message: unknownAcp, acpSessionId: "opaque" })}\n`,
			),
			Bun.write(
				path.join(active, "logs", "error_daemon.log"),
				row(new Date(today.getTime() + 1), "error", 102, later) +
					row(new Date(today.getTime() + 2), "error", 102, foreignSession, "5eca75f7-ad47-4a6d-8757-724d5a0bf001"),
			),
			Bun.write(
				path.join(t.env.OMP_CONFIG_ROOT, "profiles", "foreign-profile", "logs", "error_daemon.log"),
				row(today, "error", 103, foreignProfile),
			),
			Bun.write(
				path.join(active, "logs-legacy", `omp.${olderDay}.log`),
				row(yesterday, "warn", 104, `${archived}: ${credential}`),
			),
		]);
		const ui = await terminal(
			fixture.guardedContext,
			["--model", model, "--config", overlay, "--no-session", ...onlyFixtureMcp],
			{
				rows: 36,
				cols: 190,
				env: fixture.env({ OMP_OFFLINE: "1", PRIVACY_TEST_TOKEN: credential }),
			},
		);
		await ui.type("/debug logs");
		await ui.wait("/debug logs");
		await ui.keys("enter");
		await ui.wait(/Recent Logs/i, 8_000);
		const recent = await ui.wait(later);
		t.check(
			recent.includes(earlier) && recent.indexOf(earlier) < recent.indexOf(later),
			"跨级别和进程按记录时间合并",
			recent,
		);
		t.check(
			![foreignSession, foreignProfile, archived, unknownAcp].some(message => recent.includes(message)),
			"只展示当日当前档案和会话范围记录",
			recent,
		);
		await ui.keys("ctrl+o");
		const history = await ui.wait(archived);
		t.check(
			!history.includes(credential) && !history.includes(foreignSession) && !history.includes(foreignProfile),
			"查看旧档案时仍脱敏且不跨档案或会话",
			history,
		);
		t.step("生成当日诊断归档，读取真实归档成员");
		await ui.keys("escape");
		await ui.wait(/π-debug[12]/, 5_000);
		await ui.paste("/debug dump");
		await ui.wait("/debug dump", 6_000);
		await ui.keys("enter");
		await ui.wait("Report bundle saved", 8_000);
		const reports = path.join(active, "reports");
		const artifacts = (await fs.readdir(reports)).filter(name => name.endsWith(".tar.gz"));
		t.equal(artifacts.length, 1);
		const members = await new Bun.Archive(await Bun.file(path.join(reports, artifacts[0]!)).bytes()).files();
		const logs = await members.get("logs.txt")?.text();
		t.check(
			logs && logs.includes(earlier) && logs.includes(later) && logs.indexOf(earlier) < logs.indexOf(later),
			"归档日志按时间包含两个来源的当天记录",
			logs,
		);
		t.check(
			![archived, foreignProfile, foreignSession, unknownAcp].some(message => logs.includes(message)),
			"诊断归档不含历史日、其他档案或其他会话的记录",
			logs,
		);
		const env = await members.get("env.json")?.text();
		t.check(env !== undefined && !env.includes(credential), "诊断归档不包含令牌环境变量的合成凭据", {
			hadEnvFile: env !== undefined,
		});
		await ui.close();
		t.equal(fixture.chats, []);
	}),
];
