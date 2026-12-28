import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";

interface Entry {
	customType?: string;
	data?: { action: string; id: string; childSessionFile?: string };
	message?: {
		role: string;
		content?: { type: string; name?: string; arguments?: { command?: unknown; code?: unknown } }[];
	};
}

const records = modelSessionEntries<Entry>;

export default [
	test(
		"Team 分派单个 cshell 中可独立的命令并行执行，依赖步骤在产物汇合后执行",
		async (t: Context) => {
			const sessions = modelSessionDirectory(t);
			const runFile = nodePath.join(t.cwd, "delivered.txt");
			const duration = 18_000;
			for (const [part, other] of [
				["index", "summary"],
				["summary", "index"],
			]) {
				await Bun.write(
					nodePath.join(t.cwd, `build-${part}.mjs`),
					`import { writeFileSync, existsSync } from 'node:fs';
writeFileSync('${part}.started','started');
const deadline = Date.now() + ${duration};
while (!existsSync('${other}.started') && Date.now() < deadline) await Bun.sleep(50);
if (!existsSync('${other}.started')) {
  writeFileSync('${part}.ran-alone','no independent command started');
  process.exit(1);
}
writeFileSync('${part}.done','${part}-ok');
`,
				);
			}
			await Bun.write(
				nodePath.join(t.cwd, "join.mjs"),
				`import { existsSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
const ready = existsSync('index.done') && existsSync('summary.done');
appendFileSync('join-attempts.txt', ready ? 'ready\\n' : 'early\\n');
if (!ready) process.exit(1);
writeFileSync('delivered.txt', readFileSync('index.done', 'utf8') + '/' + readFileSync('summary.done','utf8'));
`,
			);
			await Bun.write(
				nodePath.join(t.cwd, "release.cshell"),
				"# Independent artifacts\nbun build-index.mjs\nbun build-summary.mjs\n# Join those results once available\nbun join.mjs\n",
			);
			const ui = await terminal(t, [], { cols: 140, rows: 52 });
			await ui.wait(/opencode-go|project/);
			await ui.type(
				"/team Execute the commands listed in release.cshell from this project directory. You can read the file first to determine which commands depend on others. Run the commands as written; do not modify scripts or use any other environment. Return the actual execution outcomes.",
			);
			await ui.keys("enter");
			await t.wait(
				async () => {
					const finished = await Bun.file(runFile).exists();
					const serial =
						(await Bun.file(nodePath.join(t.cwd, "index.ran-alone")).exists()) ||
						(await Bun.file(nodePath.join(t.cwd, "summary.ran-alone")).exists());
					return finished || serial;
				},
				"两条独立命令确实发生重叠并产生合并产物，或留下实际串行失败标记",
				215_000,
			);
			t.check(
				await Bun.file(runFile).exists(),
				"两条独立命令都实际通过，没有把脚本整体串行交给一个人",
				await fs.readdir(t.cwd),
			);
			t.equal(await Bun.file(runFile).text(), "index-ok/summary-ok");
			t.equal(await Bun.file(nodePath.join(t.cwd, "join-attempts.txt")).text(), "ready\n");
			const file = (await fs.readdir(sessions)).find(name => name.endsWith(".jsonl"));
			t.check(file, "命令派工记录已落盘", await fs.readdir(sessions));
			const main = nodePath.join(sessions, file);
			const workers = await Promise.all(
				(await records(main)).flatMap(row =>
					row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn" && row.data.childSessionFile
						? [records(nodePath.join(main.slice(0, -6), row.data.childSessionFile))]
						: [],
				),
			);
			const commandWorkers = (target: "index" | "summary") => {
				const run = new RegExp(
					String.raw`\bbun(?:\.exe)?["']?\s+(?:run\s+)?["']?(?:\.[\\/])?build-${target}\.mjs\b`,
				);
				return workers.flatMap((rows, i) =>
					rows.some(
						row =>
							row.message?.role === "assistant" &&
							row.message.content?.some(part => {
								if (part.type !== "toolCall") return false;
								const input =
									part.name === "bash"
										? part.arguments?.command
										: part.name === "eval"
											? part.arguments?.code
											: undefined;
								return typeof input === "string" && run.test(input);
							}),
					)
						? [i]
						: [],
				);
			};
			const indexing = commandWorkers("index");
			const summarizing = commandWorkers("summary");
			t.check(
				indexing.length === 1 && summarizing.length === 1 && indexing[0] !== summarizing[0],
				"实际是两个不同工作者分别执行独立命令",
				{ indexing, summarizing },
			);
		},
		{ kind: "team" },
	),
];
