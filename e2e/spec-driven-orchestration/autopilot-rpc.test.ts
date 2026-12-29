import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { type Chat, provider, reply, text, tools } from "../fast-exploration/provider";

export default [
	test("RPC 界面打开真正保存的 active 无人值守目标后关闭 ask；离开该会话恢复", async (t: Context) => {
		const id = crypto.randomUUID();
		const sessions = nodePath.join(t.dir, "sessions");
		const requests: Chat[] = [];
		const fixture = await provider(
			t,
			chat => {
				requests.push(chat);
				return reply("RPC-ASK-PROBE");
			},
			{ goal: { continuationModes: ["rpc"] } },
		);
		const ui = await terminal(t, [...fixture.args, "--session-id", id, "--session-dir", sessions], {
			env: fixture.env,
		});
		await ui.wait(/⬢ fixture/);
		await ui.type("/goal-autopilot Preserve this active fixture across hosts");
		await ui.keys("enter");
		await ui.wait("RPC-ASK-PROBE");
		const original = (await fs.readdir(sessions)).find(file => file.endsWith(`_${id}.jsonl`));
		t.check(original, "终端在正常运行中已持久化本会话", await fs.readdir(sessions));
		// Save exactly the running session. Closing a live terminal may pause the original goal.
		const snapshot = nodePath.join(t.dir, "active-snapshot.jsonl");
		await fs.copyFile(nodePath.join(sessions, original), snapshot);
		await ui.close();
		const client = await rpc(t, [...fixture.args, "--mode", "rpc-ui", "--session-dir", sessions], {
			env: fixture.env,
		});
		const dialog = await client.send({ type: "set_ask_dialog", enabled: true });
		t.check(dialog.success, "RPC 客户端启用提问对话，因而不是宿主默认屏蔽", dialog);
		const beforeSwitch = requests.length;
		const opened = await client.send({ type: "switch_session", sessionPath: snapshot });
		t.check(opened.success, "RPC 远程界面从新会话切入其保存的目标", opened);
		const active = await client.send({ type: "goal", op: "get" });
		t.check(
			active.success &&
				JSON.stringify(active.data).includes("Preserve this active fixture across hosts") &&
				JSON.stringify(active.data).includes('"status":"active"'),
			"RPC 恢复了同一持久化的活跃目标",
			active,
		);
		async function probe(message: string, expected: boolean) {
			const submission = await client.send({ type: "prompt", message });
			t.check(submission.success, "公开 RPC 接受探针", submission);
			await t.wait(
				() =>
					requests.some(chat => chat.messages.some(item => item.role === "user" && text(item).endsWith(message))),
				"探针已经从真实 RPC 主进程到达模型边界",
			);
			const request = requests.find(chat =>
				chat.messages.some(item => item.role === "user" && text(item).endsWith(message)),
			)!;
			t.equal(tools(request).includes("ask"), expected);
		}
		await t.wait(() => requests.length > beforeSwitch, "RPC 自动续跑到达模型边界");
		const continuation = requests[beforeSwitch].messages.findLast(item => text(item).includes("无人值守执行"));
		t.equal(continuation?.role, "user");
		t.equal(tools(requests[beforeSwitch]).includes("ask"), false);
		await t.wait(() => client.events.some(event => event.type === "session_settled"), "自动续跑结束");
		const eventOffset = client.events.length;
		await probe("Probe the persisted unattended session", false);
		await t.wait(
			() => client.events.slice(eventOffset).some(event => event.type === "session_settled"),
			"已保存目标的手工探针执行完毕",
		);
		const paused = await client.send({ type: "goal", op: "pause" });
		t.check(paused.success, "暂停已恢复的目标", paused);
		await t.wait(async () => (await Bun.file(snapshot).text()).includes('"goal_paused"'), "暂停状态已经保存");
		const copy = nodePath.join(t.dir, "paused-copy.jsonl");
		await fs.copyFile(snapshot, copy);
		const switched = await client.send({ type: "switch_session", sessionPath: copy });
		t.check(switched.success, "打开同编号副本", switched);
		const restored = await client.send({ type: "goal", op: "get" });
		t.check(
			restored.success &&
				JSON.stringify(restored.data).includes("Preserve this active fixture across hosts") &&
				JSON.stringify(restored.data).includes('"status":"paused"'),
			"副本仍保留暂停的原目标",
			restored,
		);
		const changed = await client.send({ type: "new_session" });
		t.check(changed.success, "RPC 切换到没有目标的新会话", changed);
		await probe("Probe the fresh session", true);
	}),
];
