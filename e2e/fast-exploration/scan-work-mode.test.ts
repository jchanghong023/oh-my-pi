import * as nodePath from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, type Chat, provider, reply, text, tools } from "./provider";

export default ["requirements", "team"].map(mode =>
	test(
		mode === "requirements"
			? "Requirements 通过内置 scan 收到真实只读查证结果"
			: "Team 不允许新派 scan，原有 scout 能交付证据",
		async (t: Context) => {
			const value = "isolated-route-6138";
			const report = `SCOUT-REPORT: ${value}`;
			const parents: Chat[] = [];
			const workers: Chat[] = [];
			await Bun.write(nodePath.join(t.cwd, "route.txt"), value);
			const fixture = await provider(t, chat => {
				if (tools(chat).includes("vibe_spawn")) {
					parents.push(chat);
					if (parents.length === 1 || (parents.length === 2 && mode === "team")) {
						const cli = parents.length === 1 ? "scan" : "scout";
						return reply("", [
							call(`spawn-${cli}`, "vibe_spawn", {
								name: `mode-${cli}`,
								cli,
								prompt: "Read the provided route.txt and report the route value.",
							}),
						]);
					}
					if (parents.length === (mode === "team" ? 3 : 2)) {
						return reply("", [
							call("wait-worker", "vibe_wait", {
								sessions: [`mode-${mode === "team" ? "scout" : "scan"}`],
								timeout: 8,
							}),
						]);
					}
					return reply("WORK-MODE-PARENT-FINISHED");
				}
				workers.push(chat);
				if (chat.messages.some(message => message.role === "tool" && text(message).includes(value)))
					return reply(report);
				return reply("", [call("read-route", "read", { path: "route.txt" })]);
			});
			const ui = await terminal(t, fixture.args, { env: fixture.env, rows: 50 });
			await ui.wait(/⬢ fixture/);
			await ui.type(`/${mode} Investigate the route fixture`);
			await ui.keys("enter");
			await ui.wait("WORK-MODE-PARENT-FINISHED");
			const spawn = parents.flatMap(chat => chat.messages).find(message => message.tool_call_id === "spawn-scan");
			t.check(
				spawn &&
					(mode === "team"
						? /must be|not allowed|invalid|expected/i.test(text(spawn))
						: /Spawned scan session/i.test(text(spawn))),
				"真实派工按工作模式接受或拒绝 scan",
				spawn,
			);
			if (mode === "team") {
				const original = parents
					.flatMap(chat => chat.messages)
					.find(message => message.tool_call_id === "spawn-scout");
				t.check(
					original && /Spawned scout session/i.test(text(original)),
					"拒绝 scan 未替换原 Team scout",
					original,
				);
			}
			t.equal(workers.length, 2);
			t.check(
				workers.every(chat => tools(chat).includes("read") && !tools(chat).includes("write")),
				"工作者的实际模型工具清单只读",
				workers.map(tools),
			);
			t.check(
				parents.some(chat =>
					chat.messages.some(message => message.role === "tool" && text(message).includes(report)),
				),
				"在原有 Vibe 等待通道交付真实文件读取结果",
				parents.flatMap(chat => chat.messages.filter(message => message.role === "tool").map(text)),
			);
			t.equal(await Bun.file(nodePath.join(t.cwd, "route.txt")).text(), value);
		},
	),
);
