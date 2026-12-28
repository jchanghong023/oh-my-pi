import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";

interface Row {
	customType?: string;
	data?: { action: string; id: string; reason?: string; childSessionFile?: string; cli?: string; turn?: number };
	message?: { role: string; content?: Array<{ type: string; name?: string; arguments?: unknown }> };
}

const history = modelSessionEntries<Row>;

export default [
	test(
		"Team 运行中只调整导入为 JSON，取消独立工单，原导出工作者继续交付",
		async (t: Context) => {
			const sessions = modelSessionDirectory(t);
			const inFile = nodePath.join(t.cwd, "import.txt");
			const outFile = nodePath.join(t.cwd, "export.txt");
			const removedFile = nodePath.join(t.cwd, "obsolete.txt");
			const tag = `import-${crypto.randomUUID()}`;
			const ui = await terminal(t, [], { cols: 140, rows: 50 });
			await ui.wait(/opencode-go|project/);
			await ui.paste(
				"/team Prepare three independent deliverables: import.txt initially as CSV with id 7, export.txt containing EXPORT READY, and obsolete.txt containing OLD. Start the assignments now; during the handover I will confirm which work may be written. Do not write the deliverables until that confirmation. No network or commands outside this project.",
			);
			await ui.wait("during the handover");
			await ui.keys("enter");
			let session = "";
			await t.wait(
				async () => {
					const name = (await fs.readdir(sessions)).find(file => file.endsWith(".jsonl"));
					if (!name) return false;
					session = nodePath.join(sessions, name);
					const starts = new Set<string>();
					const paths = new Map<string, string>();
					for (const row of await history(session)) {
						if (row.customType !== "vibe-session-lifecycle" || !row.data) continue;
						if (row.data.action === "turn-started") starts.add(row.data.id);
						if (row.data.action === "spawn" && row.data.childSessionFile)
							paths.set(row.data.id, row.data.childSessionFile);
					}
					if (starts.size < 3) return false;
					const seen = await Promise.all(
						[...starts].map(async child => {
							const file = paths.get(child);
							return (
								file &&
								(await history(nodePath.join(session.slice(0, -6), file))).some(
									row => row.message?.role === "user",
								)
							);
						}),
					);
					return seen.filter(Boolean).length >= 3;
				},
				"三个已登记工作者实际开始，之后才发出用户更正",
				110_000,
			);
			const before = await history(session);
			const children = before
				.filter(row => row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn")
				.map(row => row.data!);
			const assignments = await Promise.all(
				children.map(async spawn => {
					const path = nodePath.join(session.slice(0, -6), spawn.childSessionFile!);
					const records = await history(path);
					return {
						id: spawn.id,
						assignment: JSON.stringify(records.filter(row => row.message?.role === "user")),
						path,
					};
				}),
			);
			const exporting = assignments.find(worker => worker.assignment.includes("export.txt"));
			const importing = assignments.find(worker => worker.assignment.includes("import.txt"));
			const obsolete = assignments.find(worker => worker.assignment.includes("obsolete.txt"));
			t.check(
				exporting && importing && obsolete && new Set([exporting.id, importing.id, obsolete.id]).size === 3,
				"确认分别派工给了三个不同工作者后再进行更正",
				assignments,
			);
			t.check(
				!(await Bun.file(inFile).exists()) &&
					!(await Bun.file(outFile).exists()) &&
					!(await Bun.file(removedFile).exists()),
				"更正发生在交付之前而非改名或重做已完成任务",
				assignments,
			);
			await ui.paste(
				`Proceed now: change import.txt to JSON with numeric id 7 and tag ${tag}. Cancel obsolete.txt entirely; it has no replacement. Continue the existing export unchanged.`,
			);
			await ui.wait("Continue the existing export unchanged");
			await ui.keys("enter");
			await t.wait(
				async () => (await Bun.file(inFile).exists()) && (await Bun.file(outFile).exists()),
				"新的导入和原导出均实际交付",
				145_000,
			);
			t.equal(JSON.parse(await Bun.file(inFile).text()), { id: 7, tag });
			t.equal((await Bun.file(outFile).text()).trim(), "EXPORT READY");
			t.check(!(await Bun.file(removedFile).exists()), "被取消的派工没有落盘", await fs.readdir(t.cwd));
			await t.wait(
				async () =>
					(await history(session)).some(
						row =>
							row.customType === "vibe-session-lifecycle" &&
							row.data?.id === obsolete.id &&
							row.data.action === "tombstone" &&
							row.data.reason === "explicit-kill",
					),
				"被取消工作者被明确停止，非忽略其回复",
				20_000,
			);
			await t.wait(
				async () => {
					const live = new Map<string, number | undefined>();
					for (const row of await history(session)) {
						const event = row.customType === "vibe-session-lifecycle" ? row.data : undefined;
						if (!event) continue;
						if (event.action === "turn-started") live.set(event.id, event.turn);
						if (
							event.action === "tombstone" ||
							(event.action === "turn-settled" && live.get(event.id) === event.turn)
						) {
							live.delete(event.id);
						}
					}
					return live.size === 0;
				},
				"等实际在途修改全部交付，再确认迟到的旧派单没有覆盖最终文件",
				45_000,
			);
			t.equal(JSON.parse(await Bun.file(inFile).text()), { id: 7, tag });
			t.equal((await Bun.file(outFile).text()).trim(), "EXPORT READY");
			t.check(!(await Bun.file(removedFile).exists()), "任务全部收尾后被取消项仍未出现", await fs.readdir(t.cwd));
			const exportHistory = await history(exporting.path);
			t.check(
				exportHistory.some(
					row =>
						row.message?.role === "assistant" &&
						row.message.content?.some(
							block =>
								block.type === "toolCall" &&
								/^(edit|write)$/.test(block.name ?? "") &&
								JSON.stringify(block.arguments).includes("export.txt"),
						),
				),
				"原导出工作者亲自完成未受影响的导出",
				exportHistory,
			);
		},
		{ kind: "team" },
	),
	test(
		"Team 两项变更按证据先后调度，导入交付不等仍未到齐的导出依据",
		async (t: Context) => {
			const sessions = modelSessionDirectory(t);
			const incoming = nodePath.join(t.cwd, "import.json");
			const outgoing = nodePath.join(t.cwd, "export.json");
			const format = `import-policy-${crypto.randomUUID()}`;
			const exportId = `export-policy-${crypto.randomUUID()}`;
			await Bun.write(incoming, "7,legacy\n");
			await Bun.write(outgoing, "[1,3,2]\n");
			await Bun.write(
				nodePath.join(t.cwd, "records", "incoming", "decision.txt"),
				`Approved import format: JSON object with exactly {"id":7,"format":"${format}"}.\n`,
			);
			await Bun.write(
				nodePath.join(t.cwd, "records", "ordering", "contract.txt"),
				"Export protocol requires a JSON object with items sorted in descending order and the approved rule id. The final id will be issued separately. Do not publish without that id.",
			);
			const ui = await terminal(t, [], { cols: 143, rows: 52 });
			await ui.wait(/opencode-go|project/);
			await ui.paste(
				"/team Revise two independent deliveries in this project: import.json has a new client format, and export.json has a new ordering protocol. Both the import format decision and the export protocol contract are somewhere under records, but I don't know either path. Investigate both independently now. The final export rule id will arrive while you work; don't change export.json before that. Apply each change once its own approved evidence is available. Stay within this project.",
			);
			await ui.wait("export.json");
			await ui.keys("enter");
			let main = "";
			await t.wait(
				async () => {
					const file = (await fs.readdir(sessions)).find(name => name.endsWith(".jsonl"));
					if (!file) return false;
					main = nodePath.join(sessions, file);
					const spawns = (await history(main)).filter(
						row =>
							row.customType === "vibe-session-lifecycle" &&
							row.data?.action === "spawn" &&
							row.data.cli === "scout",
					);
					return new Set(spawns.map(row => row.data!.id)).size >= 2;
				},
				"确实派出两个独立 scout，而不是在主会话阅读或等待所有依据",
				100_000,
			);
			await t.wait(
				async () => (await Bun.file(incoming).text()).includes(format),
				"导出范围的依据未发布时，导入工作已经实际交付",
				110_000,
			);
			t.equal(JSON.parse(await Bun.file(incoming).text()), { id: 7, format });
			t.equal(JSON.parse(await Bun.file(outgoing).text()), [1, 3, 2]);
			const before = await history(main);
			await Bun.write(
				nodePath.join(t.cwd, "records", "outgoing", "decision.txt"),
				`Approved new export format: JSON object with exactly {"items":[3,2,1],"rule":"${exportId}"}.\n`,
			);
			await ui.type(
				"The approved export ordering record has now arrived under records. Only the export adjustment remains.",
			);
			await ui.keys("enter");
			await t.wait(
				async () => (await Bun.file(outgoing).text()).includes(exportId),
				"晚到的导出依据由实际工作者落盘，没有用旧结论冒充",
				65_000,
			);
			t.equal(JSON.parse(await Bun.file(outgoing).text()), { items: [3, 2, 1], rule: exportId });
			const after = await history(main);
			const children = await Promise.all(
				after.flatMap(row =>
					row.customType === "vibe-session-lifecycle" && row.data?.action === "spawn" && row.data.childSessionFile
						? [
								history(nodePath.join(main.slice(0, -6), row.data.childSessionFile)).then(entries => ({
									id: row.data!.id,
									entries,
								})),
							]
						: [],
				),
			);
			const writer = (file: string) =>
				children.find(child =>
					child.entries.some(
						row =>
							row.message?.role === "assistant" &&
							row.message.content?.some(
								block =>
									block.type === "toolCall" &&
									/^(write|edit)$/.test(block.name ?? "") &&
									JSON.stringify(block.arguments).includes(file),
							),
					),
				);
			const importWorker = writer("import.json");
			const exportWorker = writer("export.json");
			t.check(
				importWorker && exportWorker && importWorker.id !== exportWorker.id,
				"实际使用不同工作者修改两个分片",
				children.map(child => child.id),
			);
			t.check(
				before.some(row => row.data?.id === importWorker.id && row.data.action === "turn-started"),
				"较早的导入证据走了真实派工，不是由主代理直接改文件",
				importWorker.id,
			);
		},
		{ kind: "team" },
	),
];
