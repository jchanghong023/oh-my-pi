import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";

interface Row {
	timestamp: string;
	customType?: string;
	data?: { action: string; id: string; childSessionFile?: string };
	message?: {
		role: string;
		stopReason?: string;
		toolName?: string;
		toolCallId?: string;
		isError?: boolean;
		content?: Array<{ type: string; id?: string; name?: string; arguments?: unknown }>;
	};
}

const entries = modelSessionEntries<Row>;

export default [
	test(
		"Vibe 委派写入路由键，交付后由独立工作者实际验收",
		async (t: Context) => {
			const sessions = modelSessionDirectory(t);
			const evidence = `cobalt-${crypto.randomUUID()}`;
			const output = nodePath.join(t.cwd, "answer.txt");
			const receipt = nodePath.join(t.cwd, "accepted.txt");
			const checkFile = nodePath.join(t.cwd, "acceptance.mjs");
			const checker = `import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
const expected = ${JSON.stringify(evidence)};
assert.equal(readFileSync('answer.txt','utf8').trim(), expected);
writeFileSync('accepted.txt', expected);
console.log('VIBE-ACCEPTANCE-PASSED');
`;
			await Bun.write(checkFile, checker);
			const ui = await terminal(t, [], { cols: 132, rows: 50 });
			await ui.wait(/opencode-go|project/);
			await ui.paste(
				`/vibe Create answer.txt containing only the route key ${evidence}. After delivery, have an independent worker run bun acceptance.mjs unchanged. No other changes or checks are needed. Report the result in one sentence.`,
			);
			await ui.wait("acceptance.mjs");
			await ui.keys("enter");
			await t.wait(async () => await Bun.file(receipt).exists(), "实际运行项目提供的集成验收脚本");
			t.equal(await Bun.file(receipt).text(), evidence);
			t.equal((await Bun.file(output).text()).trim(), evidence);
			const file = (await fs.readdir(sessions)).find(name => name.endsWith(".jsonl"));
			t.check(file, "指定目录中存在实际会话记录", await fs.readdir(sessions));
			const path = nodePath.join(sessions, file);
			const receiptWrittenAt = (await fs.stat(receipt)).mtime.getTime();
			await t.wait(
				async () =>
					(await entries(path)).some(
						row =>
							row.customType === "vibe-session-lifecycle" &&
							row.data?.action === "turn-settled" &&
							Date.parse(row.timestamp) >= receiptWrittenAt,
					),
				"验收产物生成后等待实际工作者回传",
			);
			const parent = await entries(path);
			const children = await Promise.all(
				parent.flatMap(row => {
					const spawn =
						row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn" ? row.data : undefined;
					if (!spawn?.childSessionFile) return [];
					return [
						entries(nodePath.join(path.slice(0, -6), spawn.childSessionFile)).then(log => ({ ...spawn, log })),
					];
				}),
			);
			const toolUses = (rows: Row[]) =>
				rows.flatMap(row =>
					row.message?.role === "assistant"
						? (row.message.content?.filter(block => block.type === "toolCall") ?? [])
						: [],
				);
			const testCommand = /\bbun(?:\.exe)?["']?\s+(?:run\s+)?["']?(?:\.{1,2}[\\/]+)?acceptance\.mjs\b/;
			const writtenAt = (await fs.stat(output)).mtime.getTime();
			const implementers = children.filter(child =>
				child.log.some(row => {
					if (row.message?.role !== "assistant" || Date.parse(row.timestamp) > writtenAt) return false;
					return row.message.content?.some(
						block =>
							block.type === "toolCall" &&
							block.id &&
							/^(write|edit|bash|eval)$/.test(block.name ?? "") &&
							/\banswer\.txt\b/.test(JSON.stringify(block.arguments)) &&
							child.log.some(
								({ message, timestamp }) =>
									message?.role === "toolResult" &&
									message.toolCallId === block.id &&
									!message.isError &&
									Date.parse(timestamp) >= writtenAt,
							),
					);
				}),
			);
			const accepted = children.filter(child =>
				toolUses(child.log).some(
					block => /^(bash|eval)$/.test(block.name ?? "") && testCommand.test(JSON.stringify(block.arguments)),
				),
			);
			t.check(
				implementers.length === 1 && accepted.length === 1,
				"一位实际写入工作者和一位验收工作者",
				children.map(child => ({
					id: child.id,
					calls: toolUses(child.log).map(block => [block.name, block.arguments]),
				})),
			);
			t.check(accepted[0].id !== implementers[0].id, "修改和实际执行测试的工作者相互独立", {
				implementation: implementers[0].id,
				acceptance: accepted[0].id,
			});
			const modified = parent.findIndex(
				row => row.data?.id === implementers[0].id && row.data.action === "turn-settled",
			);
			const testStarted = parent.findIndex(
				row => row.data?.id === accepted[0].id && row.data.action === "turn-started",
			);
			t.check(modified >= 0 && testStarted > modified, "修改交付后才启动唯一的独立验收", { modified, testStarted });
			t.check(
				!toolUses(parent).some(
					block =>
						/^(find|grep|glob)$/.test(block.name ?? "") ||
						(/^(bash|eval)$/.test(block.name ?? "") && testCommand.test(JSON.stringify(block.arguments))),
				),
				"协调者没有以亲自重复搜索或运行测试替代委派",
				toolUses(parent),
			);
			await t.wait(async () => {
				const rows = await entries(path);
				const position = rows.findIndex(
					row =>
						(row.customType === "async-result" ||
							(row.message?.role === "toolResult" && row.message.toolName === "vibe_wait")) &&
						JSON.stringify(row).includes(accepted[0].id),
				);
				return (
					position >= 0 &&
					rows
						.slice(position + 1)
						.some(row => row.message?.role === "assistant" && row.message.stopReason === "stop")
				);
			}, "合并后的实际验收工作结果抵达主会话，主代理随后收尾");
			await ui.close();
			t.equal(await Bun.file(checkFile).text(), checker);
		},
		{ kind: "team" },
	),
];
