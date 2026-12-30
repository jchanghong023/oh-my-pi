import { rpc } from "../helpers/rpc";
import { test, type Context } from "../helpers/suite";
import { runtimeProvider, sendPrompt, startDaemon } from "./state-provider";

// This file tests the product's default daemon selection, not the runner's override.
const productDaemonEnv = { OMP_DAEMON_DEFAULT_DIR: "", OMP_DAEMON_DIR: "" };

function stateData(t: Context, state: Record<string, unknown>) {
	const data = state.data;
	t.check(
		state.success === true &&
			typeof data === "object" &&
			data !== null &&
			"sessionId" in data &&
			typeof data.sessionId === "string",
		"RPC 状态包含会话 ID",
		state,
	);
	const sessionFile = "sessionFile" in data && typeof data.sessionFile === "string" ? data.sessionFile : undefined;
	return { sessionId: data.sessionId, sessionFile };
}

async function lease(t: Context, profile: string, ids: string[], env?: Record<string, string>) {
	const result = await t.cli(["--profile", profile, "session", "lease", "--json", "--", ...ids], {
		env: { ...env, ...productDaemonEnv },
	});
	t.check(result.code === 0, "独立 CLI 进程成功查询会话租约", result);
	return JSON.parse(result.stdout) as { held: string[]; unknown: string[] };
}

export default [
	test("恢复正被另一进程持有的会话时另存，原会话的写入不会串入", async (t: Context) => {
		const fixture = await runtimeProvider(t, () => "Saved lease fixture");
		await startDaemon(t, { ...fixture.env, ...productDaemonEnv });
		const env = { ...fixture.env, ...productDaemonEnv };
		const first = await rpc(t, fixture.args, { env });
		await sendPrompt(t, first, "lease-original", "Summarize this project");
		const owner = stateData(t, await first.send({ type: "get_state" }));
		t.check(
			typeof owner.sessionFile === "string" && (await Bun.file(owner.sessionFile).exists()),
			"原会话已经物化到磁盘",
			owner,
		);
		t.equal(await lease(t, t.profile, [owner.sessionId]), { held: [owner.sessionId], unknown: [] });
		const second = await rpc(t, [...fixture.args, "--resume", owner.sessionFile], { env });
		await sendPrompt(t, second, "lease-competitor", "List the main dependencies");
		const competitor = stateData(t, await second.send({ type: "get_state" }));
		t.check(
			typeof competitor.sessionFile === "string" &&
				competitor.sessionFile !== owner.sessionFile &&
				competitor.sessionId !== owner.sessionId,
			"竞争者改用新的 ID 和会话文件",
			competitor,
		);
		await second.close();
		await first.close();
		const originalText = await Bun.file(owner.sessionFile).text();
		const competitorText = await Bun.file(competitor.sessionFile).text();
		t.check(
			originalText.includes("Summarize this project") && !originalText.includes("List the main dependencies"),
			"原日志不混入竞争者记录",
			originalText,
		);
		t.check(competitorText.includes("List the main dependencies"), "竞争者日志保留自身记录", competitorText);
	}),
];
