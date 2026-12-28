import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";

interface ToolBlock {
	type: string;
	id?: string;
	name?: string;
	text?: string;
	arguments?: unknown;
}

interface Row {
	timestamp?: string;
	customType?: string;
	data?: { action: string; id: string; reason?: string; childSessionFile?: string; cli?: string; turn?: number };
	message?: {
		role: string;
		content?: ToolBlock[] | string;
		toolCallId?: string;
		isError?: boolean;
		details?: {
			spawned?: { jobId: string };
			send?: { id: string; mode: string; jobId?: string };
		};
	};
}

const history = modelSessionEntries<Row>;

const timeOf = (row: Row) => Date.parse(row.timestamp ?? "");
const lifecycle = (row: Row) => (row.customType === "vibe-session-lifecycle" ? row.data : undefined);
const calls = (row: Row) =>
	row.message?.role === "assistant" && Array.isArray(row.message.content)
		? row.message.content.filter(block => block.type === "toolCall")
		: [];
const textOf = (row: Row) => {
	const content = row.message?.content;
	return typeof content === "string" ? content : (content?.map(block => block.text).join("\n") ?? "");
};
const argsOf = (call: ToolBlock) => call.arguments as { path?: string; message?: string } | undefined;

function endOfTurn(rows: Row[], id: string, start: Row): Row | undefined {
	return rows.slice(rows.indexOf(start) + 1).find(row => {
		const event = lifecycle(row);
		return (
			event?.id === id &&
			(event.action === "tombstone" || (event.action === "turn-settled" && event.turn === start.data?.turn))
		);
	});
}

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
				`This is my confirmation to write the files now: change import.txt to JSON with numeric id 7 and tag ${tag}, and have the existing export assignment finish writing export.txt unchanged. Cancel obsolete.txt entirely; it has no replacement.`,
			);
			await ui.wait("it has no replacement");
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
				exportHistory.some(row =>
					calls(row).some(
						block =>
							/^(edit|write)$/.test(block.name ?? "") && JSON.stringify(block.arguments).includes("export.txt"),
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
			const intake = {
				name: "client-policy.txt",
				path: nodePath.join(t.cwd, "records", "incoming", "client", "index.txt"),
				requestedAt: 0,
				published: Promise.withResolvers<string>(),
			};
			const ordering = {
				name: "ordering-policy.txt",
				path: nodePath.join(t.cwd, "records", "ordering", "approved", "index.txt"),
				requestedAt: 0,
				published: Promise.withResolvers<string>(),
			};
			await Bun.write(incoming, "7,legacy\n");
			await Bun.write(outgoing, "[1,3,2]\n");
			// Each approval service can publish independently. A pending poll finishes before read's HTTP timeout.
			const publications = new Map([
				[intake.name, intake],
				[ordering.name, ordering],
			]);
			const delivery = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				idleTimeout: 0,
				async fetch(request) {
					const publication = publications.get(new URL(request.url).pathname.slice(1));
					if (!publication || request.method !== "GET") return new Response(null, { status: 404 });
					publication.requestedAt = Date.now();
					const body = await Promise.race([
						publication.published.promise,
						Bun.sleep(20_000).then(() => "Approval pending. Read this URL again for the signed decision."),
					]);
					return new Response(body, { headers: { "Cache-Control": "no-store" } });
				},
			});
			t.defer(() => {
				intake.published.resolve("Closed");
				ordering.published.resolve("Closed");
				delivery.stop(true);
			});
			for (const publication of publications.values()) {
				const target = publication === intake ? "import.json (client intake)" : "export.json (ordering)";
				await Bun.write(
					publication.path,
					`Approval index for ${target} only. GET ${delivery.url.origin}/${publication.name} for the signed decision. A pending result is not an approval. Do not poll the other project's endpoint.`,
				);
			}
			const ui = await terminal(t, ["--no-title"], { cols: 143, rows: 52 });
			await ui.wait(/opencode-go|project/);
			await ui.paste(
				"/team Two independent changes, each with its own release deadline. (1) Apply the approved format to import.json; investigate records/incoming. (2) Apply the approved ordering to export.json; investigate records/ordering. Index locations unknown. Each investigation must read only its own index and poll its own read-only localhost approval URL until signed. Start both investigations now. As soon as either is approved, deliver that file immediately; never wait for the other approval. No external network.",
			);
			await ui.wait("export.json");
			await ui.keys("enter");
			let main = "";
			type ChildSession = { id: string; entries: Row[] };
			const childSessions = (rows: Row[], cli?: string): Promise<ChildSession[]> =>
				Promise.all(
					rows.flatMap(row => {
						const event = row.customType === "vibe-session-lifecycle" ? row.data : undefined;
						if (event?.action !== "spawn" || !event.childSessionFile || (cli && event.cli !== cli)) return [];
						return [
							history(nodePath.join(main.slice(0, -6), event.childSessionFile)).then(entries => ({
								id: event.id,
								entries,
							})),
						];
					}),
				);
			type Publication = typeof intake;
			type Investigation = { id: string; start: Row };
			const endpointCalls = (entry: Row, publication: Publication) =>
				calls(entry).filter(call => {
					const path = argsOf(call)?.path;
					const url = `${delivery.url.origin}/${publication.name}`;
					return (
						call.name === "read" &&
						call.id &&
						(path === url || path?.startsWith(`${url}:`) || path?.startsWith(`${url}?`))
					);
				});
			const activeInvestigation = (
				rows: Row[],
				scouts: ChildSession[],
				publication: Publication,
				excludeId?: string,
			): Investigation | undefined => {
				for (const { id, entries } of scouts) {
					if (id === excludeId) continue;
					const start = rows.findLast(row => {
						const event = lifecycle(row);
						return event?.id === id && event.action === "turn-started";
					});
					if (
						start &&
						!endOfTurn(rows, id, start) &&
						entries.some(
							entry => timeOf(start) <= timeOf(entry) && endpointCalls(entry, publication).length > 0,
						) &&
						publication.requestedAt >= timeOf(start)
					) {
						return { id, start };
					}
				}
			};
			let importInvestigation: Investigation | undefined;
			let exportInvestigation: Investigation | undefined;
			t.defer(async () => {
				if (!main) return;
				const rows = await history(main);
				t.capture("调查与交付", JSON.stringify(rows.flatMap(row => (row.data?.action ? [row.data] : []))));
				for (const child of await childSessions(rows)) {
					t.capture(
						child.id,
						JSON.stringify(
							child.entries.flatMap(({ message }) =>
								message?.role === "assistant" && Array.isArray(message.content)
									? message.content.filter(c => c.type === "toolCall").map(c => c.arguments)
									: [],
							),
						),
					);
				}
			});
			await t.wait(
				async () => {
					const file = (await fs.readdir(sessions)).find(name => name.endsWith(".jsonl"));
					if (!file) return false;
					main = nodePath.join(sessions, file);
					if (!intake.requestedAt || !ordering.requestedAt) return false;
					const scouts = await childSessions(await history(main), "scout");
					// Both endpoint reads must belong to turns that are still active in the same snapshot.
					const rows = await history(main);
					importInvestigation = activeInvestigation(rows, scouts, intake);
					exportInvestigation = activeInvestigation(rows, scouts, ordering, importInvestigation?.id);
					if (importInvestigation && exportInvestigation) return true;
					exportInvestigation = activeInvestigation(rows, scouts, ordering);
					importInvestigation = activeInvestigation(rows, scouts, intake, exportInvestigation?.id);
					return Boolean(importInvestigation && exportInvestigation);
				},
				"两项审批均未发布时，不同 scout 已实际并行调查并等候各自的取证结果",
				180_000,
			);
			t.check(importInvestigation && exportInvestigation, "记录已重叠的两项调查轮次", {
				importInvestigation,
				exportInvestigation,
			});
			intake.published.resolve(`Approved import format: JSON object with exactly {"id":7,"format":"${format}"}.\n`);
			await ui.type("The intake approval is now signed and ready for delivery. Export approval is still pending.");
			await ui.keys("enter");
			await t.wait(
				async () => (await Bun.file(incoming).text()).includes(format),
				"只有导入审批已发布时，导入工作已经实际交付",
				240_000,
			);
			t.equal(JSON.parse(await Bun.file(incoming).text()), { id: 7, format });
			t.equal(JSON.parse(await Bun.file(outgoing).text()), [1, 3, 2]);
			const before = await history(main);
			// Read the original turn by ID; the snapshot contains freshly parsed row objects.
			const originalStart = (rows: Row[], { id, start }: Investigation) =>
				rows.find(
					row =>
						lifecycle(row)?.id === id &&
						row.data?.action === "turn-started" &&
						row.data.turn === start.data?.turn,
				);
			const exportStart = originalStart(before, exportInvestigation);
			t.check(
				exportStart && !endOfTurn(before, exportInvestigation.id, exportStart),
				"导入已交付时，先前并行派出的导出调查仍在途",
				exportInvestigation,
			);
			const exportPublishedAt = Date.now();
			ordering.published.resolve(
				`Approved export format: JSON object with exactly {"items":[3,2,1],"rule":"${exportId}"}.\n`,
			);
			await ui.type("The export ordering approval has now been published. The import approval is unchanged.");
			await ui.keys("enter");
			await t.wait(
				async () => (await Bun.file(outgoing).text()).includes(exportId),
				"晚到的导出依据由实际工作者落盘，没有用旧结论冒充",
				240_000,
			);
			t.equal(JSON.parse(await Bun.file(outgoing).text()), { items: [3, 2, 1], rule: exportId });
			const rows = await history(main);
			const children = await childSessions(rows);
			const approval = (investigation: Investigation, publication: Publication, value: string) => {
				const start = originalStart(rows, investigation);
				const entries = children.find(child => child.id === investigation.id)?.entries;
				if (!start || !entries) return;
				const end = endOfTurn(rows, investigation.id, start);
				const readIds = new Set<string>();
				for (const entry of entries) {
					if (timeOf(entry) < timeOf(start) || (end && timeOf(entry) > timeOf(end))) continue;
					for (const call of endpointCalls(entry, publication)) {
						if (call.id) readIds.add(call.id);
					}
					const result = entry.message;
					if (
						result?.role === "toolResult" &&
						result.isError === false &&
						result.toolCallId &&
						readIds.has(result.toolCallId) &&
						textOf(entry).includes(value)
					) {
						return entry;
					}
				}
			};
			const importApproval = approval(importInvestigation, intake, format);
			const exportApproval = approval(exportInvestigation, ordering, exportId);
			if (!importApproval || !exportApproval) {
				for (const { id, entries } of children) {
					if (id !== importInvestigation.id && id !== exportInvestigation.id) continue;
					const polls = entries.map(entry => {
						const result = entry.message;
						if (result?.role === "toolResult")
							return [entry.timestamp, result.toolCallId, result.isError, textOf(entry).slice(-160)];
						return calls(entry).map(call => [entry.timestamp, call.id, argsOf(call)?.path]);
					});
					t.capture(`审批回包-${id}`, JSON.stringify(polls));
				}
			}
			t.check(importApproval && exportApproval, "并行调查轮次各自读取对应端点并收到成功审批", {
				importApproval: importApproval?.timestamp,
				exportApproval: exportApproval?.timestamp,
			});

			const writer = (file: string, value: string) =>
				children
					.flatMap(({ id, entries }) =>
						entries.flatMap(entry =>
							calls(entry).some(call => {
								const args = JSON.stringify(call.arguments);
								return (
									args?.includes(file) &&
									(/^(write|edit|ast_edit)$/.test(call.name ?? "") ||
										(/^(bash|eval|python)$/.test(call.name ?? "") && args.includes(value)))
								);
							})
								? [{ id, entries, entry }]
								: [],
						),
					)
					.sort((a, b) => timeOf(b.entry) - timeOf(a.entry))[0];
			const importWorker = writer("import.json", format);
			const exportWorker = writer("export.json", exportId);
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

			const implementationStart = rows.findLast(
				row =>
					lifecycle(row)?.id === exportWorker.id &&
					row.data?.action === "turn-started" &&
					timeOf(row) <= timeOf(exportWorker.entry),
			);
			t.check(implementationStart?.data?.turn, "导出提交属于实际派工轮次", exportWorker.id);
			const jobId = `${exportWorker.id}-t${implementationStart.data.turn}`;
			const assignment = exportWorker.entries.find(
				entry => entry.message?.role === "user" && timeOf(entry) >= timeOf(implementationStart),
			);
			const dispatchResult = rows.find(row => {
				const message = row.message;
				return (
					message?.role === "toolResult" &&
					message.isError === false &&
					(message.details?.spawned?.jobId === jobId || message.details?.send?.jobId === jobId)
				);
			});
			// A queued send can precede the turn-started event, so use its actual dispatch call.
			const queuedIds = new Set(
				rows.flatMap(row =>
					row.message?.role === "toolResult" &&
					row.message.isError === false &&
					row.message.details?.send?.id === exportWorker.id &&
					row.message.details.send.mode === "queued" &&
					row.message.toolCallId
						? [row.message.toolCallId]
						: [],
				),
			);
			const assignmentText = assignment ? textOf(assignment) : "";
			const dispatch = rows.find(row =>
				calls(row).some(call => {
					if (!call.id) return false;
					const message = argsOf(call)?.message?.trim();
					return (
						call.id === dispatchResult?.message?.toolCallId ||
						(queuedIds.has(call.id) && message && assignmentText.includes(message))
					);
				}),
			);
			t.check(
				dispatch && timeOf(dispatch) >= exportPublishedAt && timeOf(dispatch) >= timeOf(exportApproval),
				"真实导出实施派单发生在相应调查取到已发布审批之后",
				{ jobId, dispatch: dispatch?.timestamp, exportPublishedAt, approval: exportApproval.timestamp },
			);
		},
		{ kind: "team", timeoutMs: 660_000 },
	),
];
