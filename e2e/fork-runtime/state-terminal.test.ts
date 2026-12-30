import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { submit, type Terminal, terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { runtimeProvider, startDaemon } from "./state-provider";

async function quit(t: Context, ui: Terminal) {
	await submit(ui, "/quit");
	let exit: unknown;
	try {
		await ui.wait("E2E-interactive-exit-sentinel-that-is-never-printed", 5000);
	} catch (error) {
		exit = error;
	}
	t.check(
		exit instanceof Error && exit.message.includes("OMP 终端进程已退出（退出码 0）"),
		"/quit 正常退出真实终端进程",
		String(exit),
	);
	await ui.close();
}

export default [
	test("两个终端没有内置重启命令，正常退出后仍能恢复本终端记录", async (t: Context) => {
		const fixture = await runtimeProvider(
			t,
			chat => {
				const text = chat.messages.filter(message => message.role === "user").at(-1)?.content;
				const request = JSON.stringify(text) ?? "";
				if (request.includes("Describe the project structure")) return "First terminal wrote this answer";
				return "Auxiliary runtime fixture";
			},
			{ task: { crossInstance: false }, spelling: { autocomplete: "ngram" } },
		);
		await startDaemon(t, fixture.env);
		const id = randomUUID();
		const history = path.join(t.dir, "terminal-history");
		await fs.mkdir(history);
		const first = await terminal(t, [...fixture.args, "--session-id", id, "--session-dir", history], {
			env: fixture.env,
			cols: 150,
		});
		const second = await terminal(t, [...fixture.args, "--no-session"], { env: { OMP_OFFLINE: "0" }, cols: 150 });
		await Promise.all([first.wait("Runtime Fixture"), second.wait("Runtime Fixture")]);
		t.step("两个终端共用后台，普通词语仍能补全，/restart 不作为补全候选");
		await first.type("/resta");
		const typed = await first.wait("/resta");
		t.check(!typed.includes("/restart"), "原重启命令不出现在交互补全中", typed);
		await first.keys("ctrl+u");
		await second.type("please check t");
		await second.wait("please check t");
		await second.type("h");
		await second.wait(/please check th[a-z]+/i);
		await second.keys("right");
		await second.type("!");
		await second.wait(/please check th[a-z]+!/i);
		await second.keys("ctrl+u");
		await second.type("Explain the package scripts");
		const other = await second.wait("Explain the package scripts");
		t.check(!other.includes("/resta"), "另一终端仅显示自身草稿", other);
		await submit(first, "Describe the project structure");
		const firstAnswer = await first.wait("First terminal wrote this answer");
		t.check(!firstAnswer.includes("Explain the package scripts"), "两终端都能独立输入且无串话", firstAnswer);
		t.step("等终端完成会话持久化后，使用正常退出命令");
		const sessionFiles = new Bun.Glob(`**/*_${id}.jsonl`);
		let sessionFile = "";
		await t.wait(async () => {
			for await (const file of sessionFiles.scan({ cwd: history, absolute: true })) {
				const transcript = await Bun.file(file).text();
				if (
					transcript.includes("Describe the project structure") &&
					transcript.includes("First terminal wrote this answer")
				) {
					sessionFile = file;
					return true;
				}
			}
			return false;
		}, "本次终端会话已落盘并包含用户消息和真实产品接收的回复");
		await quit(t, first);
		const resumed = await terminal(t, [...fixture.args, "--session-dir", history, "--resume", sessionFile], {
			env: fixture.env,
			cols: 150,
		});
		const restored = await resumed.wait("First terminal wrote this answer");
		t.check(
			restored.includes("Describe the project structure") && !restored.includes("Explain the package scripts"),
			"恢复原终端已保存的用户消息及回复",
			restored,
		);
		const chatUsers = fixture.chats.flatMap(chat => chat.messages.filter(message => message.role === "user"));
		t.check(
			!JSON.stringify(chatUsers).includes("Explain the package scripts"),
			"未提交的另一终端草稿没有被转发",
			chatUsers,
		);
		await quit(t, resumed);
		await second.keys("ctrl+u");
		await quit(t, second);
	}),
	test("临时调整子代理并发数后恢复默认值", async (t: Context) => {
		const fixture = await runtimeProvider(t, () => "Unexpected model request");
		const ui = await terminal(t, [...fixture.args, "--no-session"], { env: fixture.env, cols: 150 });
		await ui.wait("Runtime Fixture");
		await submit(ui, "/maxconcurrency 4");
		await ui.wait("Max concurrent tasks: 4");
		await submit(ui, "/maxconcurrency reset");
		await ui.wait("Max concurrent tasks: 32");
		await quit(t, ui);
	}),
];
