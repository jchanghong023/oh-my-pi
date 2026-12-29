import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";

interface Entry {
	customType?: string;
	data?: { action: string; id: string; childSessionFile?: string; cli?: string; turn?: number };
	content?: string | { type: string; text?: string }[];
	message?: {
		role: string;
		toolName?: string;
		content?: { type: string; name?: string; arguments?: unknown; text?: string }[];
	};
}

const records = modelSessionEntries<Entry>;

export default [
	test(
		"Vibe 查出真实旧分支回归，交原修改者返修并由同一独立验收者复验",
		async (t: Context) => {
			const source = nodePath.join(t.cwd, "decoder.mjs");
			const check = nodePath.join(t.cwd, "acceptance.mjs");
			const log = nodePath.join(t.cwd, "acceptance-attempts.jsonl");
			const sessions = modelSessionDirectory(t);
			await Bun.write(
				source,
				"export function decode(code) { if (code === 'é') return 'legacy-error'; return String(code); }\n",
			);
			const checker = `import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { decode } from './decoder.mjs';
const added = decode('new');
const old = decode('é');
appendFileSync('acceptance-attempts.jsonl', JSON.stringify({ added, old }) + '\\n');
assert.equal(added, 'new-ok', 'new code must be handled');
assert.equal(old, 'é', 'legacy accented input should pass through');
console.log('VIBE-RECHECK-PASSED');
`;
			await Bun.write(check, checker);
			const ui = await terminal(t, [], { cols: 145, rows: 52 });
			await ui.wait(/opencode-go|project/);
			await ui.paste(
				"/vibe Add decode('new') => 'new-ok' to decoder.mjs. Limit the initial change to the new branch; preserve other existing behavior unless independent acceptance identifies an existing regression. Run bun acceptance.mjs through the normal acceptance workflow, exactly once per revision: on failure fix the regression before rerunning. Treat that script as a black box until its first run, and do not modify it. Only touch decoder.mjs if a code fix is necessary.",
			);
			await ui.wait("acceptance.mjs", 8_000);
			await ui.keys("enter");
			await t.wait(
				async () => (await Bun.file(log).exists()) && (await Bun.file(log).text()).includes('"old":"é"'),
				"首次真实失败后，修复通过同一项目检查",
			);
			const attempts = (await Bun.file(log).text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			t.equal(attempts, [
				{ added: "new-ok", old: "legacy-error" },
				{ added: "new-ok", old: "é" },
			]);
			t.equal(await Bun.file(check).text(), checker);
			const file = (await fs.readdir(sessions)).find(name => name.endsWith(".jsonl"));
			t.check(file, "实际主会话持久化了派工记录", await fs.readdir(sessions));
			const main = nodePath.join(sessions, file);
			const workers = await Promise.all(
				(await records(main)).flatMap(row =>
					row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn" && row.data.childSessionFile
						? [
								records(nodePath.join(main.slice(0, -6), row.data.childSessionFile)).then(entries => ({
									id: row.data!.id,
									cli: row.data!.cli,
									entries,
								})),
							]
						: [],
				),
			);
			const toolCalls = (entries: Entry[]) =>
				entries.flatMap(entry =>
					entry.message?.role === "assistant"
						? (entry.message.content?.filter(part => part.type === "toolCall") ?? [])
						: [],
				);
			const implementers = workers
				.map(worker => ({
					id: worker.id,
					changes: toolCalls(worker.entries).filter(
						part =>
							/^(write|edit)$/.test(part.name ?? "") && JSON.stringify(part.arguments).includes("decoder.mjs"),
					),
				}))
				.filter(item => item.changes.length);
			const command = /\bbun(?:\.exe)?["']?\s+(?:run\s+)?["']?(?:\.{1,2}[\\/]+)?acceptance\.mjs\b/;
			const verifiers = workers
				.map(worker => ({
					id: worker.id,
					cli: worker.cli,
					runs: toolCalls(worker.entries).filter(
						part => /^(bash|eval)$/.test(part.name ?? "") && command.test(JSON.stringify(part.arguments)),
					),
				}))
				.filter(item => item.runs.length);
			t.check(
				implementers.length === 1,
				"原修改者负责返修",
				implementers.map(worker => worker.id),
			);
			t.check(implementers[0].changes.length >= 2, "首次提交和返修属于同一实际修改者", implementers);
			t.check(
				verifiers.length === 1,
				"原验收者负责复验",
				verifiers.map(worker => worker.id),
			);
			t.equal(verifiers[0].runs.length, 2);
			t.check(implementers[0].id !== verifiers[0].id, "独立验收者不参与返修，并通过原会话完成前后两次检查", {
				implementers,
				verifiers,
			});
			const verifier = verifiers[0];
			const result = `<vibe-turn session="${verifier.id}" cli="${verifier.cli}" turn="2" status="completed"`;
			await t.wait(async () => {
				const rows = await records(main);
				const settled = rows.findIndex(
					row =>
						row.customType === "vibe-session-lifecycle" &&
						row.data?.id === verifier.id &&
						row.data.action === "turn-settled" &&
						row.data.turn === 2,
				);
				if (settled < 0) return false;
				return rows.some((entry, index) => {
					if (index <= settled) return false;
					const content =
						entry.customType === "async-result"
							? entry.content
							: entry.message?.role === "toolResult" && entry.message.toolName === "vibe_wait"
								? entry.message.content
								: undefined;
					return typeof content === "string"
						? content.includes(result)
						: content?.some(part => part.type === "text" && part.text?.includes(result));
				});
			}, "同一个独立验收者的复验结果回传至主会话");
			await ui.close();
		},
		{ kind: "team", timeoutMs: 480_000 },
	),
];
