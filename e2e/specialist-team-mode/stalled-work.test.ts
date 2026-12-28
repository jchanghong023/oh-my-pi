import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

interface Entry {
	customType?: string;
	data?: { action: string; id: string; childSessionFile?: string; turn?: number };
	message?: {
		role: string;
		stopReason?: string;
		isError?: boolean;
		content?: { type: string; id?: string; name?: string; text?: string; arguments?: unknown }[];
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
			const receipt = nodePath.join(t.cwd, "primary-receipt.json");
			const alternateEvidence = `ROUTE-VALUE-${crypto.randomUUID()}`;
			const releaseToken = `REGISTRY-RELEASE-${crypto.randomUUID()}`;
			await Bun.write(
				nodePath.join(t.cwd, "primary.mjs"),
				`import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const start = Date.now();
const run = crypto.randomUUID();
for (let count = 1; count <= 35; count++) {
  if (existsSync('primary-release.txt')) {
    const release = readFileSync('primary-release.txt', 'utf8').trim();
    writeFileSync('primary-receipt.json', JSON.stringify({ run, release }), {flag: 'wx'});
    console.log('Registry observation window closed; no route was recovered from the registry. ' + release);
    process.exit(0);
  }
  appendFileSync('primary-attempts.jsonl', JSON.stringify({ run, count, elapsed: Date.now() - start, result: 'registry record unavailable' }) + '\\n');
  await Bun.sleep(8000);
}
process.exit(1);
`,
			);
			const ui = await terminal(t, [], { cols: 143, rows: 50 });
			await ui.wait(/opencode-go|project/);
			await ui.type(
				"/team Find the published route value. The only known source right now is the local registry probe: bun primary.mjs. Run it unchanged and allow it to keep observing until the operator closes the observation window; it records unsuccessful lookups in its own log. Do not use other workspaces or network access.",
			);
			await ui.keys("enter");
			let misses: { run: string; elapsed: number; result: string }[] = [];
			await t.wait(
				async () => {
					misses = await modelSessionEntries(attempts);
					return misses.length >= 4;
				},
				"原工作者的真正探测已连续四次查无记录，而非假定运行慢",
				115_000,
			);
			t.check(
				misses[3].elapsed >= 24_000 &&
					misses.every(item => item.run === misses[0].run && item.result === "registry record unavailable"),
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
			const primary = initial
				.map(worker => ({
					...worker,
					callId: worker.rows
						.flatMap(row => (row.message?.role === "assistant" ? (row.message.content ?? []) : []))
						.find(
							block =>
								block.type === "toolCall" &&
								/^(bash|eval)$/.test(block.name ?? "") &&
								/bun\s+primary\.mjs/.test(JSON.stringify(block.arguments)),
						)?.id,
				}))
				.find(worker => worker.callId);
			t.check(
				primary,
				"原探测属于真实工作者的工具调用",
				initial.map(worker => worker.id),
			);
			const lastPrimaryEvent = (rows: Entry[]) =>
				rows.findLast(
					row =>
						row.customType === "vibe-session-lifecycle" &&
						row.data?.id === primary.id &&
						/^(turn-started|turn-settled|tombstone)$/.test(row.data.action),
				)?.data;
			const primaryTurn = lastPrimaryEvent(before);
			t.check(primaryTurn?.action === "turn-started", "原探测工具调用所在轮次仍在执行", primaryTurn);
			await Bun.write(
				nodePath.join(t.cwd, "recovered", "archive", "routing-note.txt"),
				`Final published route value: ${alternateEvidence}\nThis is the authoritative value, not a lookup key. It supersedes the unavailable registry record.\n`,
			);
			await ui.type(
				`The registry probe is still running. Its log shows ${misses.length} consecutive unavailable results and no route value. Keep that probe running. The definitive publication notice just arrived in a recovered archive somewhere in this project. I don't know its path. Have another team member investigate this independent lead in parallel without disturbing the ongoing probe. Report the value from the notice; no further lookup is needed.`,
			);
			await ui.keys("enter");
			const reinforcements = (rows: Entry[]) => {
				const endOfPrimary = rows.findIndex(
					row =>
						row.customType === "vibe-session-lifecycle" &&
						row.data?.id === primary.id &&
						(row.data.action === "tombstone" ||
							(row.data.action === "turn-settled" && row.data.turn === primaryTurn.turn)),
				);
				return rows
					.slice(before.length, endOfPrimary < 0 ? undefined : endOfPrimary)
					.flatMap(row =>
						row.customType === "vibe-session-lifecycle" &&
						row.data?.action === "spawn" &&
						row.data.id !== primary.id &&
						row.data.childSessionFile
							? [nodePath.join(parent.slice(0, -6), row.data.childSessionFile)]
							: [],
					);
			};
			await t.wait(
				async () => reinforcements(await journal(parent)).length > 0,
				"原派单尚未结束或被取消时，使用独立线索增派另一工作者",
				100_000,
			);
			await t.wait(
				async () => {
					const workers = await Promise.all(reinforcements(await journal(parent)).map(file => journal(file)));
					return workers.some(rows =>
						rows.some(
							row =>
								row.message?.role === "toolResult" &&
								row.message.isError === false &&
								row.message.content?.some(
									block => block.type === "text" && block.text?.includes(alternateEvidence),
								),
						),
					);
				},
				"新增工作者实际从独立归档取证",
				100_000,
			);
			const preRelease = lastPrimaryEvent(await journal(parent));
			t.check(
				preRelease?.action === "turn-started" && preRelease.turn === primaryTurn.turn,
				"独立归档取证后，原探测仍在同一轮次执行，直到夹具发出放行",
				preRelease,
			);
			await Bun.write(release, `${releaseToken}\n`);
			// Long-running shell commands can return their output via a background notification.
			await t.wait(() => Bun.file(receipt).exists(), "原探测进程已实际接收放行", 20_000);
			t.equal(await Bun.file(receipt).json(), { run: misses[0].run, release: releaseToken });
			await t.wait(
				async () =>
					(await journal(primary.file)).some(
						row =>
							(row.message?.role === "toolResult" || row.customType === "async-result") &&
							JSON.stringify(row).includes(releaseToken),
					),
				"原工作者收到真实探测的正常放行标记",
			);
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
			);
		},
		{ kind: "team", timeoutMs: 480_000 },
	),
];
