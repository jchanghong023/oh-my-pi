import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage, AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { CompactFileDiff, type CompactDiffContext } from "@oh-my-pi/pi-coding-agent/modes/compact-file-diff";
import type { ToolExecutionUpdateEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { JOB_RESULT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { UiNode } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { EditTool } from "../../src/edit";
import * as lspConfig from "../../src/lsp/config";
import { WriteTool } from "../../src/tools/write";
import { resultText, toolSession } from "../helpers/Ucodingagen27";
import type { BashToolDetails } from "../../src/tools/details/bash";
import type { EvalToolDetails } from "../../src/tools/details/eval";
import { FileChanges } from "../../src/tools/file-changes";
import { initTheme } from "../../src/ui/theme/service";
import { createAssistantMessage } from "../helpers/agent-session-setup";

function makeDiff(
	availableRows: () => number,
	messages: readonly AgentMessage[] = [],
	updates: readonly ToolExecutionUpdateEvent[] = [],
	sessionManager = SessionManager.inMemory(process.cwd()),
	focus?: { node?: UiNode; agentId?: string },
	expandKey: () => string = () => "Ctrl+O",
): CompactFileDiff {
	const field = new UiNode("editor", {});
	const ctx: CompactDiffContext = {
		displayMode: "compact",
		focusedAgentId: focus?.agentId,
		viewSession: {
			sessionManager,
			agent: { state: { messages } },
			activeToolExecutionUpdates: () => updates,
		},
		shell: { size: () => ({ columns: 80, rows: 30 }), focused: () => focus?.node ?? field },
		composer: { field, completing: () => false },
		hyperlinks: () => true,
	};
	return new CompactFileDiff(ctx, availableRows, () => sessionManager.branchNavigationRevision, undefined, expandKey);
}

function editEvent(id: string, file: string, diff = "@@ -1 +1 @@\n-old\n+new\n") {
	return {
		type: "tool_execution_end" as const,
		toolCallId: id,
		toolName: "edit",
		isError: false,
		result: { content: [], details: { path: file, op: "update", diff } },
	};
}

function deliver(diff: CompactFileDiff, event: Parameters<CompactFileDiff["noteResultArrival"]>[0]): void {
	diff.noteResultArrival(event);
	diff.observe(event);
}

function toolCall(event: { toolCallId: string; toolName: string }) {
	return { type: "toolCall", id: event.toolCallId, name: event.toolName, arguments: {} } as const;
}

function declare(diff: CompactFileDiff, messages: AgentMessage[], ...content: AssistantMessage["content"]): void {
	const message: AssistantMessage = {
		...createAssistantMessage(""),
		content,
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: messages.length + 1,
	};
	messages.push(message);
	deliver(diff, { type: "message_end", message });
}

function resultMessage(
	event: Extract<Parameters<CompactFileDiff["observe"]>[0], { type: "tool_execution_end" }>,
	timestamp: number,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		content: event.result.content,
		details: event.result.details,
		isError: event.isError ?? false,
		timestamp,
	};
}

function text(diff: CompactFileDiff): string {
	return Bun.stripANSI(diff.render(80).join("\n"));
}

async function fileChangeDispatch(file: string, before: string | null, after: string | null) {
	const changes = new FileChanges();
	changes.add({ path: path.resolve(file), before, after });
	return (await changes.details()).changes![0]!;
}

describe("CompactFileDiff live rendering", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["write", "edit", "magic", "failed write", "solution refusal"] as const)(
		"shows earlier writes after a final %s formats the batch, live and on replay",
		async last => {
			initTheme();
			using tmp = TempDir.createSync("compact-format-");
			const settings = Settings.isolated({
				"lsp.enabled": true,
				"lsp.formatOnWrite": true,
				"lsp.diagnosticsOnWrite": false,
				"lsp.diagnosticsOnEdit": false,
				...(last === "magic" && { "edit.mode": "magic" }),
			});
			const session = toolSession(tmp.path(), { enableLsp: true, settings });
			const firstPath = last === "solution refusal" ? "docs/areq/IR-1/SR-001/proposal.md" : "first.ts";
			if (last === "solution refusal") {
				session.getVibeModeState = () => ({ enabled: true, workModeId: "solution" });
			}
			if (last === "magic") {
				const model = buildModel({
					id: "test-apply",
					name: "Test Apply",
					api: "openai-responses",
					provider: "llama.cpp",
					baseUrl: "http://127.0.0.1:1/v1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 4096,
					maxTokens: 1024,
				});
				settings.setModelRole("smol", "llama.cpp/test-apply");
				session.modelRegistry = {
					getAvailable: () => [model],
					getApiKey: async () => "test-key",
					resolver: () => async () => "test-key",
				} as unknown as ModelRegistry;
				vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, { messages }) =>
					messages.length > 1
						? createAssistantMessage("DONE")
						: {
								...createAssistantMessage(""),
								stopReason: "toolUse",
								content: [
									{
										type: "toolCall",
										id: "replace",
										name: "replace",
										arguments: { old_string: "= 2", new_string: "= 3" },
									},
								],
							},
				);
				for (const file of ["left.ts", "right.ts"]) await Bun.write(tmp.join(file), "export const other = 2;\n");
			}
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
				[
					"formatter",
					{
						command: "test-formatter",
						fileTypes: ["ts", "md"],
						rootMarkers: [],
						createClient: () => ({
							format: async (_path, content) => content.replace("value=1", "value = 1;"),
							lint: async () => [],
						}),
					},
				],
			]);
			const lastTool = last === "write" || last === "failed write" ? "write" : "edit";
			const toolCalls = [
				{ id: "first", name: "write" },
				{ id: "last", name: lastTool },
			];
			const context = (index: number) =>
				({ toolCall: { batchId: tmp.path(), index, total: 2, toolCalls } }) as AgentToolContext;
			const tool = new WriteTool(session);
			const content = [...Array.from({ length: 11 }, (_, i) => `// line ${i + 1}`), "const value=1"].join("\n");
			const messages: AgentMessage[] = [{ role: "user", content: "Write files", timestamp: 1 }];
			let available = 30;
			const live = makeDiff(() => available, messages);
			const first = await tool.execute("first", { path: firstPath, content }, undefined, undefined, context(0));
			const start = { type: "tool_execution_end", toolCallId: "first", toolName: "write", result: first } as const;
			deliver(live, start);
			messages.push(resultMessage(start, 2));
			expect(text(live)).toMatch(/12\s+const value=1/);
			const lastPath = "last.ts";
			if (last === "failed write") await fs.mkdir(tmp.join(lastPath));
			const result =
				lastTool === "write"
					? await tool.execute(
							"last",
							{ path: lastPath, content: "const other = 2;" },
							undefined,
							undefined,
							context(1),
						)
					: last === "magic"
						? await new EditTool(session).execute(
								"last",
								{ input: "# left.ts\n- Replace 2 with 3.\n# right.ts\n- Replace 2 with 3." },
								undefined,
								undefined,
								context(1),
							)
						: await new EditTool(session, "patch").execute(
								"last",
								{ path: lastPath, edits: [{ op: "create", diff: "+const other = 2;" }] },
								undefined,
								undefined,
								context(1),
							);
			const isError = last === "failed write" || last === "solution refusal";
			expect(result.isError === true).toBe(isError);
			if (last === "failed write") {
				expect(resultText(result)).toContain(lastPath);
				expect((await fs.stat(tmp.join(lastPath))).isDirectory()).toBe(true);
			} else if (last === "solution refusal") {
				expect(resultText(result)).toContain("Solution mode:");
				expect(await Bun.file(tmp.join(lastPath)).exists()).toBe(false);
			} else if (last === "magic") {
				for (const file of ["left.ts", "right.ts"]) {
					expect(await Bun.file(tmp.join(file)).text()).toBe("export const other = 3;\n");
				}
			}
			const end = { type: "tool_execution_end", toolCallId: "last", toolName: lastTool, result, isError } as const;
			deliver(live, end);
			expect(await Bun.file(tmp.join(firstPath)).text()).toBe(content.replace("value=1", "value = 1;"));
			expect(text(live)).toMatch(/12\s+const value = 1;/);
			live.restore(messages);
			expect(text(live)).toMatch(/12\s+const value = 1;/);
			messages.push(resultMessage(end, 3));
			const replay = makeDiff(() => 30, messages);
			replay.restore(structuredClone(messages));
			expect(text(replay)).toBe(text(live));
			available = 8;
			expect(live.render(80).length).toBeLessThanOrEqual(available);
			expect(text(live)).not.toContain("const value = 1;");
		},
	);

	it.each([0, 11_000])("drops a reverted edit after a formatting flush (%i padding lines)", async lines => {
		initTheme();
		using tmp = TempDir.createSync("compact-format-edit-");
		const session = toolSession(tmp.path(), {
			enableLsp: true,
			settings: Settings.isolated({
				"lsp.enabled": true,
				"lsp.formatOnWrite": true,
				"lsp.diagnosticsOnWrite": false,
				"lsp.diagnosticsOnEdit": false,
			}),
		});
		const padding = "// unchanged\n".repeat(lines);
		const original = `const value = 1;\n${padding}`;
		const submitted = `const value=1;\n${padding}`;
		await Bun.write(tmp.join("first.ts"), original);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			[
				"formatter",
				{
					command: "test-formatter",
					fileTypes: ["ts"],
					rootMarkers: [],
					createClient: () => ({
						format: async (_path, content) => (content === submitted ? original : content),
						lint: async () => [],
					}),
				},
			],
		]);
		const toolCalls = [
			{ id: "first", name: "edit" },
			{ id: "last", name: "write" },
		];
		const context = (index: number) =>
			({ toolCall: { batchId: tmp.path(), index, total: 2, toolCalls } }) as AgentToolContext;
		const messages: AgentMessage[] = [{ role: "user", content: "Edit and write files", timestamp: 1 }];
		const live = makeDiff(() => 30, messages);
		const first = await new EditTool(session, "replace").execute(
			"first",
			{ path: "first.ts", old_string: "const value = 1;", new_string: "const value=1;" },
			undefined,
			undefined,
			context(0),
		);
		const start = { type: "tool_execution_end", toolCallId: "first", toolName: "edit", result: first } as const;
		deliver(live, start);
		messages.push(resultMessage(start, 2));
		expect(text(live)).toContain("const value=1;");
		const last = await new WriteTool(session).execute(
			"last",
			{ path: "last.ts", content: "const other = 2;" },
			undefined,
			undefined,
			context(1),
		);
		const end = { type: "tool_execution_end", toolCallId: "last", toolName: "write", result: last } as const;
		deliver(live, end);
		expect(await Bun.file(tmp.join("first.ts")).text()).toBe(original);
		expect(text(live)).not.toContain("first.ts");
		expect(text(live)).toContain("const other = 2;");
		messages.push(resultMessage(end, 3));
		const replay = makeDiff(() => 30, messages);
		replay.restore(structuredClone(messages));
		expect(text(replay)).toBe(text(live));
	});

	it("distinguishes partial totals from writes and keeps the current file visible while paging", () => {
		initTheme();
		let available = 1;
		const diff = makeDiff(() => available);
		deliver(diff, editEvent("first", "first.ts"));
		deliver(diff, {
			...editEvent("second", "second.ts"),
			toolName: "write",
			result: {
				content: [],
				details: { resolvedPath: "second.ts", filePreview: { content: "written_value\n".repeat(20) } },
			},
		});
		expect(text(diff)).toContain("修改 1 · 写入 1 +1/-1（部分统计）");
		expect(Bun.stripANSI(diff.render(10)[0]!)).toContain("2 项变更");
		available = 4;
		diff.toggle();
		expect(text(diff)).toContain("first.ts · 1/2");
		diff.handleKey("end");
		expect(text(diff)).toContain("second.ts · 2/2 · 21–23/23 · 整批 28–30/30 · PgUp/PgDn · Esc");
		expect(Bun.stripANSI(diff.render(40).at(-1)!)).toContain("second.ts · 2/2 · 21–23/23 · Esc");
		expect(Bun.stripANSI(diff.render(20).at(-1)!)).toContain("second.ts");

		diff.handleKey("pageUp");
		available = 1;
		const onlyRow = text(diff);
		expect(onlyRow).toContain("written_value");
		expect(onlyRow).not.toMatch(/\n|PgUp|Esc/);
	});
	it("draws the upstream card by default and caps it to the rows", () => {
		initTheme();
		const relative = "packages/long-project-name/src/components/parser/a.ts";
		const file = path.resolve(relative);
		const diff = makeDiff(() => 8);

		// The empty turn renders first and must not consume the default card.
		expect(diff.render(80)).toEqual([]);

		deliver(diff, editEvent("1", file, "@@ -1 +1 @@\n-old\n+new\n"));
		const folded = Bun.stripANSI(diff.render(80).join("\n"));
		expect(folded).toContain("Edit:");
		expect(folded).toContain("+1/-1");
		expect(folded).toContain("new");
		expect(folded).toContain("…/parser/a.ts");
		expect(diff.toggle()).toBe(true);
		expect(text(diff)).toContain(relative);

		const long = `@@ -1,60 +1,60 @@\n${Array.from({ length: 60 }, (_, i) => `+line ${i}`).join("\n")}\n`;
		const clipped = makeDiff(() => 2);
		deliver(clipped, editEvent("clipped", path.resolve("clipped.ts"), long));
		const clippedRows = text(clipped).split("\n");
		expect(clippedRows).toHaveLength(2);
		expect(clippedRows[0]).toContain("Edit:");
		const longName = "component-".repeat(5) + "detail.ts";
		const crowded = makeDiff(() => 2);
		deliver(crowded, editEvent("crowded", path.resolve(longName), long));
		expect(text(crowded).split("\n")[0]).toContain("detail.ts");
		expect(text(crowded).split("\n")[0]).toContain("+60");

		const wider = makeDiff(() => 3);
		deliver(wider, editEvent("wider", path.resolve("clipped.ts"), long));
		expect(clippedRows).toEqual(
			text(wider)
				.split("\n")
				.filter(row => row.trim().length > 0)
				.slice(0, 2),
		);

		let available = 8;
		const tall = makeDiff(() => available);
		deliver(tall, editEvent("2", path.resolve("b.ts"), long));
		deliver(tall, editEvent("3", path.resolve("c.ts"), long));
		expect(tall.render(80).length).toBeLessThanOrEqual(available);
		expect(text(tall)).toContain("Ctrl+O 展开");
		expect(text(tall)).toMatch(/Edit:.*b\.ts[\s\S]*Edit:.*c\.ts/);

		deliver(tall, editEvent("4", path.resolve("d.ts"), long));
		available = 2;
		expect(text(tall)).toMatch(/另有 2 个文件\n.*Edit:.*d\.ts/);
		available = 1;
		expect(text(tall)).toBe("3 项变更 · 修改 3 +180/-0 · Ctrl+O 展开");
	});

	it("uses the live area's spare rows instead of folding a long edit preview", () => {
		initTheme();
		const additions = Array.from({ length: 45 }, (_, i) => `+SPARE_PREVIEW_ROW_${i}`);
		const long = `@@ -1,45 +1,45 @@\n${additions.join("\n")}\n`;
		const diff = makeDiff(() => 60);
		deliver(diff, editEvent("spare-preview", path.resolve("spare-preview.ts"), long));

		const shown = text(diff);
		expect(shown).toContain("SPARE_PREVIEW_ROW_44");
		expect(shown).not.toContain("Ctrl+O 展开");
		expect(shown).not.toContain("more line");
	});

	it("keeps edits together through thinking and ineffective edits, but starts a new batch after a search", () => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Edit and search", timestamp: 1 }];
		const live = makeDiff(() => 30, messages);
		const first = editEvent("first", path.resolve("first.ts"));
		const second = editEvent("second", path.resolve("second.ts"));
		const invalid = editEvent("failed", path.resolve("ineffective.ts"));
		deliver(live, first);
		const original = text(live);
		expect(original).toContain("first.ts");

		declare(live, messages, { type: "thinking", thinking: "Reviewing the edits" });
		for (const attempt of [
			{ ...invalid, isError: true },
			{
				...invalid,
				toolCallId: "failed-delete",
				toolName: "delete",
				isError: true,
				result: { content: [{ type: "text" as const, text: "File not found" }], details: {} },
			},
			{
				...invalid,
				toolCallId: "cancelled",
				result: { ...invalid.result, details: { ...invalid.result.details, cancelled: true } },
			},
			editEvent("empty", path.resolve("ineffective.ts"), ""),
		]) {
			deliver(live, attempt);
			expect(text(live)).toBe(original);
		}
		deliver(live, second);
		const batch = text(live);
		expect(batch).toMatch(/Edit:.*first\.ts[\s\S]*Edit:.*second\.ts/);

		// No declaration or end event: a start alone still records the separator.
		deliver(live, { type: "tool_execution_start", toolCallId: "search", toolName: "grep", args: {} });
		deliver(live, editEvent("empty-after-search", path.resolve("ineffective.ts"), ""));
		expect(text(live)).toBe(batch);
		deliver(live, editEvent("next", path.resolve("next.ts")));
		expect(text(live)).toContain("next.ts");
		expect(text(live)).not.toMatch(/first\.ts|second\.ts|ineffective\.ts/);
	});

	it("keeps the preview expanded but returns to the first line when a new batch replaces a scrolled batch", () => {
		initTheme();
		const diff = makeDiff(() => 4);
		const changes = `@@ -1 +1,20 @@\n-old\n${Array.from({ length: 20 }, (_, i) => `+line ${i + 1}\n`).join("")}`;
		deliver(diff, editEvent("old", "old-batch.ts", changes));
		diff.toggle();
		expect(text(diff)).toContain("old-batch.ts · 1/1 · 1–");
		diff.handleKey("end");
		expect(text(diff)).toContain("line 20");

		deliver(diff, { type: "tool_execution_start", toolCallId: "search", toolName: "grep", args: {} });
		expect(text(diff)).toContain("line 20");
		deliver(diff, editEvent("new", "new-batch.ts", changes));

		const preview = text(diff);
		expect(preview).toContain("new-batch.ts · 1/1 · 1–");
		expect(preview).not.toContain("old-batch.ts");
	});

	it("uses declared order for parallel edits and restores only the latest batch including unpersisted results", () => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Edit, search, then edit again", timestamp: 1 }];
		const live = makeDiff(() => 30, messages);
		const a = editEvent("a", path.resolve("old-batch.ts"));
		const b = editEvent("b", path.resolve("new-first.ts"));
		const c = editEvent("c", path.resolve("new-second.ts"));
		const grep = {
			type: "tool_execution_end",
			toolCallId: "search",
			toolName: "grep",
			result: { content: [] },
			isError: false,
		} as const;
		declare(live, messages, toolCall(a), toolCall(grep), toolCall(b), toolCall(c));

		deliver(live, b);
		const firstNew = text(live);
		expect(firstNew).toContain("new-first.ts");
		deliver(live, a);
		expect(text(live)).toBe(firstNew);
		deliver(live, grep);
		deliver(live, c);
		const latest = text(live);
		expect(latest).toMatch(/Edit:.*new-first\.ts[\s\S]*Edit:.*new-second\.ts/);
		expect(latest).not.toContain("old-batch.ts");

		live.restore(messages); // A, B and C are all still live-only.
		expect(text(live)).toBe(latest);
		messages.push(resultMessage(a, 3), resultMessage(grep, 4), resultMessage(b, 5));
		live.restore(messages); // C must still follow B without a second copy of B.
		expect(text(live)).toBe(latest);
		messages.push(resultMessage(c, 6));
		const read = { ...grep, toolCallId: "final-read", toolName: "read" };
		declare(live, messages, toolCall(read));
		deliver(live, read);
		messages.push(resultMessage(read, 8));
		expect(text(live)).toBe(latest);

		const replay = makeDiff(() => 30, messages);
		replay.restore(messages);
		expect(text(replay)).toBe(latest);
	});

	it("preserves the one-row change summary without advertising a disabled expand key", () => {
		initTheme();
		const live = makeDiff(
			() => 1,
			[],
			[],
			undefined,
			undefined,
			() => "",
		);
		deliver(live, editEvent("parser", path.resolve("parser.ts")));
		expect(text(live)).toMatch(/修改.*parser\.ts.*\+1\/-1/);
		expect(text(live)).not.toMatch(/Ctrl\+O|展开/);
	});

	it("replaces the old batch as soon as a write follows a streamed hosted fetch", () => {
		initTheme();
		const messages: AgentMessage[] = [
			{ role: "user", content: "Write, fetch documentation, then write", timestamp: 1 },
		];
		const live = makeDiff(() => 30, messages);
		const before = { ...editEvent("before", path.resolve("before-fetch.ts")), toolName: "write" };
		const after = { ...editEvent("after", path.resolve("after-fetch.ts")), toolName: "write" };
		const fetch = { toolCallId: "hosted-fetch", toolName: "web_fetch" };

		deliver(live, before);
		const streamedCall = (call: typeof fetch) => ({ ...toolCall(call), [kCursorExecResolved]: true as const });
		const announcement = {
			...createAssistantMessage(""),
			content: [streamedCall(before), streamedCall(fetch)],
			timestamp: 2,
		};
		deliver(live, {
			type: "message_update",
			message: announcement,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial: announcement },
		});
		expect(text(live)).toContain("before-fetch.ts"); // A boundary alone does not clear the preview.
		deliver(live, after);
		const current = text(live);
		expect(current).toContain("after-fetch.ts");
		expect(current).not.toContain("before-fetch.ts");

		declare(live, messages, toolCall(before), toolCall(fetch), toolCall(after));
		messages.push(resultMessage(before, 3), resultMessage(after, 4));
		const replay = makeDiff(() => 30, messages);
		replay.restore(messages);
		expect(text(replay)).toBe(current);
	});

	it("replaces the previous batch with the files a partially rejected Sloppy edit actually wrote", async () => {
		initTheme();
		using tmp = TempDir.createSync("compact-partial-edit-");
		await Bun.write(tmp.join("written.ts"), "const b = 1;\n");
		await Bun.write(tmp.join("rejected.ts"), "const c = 1;\n");
		const messages: AgentMessage[] = [{ role: "user", content: "Edit, read, then edit again", timestamp: 1 }];
		const manager = SessionManager.inMemory(tmp.path());
		const live = makeDiff(() => 30, messages, [], manager);
		const old = editEvent("old", tmp.join("previous.ts"));
		const read = { toolCallId: "separator", toolName: "read" };
		const call = { toolCallId: "partial-edit", toolName: "edit" };
		declare(live, messages, toolCall(old), toolCall(read), toolCall(call));
		deliver(live, old);
		expect(text(live)).toContain("previous.ts");

		const result = await new EditTool(toolSession(tmp.path()), "sloppy").execute(call.toolCallId, {
			input: [
				"@@:open written.ts",
				"@@:find",
				"const b = 1;",
				"@@:rep",
				"const b = 2;",
				"@@:open rejected.ts",
				"@@:find",
				"no match",
				"@@:rep",
				"const c = 2;",
			].join("\n"),
		});
		expect(result.isError).toBe(true);
		expect(await Bun.file(tmp.join("written.ts")).text()).toBe("const b = 2;\n");
		expect(await Bun.file(tmp.join("rejected.ts")).text()).toBe("const c = 1;\n");
		const partial = { type: "tool_execution_end", ...call, isError: true, result } as const;
		deliver(live, partial);
		const current = text(live);
		expect(current).toMatch(/written\.ts[\s\S]*const b = 2/);
		expect(current).not.toMatch(/previous\.ts|rejected\.ts/);

		messages.push(resultMessage(old, 3), resultMessage(partial, 4));
		const replay = makeDiff(() => 30, messages, [], manager);
		replay.restore(messages);
		expect(text(replay)).toBe(current);
	});

	it.each([
		["line count", "old\n".repeat(130), "new\n".repeat(130), "已省略差异预览"],
		["text size", "x".repeat(70 * 1024) + "\n", "new\n", "差异预览已截断"],
	])("does not total an oversized diff (%s) live or on rebuild", async (_kind, before, after, notice) => {
		initTheme();
		const prompt: AgentMessage = { role: "user", content: "Replace the file", timestamp: 1 };
		const result: ToolResultMessage<BashToolDetails> = {
			role: "toolResult",
			toolCallId: "large-edit",
			toolName: "bash",
			isError: false,
			content: [],
			timestamp: 2,
			details: { changes: [await fileChangeDispatch("large-file.ts", before, after)] },
		};
		let rows = 1;
		const live = makeDiff(() => rows, [prompt]);
		deliver(live, {
			type: "tool_execution_end",
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			result,
			isError: false,
		});
		const rebuilt = makeDiff(() => rows, [prompt, result]);
		rebuilt.restore([prompt, result]);
		for (const view of [live, rebuilt]) {
			expect(text(view)).toContain("修改 large-file.ts");
			expect(text(view)).not.toMatch(/\+\d+\/-\d+/);
		}
		rows = 10;
		expect(text(live)).toContain(notice);
		expect(text(rebuilt)).toBe(text(live));
	});

	it("shows nested edits and Bash and Eval filesystem diffs once in live and rebuilt views", async () => {
		initTheme();
		const prompt = { role: "user", content: "Edit through Bash", timestamp: 1 } as const;
		const result: ToolResultMessage<BashToolDetails> = {
			role: "toolResult",
			toolCallId: "bash-1",
			toolName: "bash",
			content: [{ type: "text", text: "@@ -1 +1 @@\n-old\n+SHELL_STDOUT" }],
			isError: true,
			timestamp: 2,
			details: {
				exitCode: 1,
				toolCommands: [
					{ tool: "edit", mode: "execute", exitCode: 0, inner: fileReport("FIRST_NESTED") },
					{ tool: "edit", mode: "help", exitCode: 0, inner: fileReport("HELP_ONLY") },
					{ tool: "edit", mode: "execute", exitCode: 1, inner: fileReport("FAILED_NESTED") },
					{ tool: "apply_patch", mode: "execute", exitCode: 0, inner: fileReport("SECOND_NESTED") },
				],
				changes: [
					await fileChangeDispatch("same-file.ts", "old\n", "SHELL_CHANGE\n"),
					{ tool: "edit", mode: "execute", exitCode: 0, inner: { ...fileReport("FIRST_NESTED"), op: undefined } },
					await fileChangeDispatch("old-file.ts", "MOVED_CONTENT\n", null),
					await fileChangeDispatch("new-file.ts", null, "MOVED_CONTENT\n"),
				],
			},
		};
		const evalResult: ToolResultMessage<EvalToolDetails> = {
			role: "toolResult",
			toolCallId: "eval-1",
			toolName: "eval",
			content: [{ type: "text", text: "@@ -1 +1 @@\n-old\n+EVAL_STDOUT" }],
			isError: false,
			timestamp: 3,
			details: { changes: [await fileChangeDispatch("eval-file.ts", null, "EVAL_CHANGE\n")] },
		};
		function fileReport(marker: string) {
			return { path: path.resolve("same-file.ts"), op: "update", diff: `@@ -1 +1 @@\n-old\n+${marker}\n` };
		}

		const messages: AgentMessage[] = [prompt];
		const live = makeDiff(() => 30, messages);
		const event = {
			type: "tool_execution_end" as const,
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			result: { content: result.content, details: result.details },
			isError: result.isError,
		};
		const evalEvent = {
			type: "tool_execution_end" as const,
			toolCallId: evalResult.toolCallId,
			toolName: evalResult.toolName,
			result: evalResult,
			isError: evalResult.isError,
		};
		deliver(live, event);
		deliver(live, event);
		deliver(live, evalEvent);
		deliver(live, evalEvent);
		const liveText = text(live);
		expect(liveText.match(/Edit:/g)).toHaveLength(3);
		expect(liveText).toContain("FIRST_NESTED");
		expect(liveText).toContain("SECOND_NESTED");
		expect(liveText).toContain("SHELL_CHANGE");
		expect(liveText).toMatch(/Delete:.*old-file\.ts/);
		expect(liveText).toMatch(/Write:.*new-file\.ts/);
		expect(liveText.match(/Write:.*eval-file\.ts/g)).toHaveLength(1);
		expect(liveText).toContain("EVAL_CHANGE");
		expect(liveText).toContain("MOVED_CONTENT");
		expect(liveText).not.toContain("Move:");
		expect(liveText).not.toContain("FAILED_NESTED");
		expect(liveText).not.toContain("HELP_ONLY");
		expect(liveText).not.toContain("SHELL_STDOUT");
		expect(liveText).not.toContain("EVAL_STDOUT");

		live.restore(messages);
		expect(text(live)).toBe(liveText);
		messages.push(result, evalResult);
		live.restore(messages);
		deliver(live, event);
		deliver(live, evalEvent);
		expect(text(live)).toBe(liveText);

		const replay = makeDiff(() => 30, messages);
		replay.restore(messages);
		expect(text(replay)).toBe(liveText);
	});

	it("shows one write card when bash reports the same new file through nested and snapshot dispatches", async () => {
		initTheme();
		const target = path.resolve("nested-write.ts");
		const prompt: AgentMessage = { role: "user", content: "Write through Bash", timestamp: 1 };
		const result: ToolResultMessage<BashToolDetails> = {
			role: "toolResult",
			toolCallId: "bash-write",
			toolName: "bash",
			content: [],
			isError: false,
			timestamp: 2,
			details: {
				toolCommands: [
					{
						tool: "write",
						mode: "execute",
						exitCode: 0,
						args: { path: target, content: "NESTED\n" },
						inner: { resolvedPath: target, filePreview: { content: "NESTED\n", truncated: false } },
					},
				],
				changes: [
					await fileChangeDispatch("nested-write.ts", null, "NESTED\n"),
					{
						tool: "write",
						mode: "execute",
						exitCode: 0,
						args: { path: target, content: "APPENDED\n" },
						inner: { resolvedPath: target },
					},
					await fileChangeDispatch("shell-write.ts", null, "SHELL\n"),
				],
			},
		};
		let available = 1;
		const diff = makeDiff(() => available, [prompt]);
		deliver(diff, {
			type: "tool_execution_end",
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			result,
			isError: false,
		});
		expect(text(diff)).toBe("3 项变更 · 新增 3 · Ctrl+O 展开");
		available = 30;
		expect(text(diff).match(/Write:.*nested-write\.ts/g)).toHaveLength(2);
		expect(text(diff).match(/Write:.*shell-write\.ts/g)).toHaveLength(1);
		expect(text(diff)).toContain("NESTED");
		expect(text(diff)).toContain("APPENDED");
		expect(text(diff)).toContain("SHELL");
	});

	it.each(["bash", "eval"] as const)("does not split the batch while %s is pending", async toolName => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Change files concurrently", timestamp: 1 }];
		const live = makeDiff(() => 30, messages);
		const first = editEvent("first", "before.ts");
		const pending = { ...editEvent("pending", "pending.ts"), toolName };
		const later = {
			...editEvent("later", "after.ts"),
			toolName,
			result: { content: [], details: { changes: [await fileChangeDispatch("after.ts", "old\n", "new\n")] } },
		};
		declare(live, messages, toolCall(first), toolCall(pending), toolCall(later));

		deliver(live, first);
		deliver(live, later);
		expect(text(live)).toMatch(/before\.ts[\s\S]*after\.ts/);

		deliver(live, { ...pending, result: { content: [] } });
		expect(text(live)).toContain("after.ts");
		expect(text(live)).not.toContain("before.ts");
	});

	it("keeps the previous batch after a formatted-away Cursor edit until a native deletion succeeds", async () => {
		initTheme();
		using tmp = TempDir.createSync("compact-cursor-");
		const changes = new FileChanges();
		const settings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"lsp.enabled": true,
			"lsp.formatOnWrite": true,
			"lsp.diagnosticsOnWrite": false,
		});
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			[
				"formatter",
				{
					command: "test-formatter",
					fileTypes: ["ts"],
					rootMarkers: [],
					createClient: () => ({ format: async () => "const value = 1;\n", lint: async () => [] }),
				},
			],
		]);
		const session = toolSession(tmp.path(), {
			settings,
			enableLsp: true,
			recordFileChange: change => changes.add(change),
		});
		const messages: AgentMessage[] = [{ role: "user", content: "Edit, then delete", timestamp: 1 }];
		let rows = 10;
		const live = makeDiff(() => rows, messages, [], SessionManager.inMemory(tmp.path()));
		const cursor = new CursorExecHandlers({
			cwd: tmp.path(),
			tools: new Map([["write", new WriteTool(session) as unknown as AgentTool]]),
			allowDirectFileMutation: true,
			getToolContext: () => ({ settings }) as AgentToolContext,
			emitEvent: event => {
				if (event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
				deliver(live, event);
			},
		});
		const edited = tmp.join("formatted.ts");
		await Bun.write(edited, "const value = 1;\n");
		await Bun.write(tmp.join("gone.ts"), "gone\n");
		deliver(live, editEvent("first", "old-batch.ts"));
		deliver(live, { ...editEvent("read", "old-batch.ts"), toolName: "read", result: { content: [] } });
		const result = await cursor.write(
			{
				toolCallId: "format",
				path: edited,
				fileText: "const value=1\n",
				returnFileContentAfterWrite: false,
				fileBytes: new Uint8Array(),
			},
			{ editMaterialization: true },
		);
		expect(result.isError).toBe(false);
		expect(await Bun.file(edited).text()).toBe("const value = 1;\n");
		expect(text(live)).toContain("old-batch.ts");
		expect(text(live)).not.toContain("formatted.ts");

		const removed = await cursor.delete({ toolCallId: "remove", path: "gone.ts" });
		expect(removed.isError).toBe(false);
		expect(text(live)).toMatch(/Delete:.*gone\.ts/);
		expect(text(live)).not.toContain("old-batch.ts");
		rows = 1;
		expect(text(live)).toContain("删除 gone.ts");
		expect(text(live)).not.toMatch(/\+\d+\/-\d+/);
	});

	it("retains file position, omission count, line range and exit key with a long name at 40 columns", async () => {
		initTheme();
		const changes = new FileChanges();
		for (let i = 0; i < 35; i++) {
			changes.add({ path: path.resolve(i ? `item-${i}.ts` : "long-filename.ts"), before: null, after: "one" });
		}
		const diff = makeDiff(() => 4);
		deliver(diff, {
			type: "tool_execution_end",
			toolCallId: "many",
			toolName: "eval",
			result: { content: [], details: await changes.details() },
			isError: false,
		});
		diff.toggle();
		const navigation = Bun.stripANSI(diff.render(40).at(-1)!);
		expect(navigation).toMatch(/name\.ts · 1\/32 · 省略 3 · 1–3\/3 · Esc$/);
		expect(Bun.stringWidth(navigation)).toBeLessThanOrEqual(40);
	});

	it("labels the known line counts when a command changed other files outside the preview", async () => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Make changes", timestamp: 1 }];
		let rows = 1;
		const diff = makeDiff(() => rows, messages);
		const event = {
			type: "tool_execution_end" as const,
			toolCallId: "batch-edit",
			toolName: "bash",
			result: {
				content: [],
				details: {
					changes: [await fileChangeDispatch("known.ts", "old\n", "new\n")],
					changesOmitted: 3,
				},
			},
			isError: false,
		};
		deliver(diff, event);
		const expected = "已预览 1 项 · 文件记录省略 3 项 · 修改 1 +1/-1（部分统计）";
		expect(text(diff)).toContain(expected);
		messages.push(resultMessage(event, 2));
		diff.restore(messages);
		expect(text(diff)).toContain(expected);
		rows = 10;
		diff.toggle();
		expect(text(diff)).toMatch(/known\.ts · 1\/1 · 文件记录省略 3 项.*Esc/);
		expect(Bun.stripANSI(diff.render(40).at(-1)!)).toMatch(/known\.ts · 1\/1 · 省略 3.*Esc/);
	});

	it.each(["user", "agent"] as const)("restores a recorded write from a %s prompt as submitted text", attribution => {
		initTheme();
		const session = SessionManager.inMemory(process.cwd());
		const name = "local://notes.md";
		const target = resolveLocalUrlToPath(name, {
			getSessionId: () => session.getSessionId(),
			getArtifactsDir: () => session.getArtifactsDir(),
		});
		const messages: AgentMessage[] = [{ role: "user", attribution, content: "Save notes", timestamp: 1 }];
		const worker = attribution === "agent" ? { agentId: "worker" } : undefined;
		const replay = makeDiff(() => 10, messages, [], session, worker);
		const write = {
			...editEvent("old-write", target),
			toolName: "write",
			result: { content: [], details: { resolvedPath: target } },
		};
		declare(replay, messages, { ...toolCall(write), arguments: { path: name, content: "Dev notes\n" } });
		messages.push(resultMessage(write, 3));
		replay.restore(messages);
		expect(text(replay)).toMatch(/Write:.*notes\.md[\s\S]*Dev notes/);
		expect(text(replay)).toContain("提交原文（未记录最终文件内容）");
	});

	it("expands the diff when another widget holds focus", () => {
		initTheme();
		const focus: { node?: UiNode } = {};
		const diff = makeDiff(() => 4, [], [], undefined, focus);
		deliver(diff, editEvent("focus", path.resolve("focus.ts")));
		focus.node = new UiNode("input", { text: "", cursor: 0 });
		diff.toggle();
		expect(text(diff)).toContain("focus.ts · 1/1");
	});

	it.each(["bash", "eval"] as const)(
		"shows only settled %s frames live and rebuilds them from a running return",
		async toolName => {
			initTheme();
			const messages: AgentMessage[] = [{ role: "user", content: "Start a job", timestamp: 1 }];
			const updates: ToolExecutionUpdateEvent[] = [];
			const live = makeDiff(() => 30, messages, updates);
			const { start, running, end, settled, progress } = await backgroundJob(toolName);

			deliver(live, start);
			deliver(live, end);
			messages.push(running);
			updates.push(progress);
			deliver(live, progress);
			expect(text(live)).toBe("");
			live.restore(messages);
			expect(text(live)).toBe("");

			updates[0] = settled;
			deliver(live, settled);
			const finalText = text(live);
			expect(finalText).toContain("SETTLED_CHANGE");
			expect(finalText).not.toContain("RUNNING_CHANGE");
			expect(finalText.match(/Edit:/g)).toHaveLength(1);
			live.restore(messages);
			deliver(live, settled);
			expect(text(live)).toBe(finalText);

			const rebuilt = makeDiff(() => 30, messages, updates);
			rebuilt.restore(messages);
			expect(text(rebuilt)).toBe(finalText);

			const noDiff = {
				...end,
				toolCallId: `${toolName}-no-diff`,
				result: { content: [{ type: "text", text: "@@ -1 +1 @@\n-old\n+Only stdout" }] },
			};
			deliver(live, noDiff);
			expect(text(live)).toBe(finalText);
			const next = editEvent("next", path.resolve("after-job.ts"));
			deliver(live, next);
			const latest = text(live);
			expect(latest).toContain("after-job.ts");
			expect(latest).not.toContain("job-file.ts");
			messages.push(resultMessage(noDiff, 3), resultMessage(next, 4));
			rebuilt.restore(messages);
			expect(text(rebuilt)).toBe(latest);
		},
	);

	it("keeps an expanded edit through a reminder but closes it when a hidden request starts", () => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Edit notes", timestamp: 1 }];
		const diff = makeDiff(() => 30, messages);
		deliver(diff, editEvent("notes", "notes.txt"));
		expect(diff.toggle()).toBe(true);
		const reminder = { role: "developer", content: "Check the result", timestamp: 2 } as const;
		messages.push(reminder);
		deliver(diff, { type: "message_start", message: reminder });
		expect(text(diff)).toContain("notes.txt");
		expect(diff.expanded()).toBe(true);

		const kickoff = { role: "developer", content: "Start interview", timestamp: 3, synthetic: true } as const;
		messages.push(kickoff);
		deliver(diff, { type: "message_start", message: kickoff });
		expect(diff.expanded()).toBe(false);
		expect(diff.toggle()).toBe(false);
		expect(text(diff)).toBe("");
	});

	it("restores a recorded background diff only in the turn that launched the job", async () => {
		initTheme();
		const session = SessionManager.inMemory(process.cwd());
		const { start, running, settled } = await backgroundJob("bash");
		session.appendMessage({ role: "user", content: "Start a job", timestamp: 1 });
		session.appendMessage({ ...createAssistantMessage(""), content: [toolCall(start)], stopReason: "toolUse" });
		session.appendMessage(running);
		session.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
			toolCallId: settled.toolCallId,
			toolName: settled.toolName,
			result: settled.partialResult,
		});

		const messages = session.buildSessionContext().messages;
		const rebuilt = makeDiff(() => 30, messages, [], session);
		rebuilt.restore(messages);
		expect(text(rebuilt)).toMatch(/Edit:.*job-file\.ts[\s\S]*SETTLED_CHANGE/);
		expect(text(rebuilt)).not.toContain("RUNNING_CHANGE");

		session.appendMessage({ role: "user", content: "A new turn", timestamp: 3 });
		rebuilt.restore(session.buildSessionContext().messages);
		expect(text(rebuilt)).toBe("");
	});

	it.each(["early", "late"] as const)("slots a %s settled frame into its launch batch", async timing => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Start a job and edit", timestamp: 1 }];
		const updates: ToolExecutionUpdateEvent[] = [];
		const live = makeDiff(() => 30, messages, updates);
		const { start, running, end, settled } = await backgroundJob("bash");
		const grep = toolCall({ toolCallId: "search", toolName: "grep" });
		const edit = editEvent("next", path.resolve("after-job.ts"));
		declare(live, messages, toolCall(start), ...(timing === "late" ? [grep] : []), toolCall(edit));
		deliver(live, start);
		if (timing === "early") {
			deliver(live, settled);
			expect(text(live)).toContain("SETTLED_CHANGE");
		}
		deliver(live, end);
		messages.push(running);
		deliver(live, edit);
		const beforeLateFrame = text(live);
		if (timing === "late") deliver(live, settled);
		const latest = text(live);
		if (timing === "early") {
			expect(latest).toMatch(/Edit:.*job-file\.ts[\s\S]*SETTLED_CHANGE[\s\S]*Edit:.*after-job\.ts/);
			expect(latest).not.toContain("RUNNING_CHANGE");
			expect(latest.match(/Edit:.*job-file\.ts/g)).toHaveLength(1);
		} else {
			expect(latest).toBe(beforeLateFrame);
			expect(latest).toContain("after-job.ts");
			expect(latest).not.toContain("job-file.ts");
		}
		live.restore(messages);
		expect(text(live)).toBe(latest);
		messages.push(resultMessage(edit, 4));
		updates.push(settled);
		const rebuilt = makeDiff(() => 30, messages, updates);
		rebuilt.restore(messages);
		expect(text(rebuilt)).toBe(latest);
	});

	it.each(["bash", "eval"] as const)("does not put a late %s frame in a newer turn", async toolName => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Start a job", timestamp: 1 }];
		const { start, running, end, settled } = await backgroundJob(toolName);
		const updates: ToolExecutionUpdateEvent[] = [];
		const live = makeDiff(() => 30, messages, updates);
		live.noteResultArrival(start);
		messages.push(running);

		const nextPrompt = { role: "user", content: "A new turn", timestamp: 3 } as const;
		messages.push(nextPrompt);
		deliver(live, { type: "message_start", message: nextPrompt });
		// The serialized handlers see the launch and running return after the view has advanced.
		deliver(live, start);
		deliver(live, end);
		updates.push(settled);
		deliver(live, settled);
		expect(text(live)).toBe("");
		live.restore(messages);
		expect(text(live)).toBe("");
	});

	it("does not carry an abandoned branch's background result into another branch of the same user turn", async () => {
		initTheme();
		const session = SessionManager.inMemory(process.cwd());
		const prompt = { role: "user", content: "Start a job", timestamp: 1 } as const;
		const root = session.appendMessage(prompt);
		const messages: AgentMessage[] = [prompt];
		const updates: ToolExecutionUpdateEvent[] = [];
		const live = makeDiff(() => 30, messages, updates, session);
		const { start, running, end, settled } = await backgroundJob("bash");
		deliver(live, start);
		deliver(live, end);
		session.appendMessage(running);
		messages.push(running);

		session.branch(root);
		const edit = editEvent("other-branch", path.resolve("other-branch.ts"));
		const result = resultMessage(edit, 3);
		session.appendMessage(result);
		messages.splice(1, 1, result);
		live.restore(messages);
		const selected = text(live);
		expect(selected).toContain("other-branch.ts");
		updates.push(settled);
		deliver(live, settled);
		expect(text(live)).toBe(selected);
		live.restore(messages);
		expect(text(live)).toBe(selected);
	});
});

async function backgroundJob(toolName: "bash" | "eval") {
	const toolCallId = `${toolName}-1`;
	const start = { type: "tool_execution_start", toolCallId, toolName, args: {} } as const;
	const running: ToolResultMessage = {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [],
		isError: false,
		timestamp: 2,
		details: {
			async: { jobId: "job-1", state: "running", type: toolName },
			changes: [await fileChangeDispatch("job-file.ts", "original\n", "RUNNING_CHANGE\n")],
		},
	};
	const end = { type: "tool_execution_end", toolCallId, toolName, result: running, isError: false } as const;
	const progress: ToolExecutionUpdateEvent = {
		type: "tool_execution_update",
		toolCallId,
		toolName,
		args: {},
		partialResult: running,
	};
	const settled: ToolExecutionUpdateEvent = {
		...progress,
		partialResult: {
			content: [],
			details: {
				async: { jobId: "job-1", state: "completed", type: toolName },
				changes: [await fileChangeDispatch("job-file.ts", "original\n", "SETTLED_CHANGE\n")],
			},
		},
	};
	return { start, running, end, settled, progress };
}
