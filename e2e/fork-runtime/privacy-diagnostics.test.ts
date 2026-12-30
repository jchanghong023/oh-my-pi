import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { credential, model, onlyFixtureMcp, privacyFixture } from "./privacy-fixture";

export default [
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
