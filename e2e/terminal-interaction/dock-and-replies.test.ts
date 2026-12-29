import * as path from "node:path";
import { startLocalRelay } from "../../packages/collab-web/scripts/local-relay";
import { installFormatServer } from "../helpers/format-server";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, submit } from "./fixture";

export default [
	test("截断后自动续写只在最终回复显示轮末用时和 Δ", async (t: Context) => {
		const prompt = "Complete the interrupted fixture answer.";
		const release = Promise.withResolvers<void>();
		t.defer(() => release.resolve());
		let continuing = false;
		const agent = await localModel(t, async ({ model, messages }) => {
			if (!messages.some(m => m.role === "user" && modelText(m.content).includes(prompt)))
				return { content: "Side request" };
			if (messages.some(m => m.role === "assistant" && modelText(m.content).includes("First fragment"))) {
				continuing = true;
				await release.promise;
				return { content: "Last fragment." };
			}
			const chunk = {
				id: "truncated",
				object: "chat.completion.chunk",
				model,
				created: 1,
				choices: [{ index: 0, delta: { role: "assistant", content: "First fragment." }, finish_reason: "length" }],
				usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		});
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				display: { toolActivity: "detailed", usage: { enabled: true, items: ["turn.time", "request.delta"] } },
			}),
		);
		const ui = await openEditor(t, ["--no-session", "--no-title", "--max-context", "30k"]);
		await ui.wait("Plain Fixture");
		await submit(ui, prompt);
		await t.wait(() => continuing, "模型收到同一回答的续写请求");
		const partial = await ui.wait("First fragment.");
		t.check(!/Δ\s*\d|this turn/.test(partial), "续写前不提前结算", partial);
		release.resolve();
		await ui.wait("Last fragment.");
		await ui.wait("this turn");
		const screen = await ui.wait(/Δ\s*\d/);
		t.equal(screen.match(/Δ\s*\d/g)?.length, 1);
		t.equal(screen.match(/this turn/g)?.length, 1);
	}),
	test("语言服务批量格式化还原大文件后只显示其余真实改动", async (t: Context) => {
		const line = "const value = 1;\n";
		const original = line + "// unchanged\n".repeat(11_000);
		const file = path.join(t.cwd, "unchanged.curf");
		await Bun.write(file, original);
		const { bootLog, callLog } = await installFormatServer(t, line);
		const agent = await localModel(t, ({ messages }) => {
			if (messages.some(m => m.role === "tool")) return { content: "Format batch done." };
			const edit = invokeTool("format", "edit", {
				path: "unchanged.curf",
				old_string: line.trim(),
				new_string: "const value=1;",
				i: "Change spacing",
			});
			const write = invokeTool("flush", "write", { path: "saved.txt", content: "Real change\n", i: "Save output" });
			return { tool_calls: [...edit.tool_calls, { ...write.tool_calls[0]!, index: 1 }] };
		});
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				edit: { mode: "replace" },
				lsp: { enabled: true, lazy: false, shared: false, formatOnWrite: true, diagnosticsOnWrite: false },
			}),
		);
		const ui = await openEditor(t, ["--no-session", "--no-title"]);
		await ui.wait("Plain Fixture");
		await t.wait(() => Bun.file(bootLog).exists(), "本地语言服务启动");
		await submit(ui, "Format two fixture files.");
		await ui.wait("Format batch done.");
		const uri = await Bun.file(callLog).text();
		t.check(uri.endsWith("/unchanged.curf"), "大文件收到格式化请求", uri);
		t.equal(await Bun.file(file).text(), original);
		await ui.keys("ctrl+o");
		const screen = await ui.wait("Real change");
		t.check(screen.includes("saved.txt · 1/1") && !/Edit:.*unchanged\.curf/.test(screen), "只保留真实写入", screen);
	}),
	test(
		"展开和翻页始终显示命令遗漏的文件记录数",
		async (t: Context) => {
			// The parent checkout ignores .tmp; Eval only tracks eligible workspace files.
			const repository = await t.run(["git", "init", "--quiet", "--template=", "--initial-branch=main"], {
				env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(t.dir, "fixture.gitconfig") },
			});
			t.check(repository.code === 0, "本例在独立可追踪工作区写入文件", repository);
			await localModel(t, ({ messages }) => {
				if (messages.some(m => m.role === "tool")) return { content: "Many files done." };
				return invokeTool("many-files", "eval", {
					language: "js",
					title: "Write fixture files",
					code: "for (let i = 0; i < 35; i++) await write(`item-${i}.txt`, `content ${i}\\n`);",
				});
			});
			const ui = await openEditor(t, ["--no-session", "--no-title"]);
			await ui.wait("Plain Fixture");
			await submit(ui, "Write the isolated fixtures.");
			await ui.wait("Many files done.");
			await ui.wait("已预览 32 项 · 文件记录省略 3 项");
			await ui.keys("ctrl+o");
			await ui.wait(/1\/32 · 文件记录省略 3 项.*Esc/);
			await ui.keys("pagedown");
			await ui.wait(/ · (?:[2-9]|\d{2})\/32 · 文件记录省略 3 项.*Esc/);
		},
		{ trackFileChanges: true },
	),
	test("访客在首段回复前加入，紧凑栏显示主持端仍在等待模型", async (t: Context) => {
		const relay = startLocalRelay();
		t.defer(() => relay.stop());
		const release = Promise.withResolvers<void>();
		t.defer(() => release.resolve());
		let received = false;
		await localModel(t, async () => {
			received = true;
			await release.promise;
			return { content: "Host response complete." };
		});
		const host = await openEditor(t, ["--no-title", "--session-dir", path.join(t.dir, "sessions")]);
		await host.wait("Plain Fixture");
		await submit(host, `/collab view ${relay.url}`);
		const invitation = /join "([^"\s]+)"/;
		const link = (await host.wait(invitation)).match(invitation)?.[1];
		t.check(link, "主持端显示只读协作链接", "未找到链接");
		t.secret(link);
		await submit(host, "Wait for the joining guest.");
		await t.wait(() => received, "主持人请求已发出");
		const guest = await openEditor(t, ["--no-session", "--no-title"]);
		await guest.wait("Plain Fixture");
		await submit(guest, `/join ${link}`);
		await guest.wait("collab guest:2");
		await guest.wait("等待模型响应");
		release.resolve();
		await guest.wait("Host response complete.");
		await guest.wait("已完成");
	}),
];
