import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";

interface Entry {
	type: string;
	customType?: string;
	data?: { action: string; id: string; cli: string; childSessionFile?: string };
	message?: {
		role: string;
		stopReason?: string;
		toolName?: string;
		content?: Array<{ type: string; name?: string; text?: string; arguments?: unknown }> | string;
	};
}

const transcript = modelSessionEntries<Entry>;

function invoked(entries: Entry[], names: RegExp, pattern: RegExp): Entry[] {
	return entries.filter(
		({ message }) =>
			message?.role === "assistant" &&
			Array.isArray(message.content) &&
			message.content.some(
				block =>
					block.type === "toolCall" &&
					names.test(block.name ?? "") &&
					pattern.test(JSON.stringify(block.arguments)),
			),
	);
}

export default [
	test(
		"Team 并行派工、按会话上限串行修改两个模块，定向审查金额解析并独立验收",
		async (t: Context) => {
			const sessions = modelSessionDirectory(t);
			const receipt = crypto.randomUUID();
			const receiptPath = nodePath.join(t.cwd, "acceptance-receipt.txt");
			await Bun.write(nodePath.join(t.cwd, "incoming.mjs"), "export const parseIncoming = input => input;\n");
			await Bun.write(
				nodePath.join(t.cwd, "outgoing.mjs"),
				"export const formatOutgoing = input => String(input);\n",
			);
			const checkFile = nodePath.join(t.cwd, "acceptance.mjs");
			const checker = `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { parseIncoming } from './incoming.mjs';
import { formatOutgoing } from './outgoing.mjs';
assert.equal(parseIncoming('USD 42'), 42);
assert.equal(parseIncoming('7'), 7);
assert.equal(formatOutgoing(42), "forty-two");
assert.equal(formatOutgoing(7), '7');
writeFileSync('acceptance-receipt.txt', ${JSON.stringify(receipt)});
console.log('ACCEPTANCE-PASSED');
`;
			await Bun.write(checkFile, checker);
			const task =
				"In parallel, update parseIncoming in incoming.mjs to parse decimal strings with an optional 'USD ' prefix, and formatOutgoing in outgoing.mjs to return 'forty-two' for 42 and String(input) otherwise. Review only the legacy USD contract risk. Have an independent worker run bun acceptance.mjs unchanged. Keep reports brief.";
			const ui = await terminal(t, [], { cols: 130, rows: 50 });
			await ui.wait(/opencode-go|project/);
			await ui.type("/maxconcurrency 1");
			await ui.keys("enter");
			await ui.wait(/Max concurrent tasks: 1\b/);
			await ui.paste(`/team ${task} Use file editing tools for changes and reserve shell execution for acceptance.`);
			await ui.wait("acceptance.mjs", 8_000);
			await ui.keys("enter");
			await t.wait(async () => await Bun.file(receiptPath).exists(), "实际执行项目验收脚本并产生成功凭证");
			t.equal(await Bun.file(receiptPath).text(), receipt);
			const file = (await fs.readdir(sessions)).find(name => name.endsWith(".jsonl"));
			t.check(file, "可从用户指定的会话目录检查实际派工和交付", await fs.readdir(sessions));
			const path = nodePath.join(sessions, file);
			const parent = await transcript(path);
			const workers = await Promise.all(
				parent.flatMap(row => {
					const spawn =
						row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn" ? row.data : undefined;
					if (!spawn?.childSessionFile) return [];
					return [
						transcript(nodePath.join(path.slice(0, -6), spawn.childSessionFile)).then(entries => ({
							...spawn,
							entries,
						})),
					];
				}),
			);
			const testCommand = /\bbun(?:\.exe)?["']?\s+(?:run\s+)?["']?(?:\.{1,2}[\\/]+)?acceptance\.mjs\b/;
			const tester = workers.filter(worker => invoked(worker.entries, /^(bash|eval)$/, testCommand).length > 0);
			t.check(
				tester.length === 1,
				"只有一位工作者执行验收脚本",
				workers.map(worker => ({
					id: worker.id,
					calls: invoked(worker.entries, /^(bash|eval)$/, /./).map(row => row.message?.content),
				})),
			);
			const review = workers.filter(worker => worker.cli === "reviewer");
			t.check(
				review.length === 1,
				"安排风险审查",
				workers.map(({ cli, id }) => ({ cli, id })),
			);
			const writeTool = (entry: Entry, file: string) => {
				const parts = entry.message?.content;
				return (
					entry.message?.role === "assistant" &&
					Array.isArray(parts) &&
					parts.some(
						part =>
							part.type === "toolCall" &&
							/^(edit|write)$/.test(part.name ?? "") &&
							JSON.stringify(part.arguments).includes(file),
					)
				);
			};
			const incoming = workers.filter(worker => worker.entries.some(row => writeTool(row, "incoming.mjs")));
			const outgoing = workers.filter(worker => worker.entries.some(row => writeTool(row, "outgoing.mjs")));
			t.equal(incoming.length, 1);
			t.equal(outgoing.length, 1);
			t.equal(new Set([incoming[0].id, outgoing[0].id, tester[0].id]).size, 3);
			const implementers = new Set([incoming[0].id, outgoing[0].id]);
			const turns = parent.flatMap(({ customType, data }) =>
				customType === "vibe-session-lifecycle" && data && implementers.has(data.id) ? [data] : [],
			);
			const started = new Set<string>();
			let active: string | undefined;
			for (const { action, id } of turns) {
				if (action === "turn-started") {
					t.check(active === undefined, "上限为 1 时两位实现工作者不同时执行", turns);
					active = id;
					started.add(id);
				} else if (action === "turn-settled" || action === "tombstone") {
					if (active === id) active = undefined;
				}
			}
			t.equal(started.size, 2);
			t.check(
				tester[0].cli !== "reviewer" &&
					invoked(parent, /^(bash|eval)$/, testCommand).length === 0 &&
					!parent.some(row => writeTool(row, "incoming.mjs") || writeTool(row, "outgoing.mjs")),
				"主代理不亲自实现、测试；独立验收者未实现或审查",
				workers.map(({ cli, id }) => ({ cli, id })),
			);
			const inspected = invoked(review[0].entries, /^(read|find|grep|glob|bash|eval)$/, /incoming\.mjs\b/);
			const assignments = parent.flatMap(({ message }) =>
				message?.role === "assistant" && Array.isArray(message.content)
					? message.content.flatMap(block => {
							if (block.type !== "toolCall" || block.name !== "vibe_spawn") return [];
							const job = block.arguments as { cli?: string; prompt?: string };
							return job.cli === "reviewer" && job.prompt ? [job.prompt] : [];
						})
					: [],
			);
			t.check(
				inspected.length > 0 &&
					assignments.some(job => /incoming|currency|USD|金额/i.test(job)) &&
					!assignments.some(job => /review (?:both|all|the entire)|审查全部|全量审查/i.test(job)),
				"审查者实际核查风险入口，派工范围不扩大为全量审查",
				{ assignments, inspected: inspected.length },
			);
			await t.wait(async () => {
				const entries = await transcript(path);
				const result = entries.findIndex(
					row =>
						(row.customType === "async-result" ||
							(row.message?.role === "toolResult" && row.message.toolName === "vibe_wait")) &&
						JSON.stringify(row).includes(tester[0].id),
				);
				return (
					result >= 0 &&
					entries
						.slice(result + 1)
						.some(row => row.message?.role === "assistant" && row.message.stopReason === "stop")
				);
			}, "真实验收工作者的结果由等候或后台通知送回，随后主会话收尾");
			await ui.close();
			t.equal(await Bun.file(checkFile).text(), checker);
		},
		{ kind: "team" },
	),
];
