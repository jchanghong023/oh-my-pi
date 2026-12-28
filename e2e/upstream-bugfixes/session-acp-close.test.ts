import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { acp } from "./session-acp";
import { seedSession } from "./session-sdk";

export default [
	test("ACP 关闭只删除本连接创建的空占位，不删除加载或恢复的 Team 会话", async (t: Context) => {
		const saved = await seedSession(t, "");
		const entries = async () =>
			(await Bun.file(saved.file).text())
				.trimEnd()
				.split("\n")
				.map(line => JSON.parse(line));
		const mode = (await entries()).find(entry => entry.type === "mode_change");
		t.check(mode?.data?.workModeId === "team", "准备的是明确保存了 Team 模式的会话", mode);
		const { client } = await acp(t);
		const project = { cwd: t.cwd, mcpServers: [] };
		const location = { ...project, sessionId: saved.id };
		const { sessionId: stub } = await client.newSession(project);
		const sessions = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "sessions");
		const [stubFile] = await Array.fromAsync(
			new Bun.Glob(`**/*${stub}*.jsonl`).scan({ cwd: sessions, absolute: true }),
		);
		t.check(stubFile, "ACP 新会话在关闭前有真实的占位日志", stubFile);
		await client.closeSession({ sessionId: stub });
		t.equal(await Bun.file(stubFile).exists(), false);

		for (const method of ["loadSession", "resumeSession"] as const) {
			t.step(`${method} 后显式关闭，并检查保存的 Team 会话仍能列出`);
			await client[method](location);
			await client.closeSession({ sessionId: saved.id });
			const listed = await client.listSessions({ cwd: t.cwd });
			t.equal(
				listed.sessions.map(session => session.sessionId),
				[saved.id],
			);
			const transcript = await entries();
			t.equal(
				transcript.findLast(entry => entry.type === "mode_change"),
				mode,
			);
			t.equal(
				transcript.filter(entry => entry.type === "message"),
				[],
			);
		}
		await client.loadSession(location);
		await client.closeSession({ sessionId: saved.id });
	}),
	test("ACP 扩展切换到已保存的 Team 会话后，关闭原协议句柄不会删除目标", async (t: Context) => {
		const saved = await seedSession(t, "");
		const extension = path.join(t.dir, "switch-session.ts");
		const marker = path.join(t.dir, "switched");
		await Bun.write(
			extension,
			`
export default function (pi) {
	pi.registerCommand("fixture-switch", {
		description: "Open the fixture's saved conversation",
		handler: async (_args, ctx) => {
			const { cancelled } = await ctx.switchSession(${JSON.stringify(saved.file)});
			if (!cancelled) await Bun.write(${JSON.stringify(marker)}, "switched");
		}
	});
}`,
		);
		const { client } = await acp(t, ["--extension", extension]);
		const project = { cwd: t.cwd, mcpServers: [] };
		const handle = await client.newSession(project);
		const result = await client.prompt({
			sessionId: handle.sessionId,
			prompt: [{ type: "text", text: "/fixture-switch" }],
		});
		t.equal(result.stopReason, "end_turn");
		t.equal(await Bun.file(marker).text(), "switched");
		await client.closeSession({ sessionId: handle.sessionId });
		const listed = await client.listSessions({ cwd: t.cwd });
		t.equal(
			listed.sessions.map(session => session.sessionId),
			[saved.id],
		);
		await client.loadSession({ ...project, sessionId: saved.id });
		await client.closeSession({ sessionId: saved.id });
		const journal = await Bun.file(saved.file).text();
		t.check(journal.includes('"workModeId":"team"'), "原会话标头下仍保存 Team 工作模式", journal);
	}),
];
