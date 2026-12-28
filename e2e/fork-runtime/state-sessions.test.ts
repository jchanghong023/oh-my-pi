import { randomUUID } from "node:crypto";
import * as path from "node:path";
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
	test("无 daemon 时草稿租约仅本地可见，daemon 启动后跨配置档阻止重复 ID", async (t: Context) => {
		const id = randomUUID();
		const unused = randomUUID();
		const fixture = await runtimeProvider(t, () => "Unexpected model request", { task: { crossInstance: false } });
		await fixture.configure("work");
		await fixture.configure("personal");
		const env = { ...fixture.env, ...productDaemonEnv };
		const holder = await rpc(t, ["--profile", "work", "--session-id", id, ...fixture.args], { env });
		const owner = stateData(t, await holder.send({ type: "get_state" }));
		t.equal(owner.sessionId, id);
		t.check(!owner.sessionFile || !(await Bun.file(owner.sessionFile).exists()), "占用租约的草稿尚无会话文件", owner);
		t.step("没有 daemon 时本进程观察到租约，其他进程没有跨进程锁");
		const local = await holder.send({ type: "get_session_lease", sessionIds: [id, unused] });
		t.equal(local.success, true);
		t.equal(local.data, { held: [id], unknown: [] });
		t.equal(await lease(t, "personal", [id, unused]), { held: [], unknown: [] });
		await startDaemon(t, { ...fixture.env, ...productDaemonEnv });
		t.defer(() => holder.close());
		t.step("daemon 启动后观察原草稿自动登记，不需要通过消息触发");
		await t.wait(
			async () => (await lease(t, "personal", [id, unused])).held.includes(id),
			"另一配置档能看到草稿补登记的租约",
		);
		t.step("同根 personal 显式占用相同 ID 被拒，并且不影响 work");
		const denied = await t.cli(["--profile", "personal", "--session-id", id, "--mode", "rpc", ...fixture.args], {
			env,
		});
		t.check(
			denied.code === 1 && denied.stdout === "" && denied.stderr.includes(`Session id ${id} is already in use.`),
			"冲突启动退出 1 且说明具体会话 ID 已占用",
			denied,
		);
		t.equal(await lease(t, "personal", [id]), { held: [id], unknown: [] });
		await holder.close();
		t.equal(await lease(t, "personal", [id]), { held: [], unknown: [] });
		t.equal(fixture.chats.length, 0);
	}),
	test("更换配置根时，另一配置根可独立占用相同会话 ID", async t => {
		const id = randomUUID();
		const fixture = await runtimeProvider(t, () => "Unexpected model request");
		await startDaemon(t, { ...fixture.env, ...productDaemonEnv });
		const env = { ...fixture.env, ...productDaemonEnv };
		const holder = await rpc(t, ["--session-id", id, ...fixture.args], { env });
		t.equal(stateData(t, await holder.send({ type: "get_state" })).sessionId, id);
		t.equal(await lease(t, t.profile, [id]), { held: [id], unknown: [] });
		t.step("只换 OMP_CONFIG_ROOT，保持同一隔离 HOME，不显式改变 daemon 路径");
		const independent = { ...env, OMP_CONFIG_ROOT: path.join(t.dir, "independent-config") };
		await fixture.configure(t.profile, independent.OMP_CONFIG_ROOT);
		t.equal(await lease(t, t.profile, [id], independent), { held: [], unknown: [] });
		const other = await rpc(t, ["--session-id", id, ...fixture.args], { env: independent });
		t.equal(stateData(t, await other.send({ type: "get_state" })).sessionId, id);
		await other.close();
		await holder.close();
		t.equal(fixture.chats.length, 0);
	}),
	test("恢复正被另一进程持有的会话时另存，原会话的写入不会串入", async (t: Context) => {
		const fixture = await runtimeProvider(t, () => "Saved lease fixture");
		await startDaemon(t, { ...fixture.env, ...productDaemonEnv });
		const env = { ...fixture.env, ...productDaemonEnv };
		const first = await rpc(t, fixture.args, { env });
		await sendPrompt(t, first, "lease-original", "LEASE-ORIGINAL");
		const owner = stateData(t, await first.send({ type: "get_state" }));
		t.check(
			typeof owner.sessionFile === "string" && (await Bun.file(owner.sessionFile).exists()),
			"原会话已经物化到磁盘",
			owner,
		);
		t.equal(await lease(t, t.profile, [owner.sessionId]), { held: [owner.sessionId], unknown: [] });
		const second = await rpc(t, [...fixture.args, "--resume", owner.sessionFile], { env });
		await sendPrompt(t, second, "lease-competitor", "LEASE-COMPETITOR");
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
			originalText.includes("LEASE-ORIGINAL") && !originalText.includes("LEASE-COMPETITOR"),
			"原日志不混入竞争者记录",
			originalText,
		);
		t.check(competitorText.includes("LEASE-COMPETITOR"), "竞争者日志保留自身记录", competitorText);
	}),
	test("写入租约的 daemon 退出时，报告存储错误且不无锁改写会话", async (t: Context) => {
		const fixture = await runtimeProvider(t, () => "Saved before daemon disconnect");
		const stop = await startDaemon(t, { ...fixture.env, ...productDaemonEnv });
		const client = await rpc(t, fixture.args, { env: { ...fixture.env, ...productDaemonEnv } });
		await sendPrompt(t, client, "lease-before-loss", "E2E-TEXT-BEFORE-LEASE-LOSS");
		const owner = stateData(t, await client.send({ type: "get_state" }));
		t.check(typeof owner.sessionFile === "string", "会话写入已有持久文件", owner);
		const file = Bun.file(owner.sessionFile);
		t.equal(await lease(t, t.profile, [owner.sessionId]), { held: [owner.sessionId], unknown: [] });
		const before = await file.text();
		t.step("停止本例自己的 daemon，尝试写入会话标题");
		await stop();
		const attempt = await client.send({ type: "set_session_name", name: "E2E-FENCED-RENAME" });
		const notices = client.events.filter(
			event => event.type === "notice" && event.source === "session-persistence" && event.level === "error",
		);
		const messages = notices.map(event => event.message).concat(attempt.error);
		t.check(
			messages.some(
				message =>
					typeof message === "string" && /lease daemon connection was lost|writes are paused/i.test(message),
			),
			"用户收到会话租约断连的写入失败",
			{ attempt, notices },
		);
		t.equal(await file.text(), before);
	}),
];
