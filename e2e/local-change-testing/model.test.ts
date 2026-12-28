import * as fs from "node:fs/promises";
import * as path from "node:path";
import { freeModel, modelBlocked, modelSessionDirectory } from "../helpers/model";
import { test, type Context } from "../helpers/suite";

type JournalEntry = {
	type: string;
	forkTrigger?: string;
	parentSession?: string;
	cwd?: string;
	model?: string;
	resolvedModelIsFallback?: boolean;
	message?: {
		role?: string;
		provider?: string;
		model?: string;
		toolName?: string;
		toolCallId?: string;
		isError?: boolean;
		stopReason?: string;
		errorMessage?: string;
		content?: string | Array<{ type: string; id?: string; name?: string; arguments?: { path?: string } }>;
	};
};

export default [
	test(
		"免费模型真实委派子代理创建指定文件，主子会话不切换模型",
		async (t: Context) => {
			const filename = "delegated-result.txt";
			const content = "delegation-e2e-ok";
			const destination = path.join(t.cwd, filename);
			t.equal(await Bun.file(destination).exists(), false);
			t.step("从真实 CLI 发出委派请求");
			const result = await t.cli([
				"--mode",
				"json",
				"--tools",
				"task,wait",
				"--print",
				`请通过 task 委派一个默认子代理，在当前项目用 write 创建 ${filename}，完整文件内容为 ${content}（无换行）。请等待该子代理完成，不自己创建文件，不做其他操作。`,
			]);
			t.equal(result.code, 0);

			t.step("通过独立会话记录核实任务派工、子代理写入与模型路由");
			const cwd = modelSessionDirectory(t);
			const journals = await Promise.all(
				Array.from(new Bun.Glob("**/*.jsonl").scanSync({ cwd, absolute: true }), async file => ({
					file,
					entries: (await fs.readFile(file, "utf8"))
						.trim()
						.split(/\r?\n/)
						.filter(Boolean)
						.map(line => JSON.parse(line) as JournalEntry),
				})),
			);
			const main = journals.find(journal =>
				journal.entries.some(
					entry =>
						entry.type === "session" &&
						!entry.parentSession &&
						entry.cwd &&
						path.normalize(entry.cwd) === path.normalize(t.cwd),
				),
			);
			t.check(
				main,
				"实际 CLI 在临时项目启动可持久化主会话",
				journals.map(journal => path.basename(journal.file)),
			);
			const children = journals.filter(journal =>
				journal.entries.some(
					entry =>
						entry.type === "session" &&
						entry.forkTrigger === "task" &&
						entry.parentSession &&
						path.normalize(entry.parentSession) === path.normalize(main.file),
				),
			);
			for (const child of children) {
				if (
					!child.entries.some(({ message }) => message?.role === "assistant" && message.stopReason === "stop") &&
					child.entries.some(
						({ message }) =>
							message?.stopReason === "error" && modelBlocked(JSON.stringify({ type: "message_end", message })),
					)
				) {
					t.block("受委派子代理没有可用的 OpenCode Go 免费候选或凭据");
				}
			}
			t.check(
				main.entries.some(
					entry =>
						entry.message?.role === "toolResult" && entry.message.toolName === "task" && !entry.message.isError,
				),
				"主会话成功调用 task",
				main.entries.filter(entry => entry.message?.role === "toolResult").map(entry => entry.message?.toolName),
			);
			const writers = children.filter(({ entries }) => {
				const writes = new Set(
					entries.flatMap(({ message }) =>
						message?.role === "assistant" && Array.isArray(message.content)
							? message.content.flatMap(part => {
									const target = part.arguments?.path;
									return part.type === "toolCall" &&
										part.name === "write" &&
										part.id &&
										typeof target === "string" &&
										path.resolve(t.cwd, target) === destination
										? [part.id]
										: [];
								})
							: [],
					),
				);
				return entries.some(
					({ message }) =>
						message?.role === "toolResult" &&
						message.toolName === "write" &&
						message.toolCallId &&
						writes.has(message.toolCallId) &&
						!message.isError,
				);
			});
			t.check(
				writers.length > 0,
				"主会话派出的子会话实际成功调用 write",
				journals.map(journal => path.basename(journal.file)),
			);
			t.check(await Bun.file(destination).exists(), "指定文件存在于本例项目", filename);
			t.equal(await fs.readFile(destination, "utf8"), content);

			// Session directories also contain non-conversation journals (e.g. changes.jsonl).
			const routes = journals
				.filter(({ entries }) => entries.some(entry => entry.type === "session"))
				.map(({ file, entries }) => ({
					file: path.basename(file),
					selections: entries
						.filter(entry => entry.type === "model_change")
						.map(({ model, resolvedModelIsFallback }) => ({ model, resolvedModelIsFallback })),
					responses: entries.flatMap(({ message }) =>
						message?.role === "assistant"
							? [{ provider: message.provider, model: message.model, stopReason: message.stopReason }]
							: [],
					),
				}));
			t.capture("模型路由", JSON.stringify(routes));
			for (const { file, selections, responses } of routes) {
				t.check(
					selections.length > 0 &&
						selections.every(
							selection => selection.model === freeModel && selection.resolvedModelIsFallback !== true,
						),
					`${file} 选用 ${freeModel}，没有切至备用模型`,
					selections,
				);
				t.check(
					responses.some(response => response.stopReason === "stop" || response.stopReason === "toolUse") &&
						responses.every(response => response.provider === "opencode-go"),
					`${file} 确有 OpenCode Go 模型响应，无其他提供商响应`,
					responses,
				);
			}
		},
		{ kind: "model" },
	),
];
