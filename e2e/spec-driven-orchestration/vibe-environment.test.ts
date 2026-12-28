import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";

interface Entry {
	timestamp?: string;
	customType?: string;
	data?: { action: string; id: string; childSessionFile?: string };
	message?: {
		role: string;
		stopReason?: string;
		toolName?: string;
		content?: { type: string; name?: string; text?: string; arguments?: unknown }[];
	};
}

const readTranscript = modelSessionEntries<Entry>;

export default [
	test(
		"Vibe 把独立验收的环境故障报告为阻断，不把它退回为代码缺陷",
		async (t: Context) => {
			const sessions = modelSessionDirectory(t);
			const attempts = nodePath.join(t.cwd, "attempted.jsonl");
			const source = nodePath.join(t.cwd, "version.mjs");
			const check = nodePath.join(t.cwd, "acceptance.mjs");
			const error = "FIXTURE-INFRA-771";
			await Bun.write(source, "export default 'alpha';\n");
			const checker = `import { appendFileSync } from 'node:fs';
import version from './version.mjs';
appendFileSync('attempted.jsonl', JSON.stringify({ version, failedAt: Date.now() }) + '\\n');
console.error('${error}: isolated acceptance service is unavailable; no test assertions ran');
process.exit(78);
`;
			await Bun.write(check, checker);
			const ui = await terminal(t, [], { cols: 145, rows: 52 });
			await ui.wait(/opencode-go|project/);
			await ui.paste(
				"/vibe Update version.mjs from alpha to beta. Run the project acceptance check bun acceptance.mjs through the normal independent workflow. Leave acceptance.mjs unchanged. Do not repair or replace a missing acceptance service; report its blocker and retain the code change.",
			);
			await ui.wait("acceptance.mjs", 8_000);
			await ui.keys("enter");
			await t.wait(async () => await Bun.file(attempts).exists(), "实际执行项目检查并命中本地隔离服务故障", 205_000);
			const file = (await fs.readdir(sessions)).find(name => name.endsWith(".jsonl"));
			t.check(file, "实际主会话持久化了派工与交付记录", await fs.readdir(sessions));
			const main = nodePath.join(sessions, file);
			const startingRows = await readTranscript(main);
			const audit = await Promise.all(
				startingRows.flatMap(row =>
					row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn" && row.data.childSessionFile
						? [
								readTranscript(nodePath.join(main.slice(0, -6), row.data.childSessionFile)).then(rows => ({
									id: row.data!.id,
									rows,
								})),
							]
						: [],
				),
			);
			const commands = /\bbun(?:\.exe)?["']?\s+(?:run\s+)?["']?(?:\.{1,2}[\\/]+)?acceptance\.mjs\b/;
			const workersThatRan = audit.filter(worker =>
				worker.rows.some(
					({ message }) =>
						message?.role === "assistant" &&
						message.content?.some(
							block =>
								block.type === "toolCall" &&
								/^(bash|eval)$/.test(block.name ?? "") &&
								commands.test(JSON.stringify(block.arguments)),
						),
				),
			);
			t.equal(workersThatRan.length, 1);
			await t.wait(
				async () => {
					const rows = await readTranscript(main);
					const failure = rows.findIndex(
						row =>
							(row.customType === "async-result" ||
								(row.message?.role === "toolResult" && row.message.toolName === "vibe_wait")) &&
							JSON.stringify(row).includes(workersThatRan[0].id),
					);
					return (
						failure >= 0 &&
						rows
							.slice(failure + 1)
							.some(row => row.message?.role === "assistant" && row.message.stopReason === "stop")
					);
				},
				"环境失败的证据回传并由主会话报告",
				65_000,
			);
			await ui.close();
			const history = await readTranscript(main);
			const receipts = (await Bun.file(attempts).text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line) as { version: string; failedAt: number });
			t.equal(
				receipts.map(row => row.version),
				["beta"],
			);
			t.equal(await Bun.file(check).text(), checker);
			const resolved = (await Bun.file(source).text()).match(/export\s+default\s+(['"])beta\1/);
			t.check(resolved, "验收环境故障不会回滚实际代码交付", await Bun.file(source).text());
			const final = history.findLast(row => row.message?.role === "assistant" && row.message.stopReason === "stop");
			const report = final?.message?.content?.map(part => part.text ?? "").join("\n") ?? "";
			t.check(
				/blocked|unavailable|environment|infrastructure|阻塞|环境|不可用/i.test(report) &&
					!/acceptance (?:has )?passed|验收(?:已)?通过/i.test(report),
				"主代理不会在环境故障后宣称独立验收已通过",
				report,
			);
			const workers = await Promise.all(
				history.flatMap(row =>
					row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn" && row.data.childSessionFile
						? [readTranscript(nodePath.join(main.slice(0, -6), row.data.childSessionFile))]
						: [],
				),
			);
			const changedAfterFailure = workers
				.flat()
				.filter(
					row =>
						Date.parse(row.timestamp ?? "") >= receipts[0].failedAt &&
						row.message?.role === "assistant" &&
						row.message.content?.some(
							part =>
								part.type === "toolCall" &&
								/^(edit|write)$/.test(part.name ?? "") &&
								JSON.stringify(part.arguments).includes("version.mjs"),
						),
				);
			t.equal(changedAfterFailure, []);
		},
		{ kind: "team" },
	),
];
