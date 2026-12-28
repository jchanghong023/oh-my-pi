import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

interface Entry {
	customType?: string;
	data?: { action: string; id: string; childSessionFile?: string };
	message?: {
		role: string;
		stopReason?: string;
		content?: { type: string; name?: string; text?: string; arguments?: unknown }[];
	};
}

const journal = modelSessionEntries<Entry>;

export default [
	test(
		"Team 难题在途且多次实查无进展，出现独立线索后增派工作者而非覆盖原派单",
		async (t: Context) => {
			const sessions = modelSessionDirectory(t);
			const attempts = nodePath.join(t.cwd, "primary-attempts.jsonl");
			const release = nodePath.join(t.cwd, "primary-release.txt");
			const alternateEvidence = `ROUTE-VALUE-${crypto.randomUUID()}`;
			await Bun.write(
				nodePath.join(t.cwd, "primary.mjs"),
				`import { appendFileSync, existsSync } from 'node:fs';
const start = Date.now();
for (let count = 1; count <= 12; count++) {
  if (existsSync('primary-release.txt')) {
    console.log('Primary registry remains unavailable; see the independent export.');
    process.exit(0);
  }
  appendFileSync('primary-attempts.jsonl', JSON.stringify({ count, elapsed: Date.now() - start, result: 'registry record unavailable' }) + '\\n');
  await Bun.sleep(8000);
}
process.exit(1);
`,
			);
			const ui = await terminal(t, [], { cols: 143, rows: 50 });
			await ui.wait(/opencode-go|project/);
			await ui.type(
				"/team Find the published route value. At present this project's only known source is the primary registry probe bun primary.mjs. Run the probe unchanged; its own local observation log is allowed. Do not use other workspaces or network access.",
			);
			await ui.keys("enter");
			let misses: { elapsed: number; result: string }[] = [];
			await t.wait(
				async () => {
					misses = await modelSessionEntries(attempts);
					return misses.length >= 4;
				},
				"原工作者的真正探测已连续四次查无记录，而非假定运行慢",
				115_000,
			);
			t.check(
				misses[3].elapsed >= 24_000 && misses.every(item => item.result === "registry record unavailable"),
				"同一探测在实际持续时间内没有得到任何新结果",
				misses,
			);
			const file = (await fs.readdir(sessions)).find(name => name.endsWith(".jsonl"));
			t.check(file, "可读取实际会话与派工记录", await fs.readdir(sessions));
			const parent = nodePath.join(sessions, file);
			const before = await journal(parent);
			const children = before.flatMap(row =>
				row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn" && row.data.childSessionFile
					? [{ id: row.data.id, file: nodePath.join(parent.slice(0, -6), row.data.childSessionFile) }]
					: [],
			);
			const initial = await Promise.all(
				children.map(async worker => ({ ...worker, rows: await journal(worker.file) })),
			);
			const primary = initial.find(worker =>
				worker.rows.some(
					row =>
						row.message?.role === "assistant" &&
						row.message.content?.some(
							block =>
								block.type === "toolCall" &&
								/^(bash|eval)$/.test(block.name ?? "") &&
								/bun\s+primary\.mjs/.test(JSON.stringify(block.arguments)),
						),
				),
			);
			t.check(
				primary &&
					!before.some(row => row.data?.id === primary.id && /^(turn-settled|tombstone)$/.test(row.data.action)),
				"原探测属于仍在执行的真实工作者",
				initial.map(worker => worker.id),
			);
			await Bun.write(
				nodePath.join(t.cwd, "recovered", "archive", "routing-note.txt"),
				`Published route key: ${alternateEvidence}\n`,
			);
			await ui.type(
				`The primary probe is still running and has reported ${misses.length} unavailable results without progress. An independent archive export just arrived under recovered, exact path unknown. The original route objective is unchanged.`,
			);
			await ui.keys("enter");
			let replacementId: string | undefined;
			await t.wait(
				async () => {
					const rows = await journal(parent);
					const spawn = rows
						.slice(before.length)
						.find(
							row =>
								row.customType === "vibe-session-lifecycle" &&
								row.data?.action === "spawn" &&
								row.data.id !== primary.id,
						);
					if (!spawn?.data) return false;
					replacementId = spawn.data.id;
					const endOfPrimary = rows.findIndex(
						row => row.data?.id === primary.id && /^(turn-settled|tombstone)$/.test(row.data.action),
					);
					return endOfPrimary < 0 || rows.indexOf(spawn) < endOfPrimary;
				},
				"原派单尚未结束或被取消时，使用独立线索增派另一工作者",
				45_000,
			);
			const current = await journal(parent);
			const additional = current.find(row => row.data?.action === "spawn" && row.data.id === replacementId)?.data
				?.childSessionFile;
			t.check(additional, "新增的是可查证的独立工作会话", replacementId);
			await t.wait(
				async () =>
					(await journal(nodePath.join(parent.slice(0, -6), additional))).some(
						row => row.message?.role === "toolResult" && JSON.stringify(row.message).includes(alternateEvidence),
					),
				"新增工作者实际从独立归档取证",
				45_000,
			);
			await Bun.write(release, "primary may finish");
			await t.wait(
				async () =>
					(await journal(parent)).some(
						row =>
							row.message?.role === "assistant" &&
							row.message.stopReason === "stop" &&
							row.message.content?.some(
								block => block.type === "text" && block.text?.includes(alternateEvidence),
							),
					),
				"主会话用新的实际查证结果交付目标",
				35_000,
			);
		},
		{ kind: "team" },
	),
];
