import { beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import {
	CompactDock,
	type CompactDockContext,
	compactIconWidth,
} from "@oh-my-pi/pi-coding-agent/modes/interactive/compact-dock";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AsyncJobSnapshot, AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { createRoot, jsx, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { nativeShell } from "../helpers/native-shell";
import "../../src/ui/styles/dock/compact";
import type { CompactRowTerm } from "../../src/ui/styles/dock/compact";
import { initTheme } from "../../src/ui/theme/service";

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const assistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "thinking", thinking: "Inspecting the compact state." }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet",
	usage,
	stopReason: "stop",
	timestamp: 1,
};

type TestContext = InteractiveModeContext;
type TestTool = PendingTool;

function job(id: string, status: AsyncJobSnapshotItem["status"] = "running"): AsyncJobSnapshotItem {
	return {
		id,
		type: "bash",
		status,
		label: `bun run task-${id}`,
		startTime: 1,
	};
}

function snapshot(running: AsyncJobSnapshotItem[], recent: AsyncJobSnapshotItem[] = []): AsyncJobSnapshot {
	return { running, recent, delivery: { queued: 0, delivering: false, pendingJobIds: [] } };
}

function makeDock(options: {
	jobs?: () => AsyncJobSnapshot;
	runActive?: boolean;
	awaited?: string[];
	abortedTail?: boolean;
	messages?: readonly unknown[];
	waitLabel?: () => string | undefined;
	prepare?: (context: TestContext) => void;
}): { dock: CompactDock; context: TestContext } {
	const context = createInteractiveModeContext({
		session: {
			isRunActive: options.runActive ?? false,
			isStreaming: false,
			wakeSources: options.awaited ? { jobs: options.awaited, agents: [], queued: false } : undefined,
			getAsyncJobSnapshot: () => options.jobs?.() ?? snapshot([]),
			hasAbortedToolCallTail: options.abortedTail ?? false,
			activeToolExecutionUpdates: () => [],
			agent: {
				state: { messages: options.messages ?? [assistant], streamMessage: null, pendingToolCalls: new Set() },
			},
		} as never,
	});
	context.setToolActivity("compact");
	options.prepare?.(context);
	const statusLine = context.statusLine as unknown as {
		activityState(): { running: boolean; awaiting: boolean };
	};
	statusLine.activityState = () => ({ running: false, awaiting: false });
	const dock = new CompactDock(context as unknown as CompactDockContext, options.waitLabel);
	dock.setActive(true);
	return { dock, context };
}

let nextCall = 0;

function presentTool(context: TestContext, name: string, args: unknown, timestamp = 1_700_000_000_000): TestTool {
	return context.presentToolCall({
		name,
		args,
		tool: undefined,
		id: `call-${++nextCall}`,
		cwd: process.cwd(),
		timestamp,
	});
}

/** Settle a tool call with a final result; output is optional and never part of the dock row. */
function finish(pending: TestTool, options: { details?: unknown; isError?: boolean; text?: string } = {}): void {
	const id = pending.call!.id;
	pending.setExecutionStarted(id);
	pending.updateResult(
		{
			content: options.text ? [{ type: "text", text: options.text }] : [],
			isError: options.isError ?? false,
			...(options.details === undefined ? {} : { details: options.details }),
		},
		false,
		id,
	);
}

beforeAll(() => {
	initTheme();
});

/** Paint compact rows through the registered terminal look at one width. */
function paintCompactRows(theme: Theme, terms: readonly CompactRowTerm[]): string[] {
	const env = staticEnvironment(theme, { now: 1_700_000_000_000, spinnerInterval: 80 });
	return createRoot(dispose => {
		try {
			return terms.map(term => {
				const node = jsx("row", { role: "omp.compact.row", term });
				const [root] = resolveChildren(node)();
				return root ? stripEscapes(paintNode(env, root, 80).rows.join("\n")).trimEnd() : "";
			});
		} finally {
			dispose();
		}
	});
}

describe("CompactDock row layout", () => {
	it("keeps the duration at the right edge for a long command and a short file target", () => {
		const base = {
			tag: "tool",
			text: "echo " + "x".repeat(200),
			tagWidth: 6,
			pad: true,
			tone: "muted",
			detailTone: "dim",
			animated: false,
			icon: "status.success",
		} as const;
		const clock = "08:50:00";
		const rows = paintCompactRows(loadThemeSync("dark"), [
			{ ...base, tool: { clock, name: "bash", took: "123ms" } },
			{
				...base,
				text: "main.ts",
				tool: { clock, name: "edit", file: { path: "main.ts", suffix: "" }, took: "1.2s" },
			},
		]);
		expect(rows.map(row => visibleWidth(row))).toEqual([80, 80]);
		expect(rows[0]).toMatch(/… +123ms$/);
		expect(rows[1]).toMatch(/main\.ts +1\.2s$/);
	});

	it.each([
		["unicode", loadThemeSync("dark"), 2],
		["ascii", loadThemeSync("dark", { symbolPreset: "ascii" }), 3],
	] as const)("right-aligns every status glyph in the %s icon cell", (_name, theme, iconWidth) => {
		expect(compactIconWidth(theme.symbols)).toBe(iconWidth);
		const terms: CompactRowTerm[] = [
			{
				tag: "done",
				text: "alpha",
				tagWidth: 6,
				iconWidth,
				pad: true,
				tone: "success",
				detailTone: "text",
				animated: false,
				icon: "status.success",
			},
			{
				tag: "cancel",
				text: "beta",
				tagWidth: 6,
				iconWidth,
				pad: true,
				tone: "warning",
				detailTone: "text",
				animated: false,
				icon: "status.pending",
			},
			{
				tag: "think",
				text: "gamma",
				tagWidth: 6,
				iconWidth,
				pad: true,
				tone: "muted",
				detailTone: "text",
				animated: false,
			},
			{
				tag: "bg",
				text: "delta",
				tagWidth: 6,
				iconWidth,
				pad: true,
				tone: "accent",
				detailTone: "text",
				animated: false,
				iconRunning: true,
			},
		];

		const rows = paintCompactRows(theme, terms);
		const columnOf = (row: string, value: string) => visibleWidth(row.slice(0, row.indexOf(value)));
		const tagStarts = rows.map((row, index) =>
			columnOf(row, terms[index]!.tag === "think" ? "思考" : terms[index]!.tag),
		);
		expect(new Set(rows.map((row, index) => columnOf(row, terms[index]!.text))).size).toBe(1);
		expect(new Set(tagStarts).size).toBe(1);
		expect(tagStarts[0]).toBeGreaterThan(0);

		const successStart = columnOf(rows[0]!, theme.symbols.symbol("status.success"));
		const pendingStart = columnOf(rows[1]!, theme.symbols.symbol("status.pending"));
		expect(successStart - pendingStart).toBe(iconWidth - visibleWidth(theme.symbols.symbol("status.success")));
	});
});

describe("CompactDock six-row content", () => {
	it("groups consecutive successes but preserves failures and later operations separately", () => {
		const { dock, context } = makeDock({});
		for (let index = 1; index <= 5; index++) {
			finish(presentTool(context, "bash", { command: `echo ${index}` }));
		}

		finish(presentTool(context, "bash", { command: "false" }), { isError: true });
		finish(presentTool(context, "bash", { command: "echo recovered" }));
		const tools = dock.render(120).filter(row => row.tag === "tool");
		expect(tools.map(row => row.tool?.name)).toEqual(["bash", "bash", "bash ×5"]);
		expect(tools.map(row => row.icon)).toEqual(["status.success", "status.error", "status.success"]);
		expect(tools[2]?.text).toContain("echo 5");
		expect(tools[0]?.tool?.took).toBeDefined();
	});

	it("hides the dock at five columns and redraws retained rows when width returns", () => {
		const { dock, context } = makeDock({});
		finish(presentTool(context, "bash", { command: "echo retained" }));

		expect(dock.render(120).map(row => row.tag)).toEqual(["think", "omp", "tool"]);
		expect(dock.render(5)).toEqual([]);
		const restored = dock.render(120);
		expect(restored.map(row => row.tag)).toEqual(["think", "omp", "tool"]);
		expect(restored.at(-1)?.text).toContain("echo retained");
	});

	it("lists awaited jobs first, then running jobs, and reports the overflow", () => {
		const { dock } = makeDock({
			runActive: true,
			awaited: ["1", "2"],
			jobs: () =>
				snapshot([
					{ ...job("1"), type: "task" },
					{ ...job("hidden"), type: "task" },
					job("2"),
					job("3"),
					job("4"),
					job("5"),
					job("6"),
				]),
		});

		const rows = dock.render(120);
		expect(rows.map(row => row.tag)).toEqual(["think", "omp", "wait", "wait", "bg", "bg"]);
		expect(rows.at(-1)?.text).toContain("+2 (/jobs)");
		expect(rows.find(row => row.tag === "wait")?.iconRunning).toBe(true);
		expect(rows.find(row => row.tag === "bg")?.iconRunning).toBe(true);
	});

	it("keeps tool summaries visible while unawaited subagents run, without losing wait or terminal rows", () => {
		const subagent = { ...job("agent-1"), type: "task" as const };
		const others = ["agent-2", "agent-3", "agent-4"].map(id => ({ ...job(id), type: "task" as const }));
		const shell = job("shell");
		let jobs = snapshot([subagent, ...others, shell]);
		const awaited: string[] = [];
		const { dock, context } = makeDock({ runActive: true, awaited, jobs: () => jobs });
		finish(presentTool(context, "bash", { command: "echo visible" }));
		const content = () => dock.render(120).slice(2);

		expect(content().map(row => row.tag)).toEqual(["bg", "tool"]);
		expect(content().map(row => row.text)).toEqual(["#shell · bun run task-shell", "echo visible"]);

		awaited.push(subagent.id);
		expect(content().map(row => row.tag)).toEqual(["wait", "bg", "tool"]);
		expect(content()[0]?.text).toContain(`#${subagent.id}`);

		awaited.pop();
		expect(content().map(row => row.tag)).toEqual(["bg", "tool"]);
		jobs = snapshot([...others, shell], [{ ...subagent, status: "completed", endTime: 2 }]);
		expect(content().map(row => row.tag)).toEqual(["bg", "tool", "done"]);
		expect(content().at(-1)?.text).toContain(`#${subagent.id}`);
	});

	it("gives an executing wait's named subagent priority without showing unawaited workers", () => {
		const watched = { ...job("reader"), type: "task" as const, label: "Read implementation" };
		const other = { ...job("unrelated"), type: "task" as const };
		const { dock } = makeDock({ runActive: true, jobs: () => snapshot([other, watched, job("shell")]) });
		const tool = { toolCallId: "active-wait", toolName: "wait" };
		const args = {};
		dock.observe({ type: "tool_execution_start", ...tool, args });
		dock.observe({
			type: "tool_execution_update",
			...tool,
			args,
			partialResult: { content: [], details: { op: "wait", jobs: [{ ...watched, durationMs: 1 }] } },
		});
		const active = dock.render(120);
		expect(active.slice(2).map(row => row.tag)).toEqual(["wait", "bg"]);
		expect(active[2]?.text).toContain("Read implementation");
		expect(active[2]?.iconRunning).toBe(true);

		dock.observe({ type: "tool_execution_end", ...tool, isError: false, result: { content: [] } });
		expect(
			dock
				.render(120)
				.slice(2)
				.map(row => row.tag),
		).toEqual(["bg"]);
	});

	it("fills the remaining job slots with the current tool and its frozen predecessors", () => {
		const { dock, context } = makeDock({
			runActive: true,
			awaited: ["1"],
			jobs: () => snapshot([job("1"), job("2")]),
		});
		const running = presentTool(context, "bash", { command: "echo running" }, 1);
		running.setExecutionStarted(running.call!.id);
		context.viewSession.agent.state.pendingToolCalls.add(running.call!.id);
		for (let index = 0; index < 4; index++) {
			finish(presentTool(context, "bash", { command: `echo newer-${index}` }));
		}

		const rows = dock.render(120);
		expect(rows.map(row => row.tag)).toEqual(["think", "omp", "wait", "bg", "tool", "tool"]);
		const tools = rows.filter(row => row.tag === "tool");
		expect(tools[0]?.text).toBe("echo running");
		expect(tools[0]?.iconRunning).toBe(true);
		expect(tools[0]?.icon).toBeUndefined();
		expect(typeof tools[0]?.tool?.startedAt).toBe("number");
		expect(tools[1]?.iconRunning).toBe(false);
		expect(tools[1]?.icon).toBe("status.success");
	});

	it("does not invent an elapsed span for a group with a missing start", () => {
		const { dock, context } = makeDock({});
		const pending = presentTool(context, "bash", { command: "echo first" });
		pending.updateResult({ content: [], isError: false }, false, pending.call!.id, 20);
		finish(presentTool(context, "bash", { command: "echo next" }));
		expect(dock.render(120).find(row => row.tool?.name === "bash ×2")?.tool?.took).toBe("—");
	});

	it("keeps the most recently finished tools even when the first parallel call finishes last", () => {
		const { dock, context } = makeDock({});
		const calls = Array.from({ length: 5 }, (_, index) =>
			presentTool(context, "bash", { command: `echo ${index + 1}` }, index + 1),
		);
		for (const call of calls) call.setExecutionStarted(call.call!.id, 10);
		for (const [index, call] of [...calls.slice(1), calls[0]!].entries()) {
			call.updateResult({ content: [], isError: false }, false, call.call!.id, 20 + index);
		}

		const before = dock.render(120).filter(row => row.tag === "tool");
		expect(before.map(row => row.text)).toEqual(["echo 1"]);
		expect(before[0]?.tool?.name).toBe("bash ×5");
		expect(before[0]?.tool?.took).toBe("14ms");
		expect(before.every(row => row.animated !== true && row.icon === "status.success")).toBe(true);

		context.setToolActivity("detailed");
		expect(dock.render(120)).toEqual([]);

		context.setToolActivity("compact");
		const after = dock.render(120).filter(row => row.tag === "tool");
		expect(after.map(row => row.text)).toEqual(before.map(row => row.text));
		expect(after.map(row => row.icon)).toEqual(before.map(row => row.icon));
	});

	it("rebuilds frozen tool rows from transcript history on restore", () => {
		const { dock } = makeDock({
			prepare: context => finish(presentTool(context, "bash", { command: "echo historical" })),
		});
		dock.setActive(false);
		dock.setActive(true);

		const row = dock.render(120).find(candidate => candidate.tag === "tool");
		expect(row?.text).toBe("echo historical");
		expect(row?.icon).toBe("status.success");
		expect(row?.iconRunning).toBe(false);
	});

	it("uses registered transcript entries and follows live ToolCall facts", () => {
		const { dock, context } = makeDock({});
		const pending = presentTool(context, "bash", { command: "echo before" });
		finish(pending);

		const block = pending.block;
		expect(context.shell.transcript.shownBlocks()).toContain(block);
		expect(context.transcriptEntry(block)?.kind).toBe("tool");
		expect(dock.render(120).find(row => row.tag === "tool")?.text).toBe("echo before");

		pending.updateArgs({ command: "echo after" }, pending.call!.id);
		expect(dock.render(120).find(row => row.tag === "tool")?.text).toBe("echo after");
	});
});

describe("CompactDock tool summaries", () => {
	it("shows a read path and intent with no output", () => {
		const { dock, context } = makeDock({});
		const reads = context.presentReadGroup();
		reads.updateArgs({ path: "/tmp/alpha.ts", i: "Trace the loader" }, "read-1");
		reads.updateResult({ content: [], isError: false }, false, "read-1");
		reads.seal();

		const row = dock.render(120).find(candidate => candidate.tag === "tool");
		expect(row?.tool?.name).toBe("read");
		expect(row?.tool?.clock).toMatch(/^\d{2}:\d{2}:\d{2}$/);
		expect(row?.text).toContain("alpha.ts");
		expect(row?.text).toContain("Trace the loader");
		expect(row?.icon).toBe("status.success");
	});

	it("switches a grouped read from pending to a running glyph at execution start", async () => {
		const { dock, context } = makeDock({});
		const controller = new EventController(context, event => dock.observe(event));
		const row = () => dock.render(120).find(candidate => candidate.tool?.name === "read");
		const args = { path: "slow.ts" };
		const toolCallId = "read-slow";
		const group = context.presentReadGroup();
		group.updateArgs(args, toolCallId);
		context.pendingTools.set(toolCallId, group);
		expect(row()?.icon).toBe("status.pending");
		await controller.handleEvent({ type: "tool_execution_start", toolName: "read", toolCallId, args });
		expect(row()?.iconRunning).toBe(true);
		await controller.handleEvent({
			type: "tool_execution_end",
			toolName: "read",
			toolCallId,
			isError: false,
			result: { content: [] },
		});
		expect(row()?.icon).toBe("status.success");
		expect(row()?.iconRunning).toBe(false);
	});

	it("shows a Magic edit target once and restores the action detail if jobs displace the tool", () => {
		let jobs = snapshot([]);
		const { dock, context } = makeDock({ jobs: () => jobs });
		const args = {
			input: "# actual.ts\nDescribe the change.\n```\n*** Update File: example.ts\n# example2.ts\n```",
			i: "Update the example text",
		};
		const pending = presentTool(context, "edit", args);
		dock.observe({ type: "tool_execution_start", toolCallId: pending.call!.id, toolName: "edit", args });
		const visible = dock.render(120);
		expect(visible.find(row => row.tag === "tool")?.text).toContain("actual.ts");
		expect(visible.find(row => row.tag === "omp")?.text).not.toContain("actual.ts");
		jobs = snapshot(["1", "2", "3", "4"].map(id => job(id)));
		const action = dock.render(120).find(row => row.tag === "omp")?.text;
		expect(action).toContain("actual.ts");
		expect(action).not.toContain("example.ts");

		jobs = snapshot(
			[],
			jobs.running.map(item => ({ ...item, status: "completed", endTime: 2 })),
		);
		finish(pending, { details: { path: "actual.ts" } });
		const summary = dock.render(120).find(row => row.tool?.name === "edit")?.text;
		expect(summary).toBe("actual.ts · Update the example text");
	});

	it("uses the delete and move glyphs for successful REM and MV calls without output", () => {
		const { dock, context } = makeDock({});
		const remove = presentTool(context, "edit", { path: "/tmp/old.ts" });
		finish(remove, { details: { op: "delete", path: "/tmp/old.ts" } });

		const move = presentTool(context, "edit", {
			path: "/tmp/source.ts",
			rename: "/tmp/destination.ts",
			i: "Rename the module",
		});
		finish(move, {
			details: { op: "update", path: "/tmp/destination.ts", sourcePath: "/tmp/source.ts" },
		});

		const rows = dock.render(120).filter(row => row.tag === "tool");
		const removeRow = rows.find(row => row.text.includes("old.ts"));
		expect(removeRow?.icon).toBe("tool.delete");
		expect(removeRow?.text).not.toContain("deleted");

		const moveRow = rows.find(row => row.text.includes("source.ts"));
		expect(moveRow?.icon).toBe("tool.move");
		expect(moveRow?.text).toContain("/tmp/source.ts → /tmp/destination.ts");
		expect(moveRow?.text).toContain("Rename the module");
		expect(moveRow?.text).not.toContain("moved");
	});

	it("keeps error and cancellation glyphs without copying output text", () => {
		const { dock, context } = makeDock({});
		const failed = presentTool(context, "edit", { path: "/tmp/old.ts" });
		finish(failed, {
			isError: true,
			text: "cannot remove /tmp/old.ts",
			details: { op: "delete", path: "/tmp/old.ts" },
		});
		const failedMove = presentTool(context, "edit", {
			path: "/tmp/move-source.ts",
			rename: "/tmp/move-destination.ts",
			i: "Move the module",
		});
		finish(failedMove, {
			isError: true,
			text: "cannot move /tmp/move-source.ts",
			details: { op: "update", path: "/tmp/move-destination.ts", sourcePath: "/tmp/move-source.ts" },
		});
		const cancelled = presentTool(context, "bash", { command: "sleep 30" });
		cancelled.setExecutionStarted(cancelled.call!.id);
		cancelled.seal();

		const rows = dock.render(120).filter(row => row.tag === "tool");
		const failedRow = rows.find(row => row.text.includes("old.ts"));
		expect(failedRow?.icon).toBe("status.error");
		expect(failedRow?.iconRunning).toBe(false);
		expect(failedRow?.text).not.toContain("cannot remove");

		const failedMoveRow = rows.find(row => row.text.includes("move-source.ts"));
		expect(failedMoveRow?.icon).toBe("status.error");
		expect(failedMoveRow?.text).toContain("/tmp/move-source.ts → /tmp/move-destination.ts");
		expect(failedMoveRow?.text).not.toContain("cannot move");

		const cancelledRow = rows.find(row => row.text.includes("sleep 30"));
		expect(cancelledRow?.icon).toBe("status.pending");
		expect(cancelledRow?.iconRunning).toBe(false);
	});

	it("shows an empty-output success while hidden presenters and interrupted waits stay out", () => {
		const { dock, context } = makeDock({});
		const visible = presentTool(context, "bash", { command: "echo kept" });
		finish(visible);

		const hidden = presentTool(context, "bash", { command: "echo hidden" });
		finish(hidden);
		hidden.call?.setPresentation("hidden");

		const skippedWait = presentTool(context, "wait", {});
		finish(skippedWait, { details: { source: "interrupt_skipped" } });

		const tools = dock.render(120).filter(row => row.tag === "tool");
		expect(tools).toHaveLength(1);
		expect(tools[0]?.text).toBe("echo kept");
		expect(tools[0]?.icon).toBe("status.success");
	});

	it("uses the same status glyph keys on job rows and stops their sweep at a terminal state", () => {
		let jobs = snapshot([job("7"), job("8"), job("9")]);
		const { dock } = makeDock({ jobs: () => jobs });
		expect(dock.render(120).filter(row => row.tag === "bg")).toHaveLength(3);

		jobs = snapshot([], [job("7", "completed"), job("8", "failed"), job("9", "cancelled")]);
		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "done")?.icon).toBe("status.success");
		expect(rows.find(row => row.tag === "failed")?.icon).toBe("status.error");
		expect(rows.find(row => row.tag === "cancel")?.icon).toBe("status.pending");
		expect(rows.filter(row => row.iconRunning).length).toBe(0);
	});
});

describe("CompactDock thinking summary", () => {
	const reasoning = (thinking: string): AssistantMessage => ({
		...assistant,
		content: [{ type: "thinking", thinking }],
	});

	it("keeps a complete recent sentence or both ends rather than a lone wrapped word", () => {
		const { dock } = makeDock({ messages: [reasoning(`${"Long explanation ".repeat(8)}blocking.`)] });
		expect(dock.render(60)[0]?.text).toMatch(/^Long explanation.* … .*blocking\.$/);
		dock.restore([reasoning(`${"Existing context ".repeat(6)}done. Checking the final change.`)]);
		expect(dock.render(60)[0]?.text).toBe("Checking the final change.");
		dock.restore([reasoning("上一步已完成。\n正在检查配置文\n件。")]);
		expect(dock.render(60)[0]?.text).toBe("正在检查配置文件。");
	});
	it("keeps only valid streamed summaries while thinking bodies are hidden", () => {
		const { dock } = makeDock({
			messages: [],
			prepare(context) {
				context.hideThinkingBlock = true;
				context.proseOnlyThinking = true;
			},
		});
		const update = (thinking: string) => {
			const message = reasoning(thinking);
			dock.observe({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: thinking, partial: message },
			});
		};
		const summary = () => dock.render(120).find(row => row.tag === "think")?.text;
		const codeOnly = "```ts\nconst filtered = true;\n```";

		dock.observe({ type: "agent_start" });
		for (const invalid of ["…", "<!-- -->", codeOnly]) {
			update(invalid);
			expect(dock.render(120).map(row => row.tag)).toEqual(["omp"]);
		}
		update("Checking the initial facts.");
		expect(summary()).toBe("Checking the initial facts.");
		update("Checking the initial facts.\nReviewing the results.");
		expect(summary()).toBe("Reviewing the results.");
		dock.observe({ type: "message_end", message: reasoning("The results are consistent.") });
		expect(summary()).toBe("The results are consistent.");
		dock.observe({ type: "message_end", message: reasoning(codeOnly) });
		expect(summary()).toBe("The results are consistent.");
	});

	it("restores the last valid thinking block from the selected transcript, even outside the model context", () => {
		const history = [
			assistant,
			{
				...reasoning("Newest on the original path."),
				content: [
					{ type: "thinking", thinking: "Newest on the original path." },
					{ type: "thinking", thinking: "<!-- -->" },
				],
			} satisfies AssistantMessage,
			reasoning("…"),
		];
		const { dock } = makeDock({
			messages: [history[2]],
			prepare(context) {
				context.hideThinkingBlock = true;
			},
		});
		const summary = () => dock.render(120).find(row => row.tag === "think")?.text;
		expect(summary()).toBeUndefined();
		dock.restore(history);
		expect(summary()).toBe("Newest on the original path.");

		history.splice(1);
		dock.resetActivity(true);
		dock.restore(history);
		expect(summary()).toBe("Inspecting the compact state.");
	});
});

describe("CompactDock branch replay", () => {
	it("recomputes the result outcome and thinking summary after a branch activity reset", () => {
		const { dock, context } = makeDock({ messages: [assistant] });
		const failed: AssistantMessage = {
			...assistant,
			content: [{ type: "text", text: "failed" }],
			stopReason: "error",
			errorMessage: "boom",
		};
		dock.observe({ type: "agent_end", messages: [failed] } as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("失败：boom");
		expect(dock.render(120).find(row => row.tag === "think")?.text).toBe("Inspecting the compact state.");

		const freshAssistant: AssistantMessage = {
			...assistant,
			content: [{ type: "text", text: "Fresh branch answer." }],
			stopReason: "stop",
			timestamp: 20,
			completedAt: 30,
		};
		const fresh: AgentMessage[] = [{ role: "user", content: "Fresh request", timestamp: 10 }, freshAssistant];
		(context.viewSession.agent.state as { messages: readonly AgentMessage[] }).messages = fresh;
		dock.resetActivity(true);
		dock.restore(fresh);

		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "omp")?.text).toContain("已完成");
		expect(rows.find(row => row.tag === "omp")?.text).not.toContain("失败");
		expect(rows.find(row => row.tag === "think")).toBeUndefined();
	});

	it("keeps a live-only failure outcome across an empty same-branch replay", () => {
		const { dock } = makeDock({ messages: [] });
		dock.observe({ type: "message_start", message: { role: "user", content: "go", timestamp: 1 } } as never);
		dock.observe({
			type: "auto_compaction_end",
			action: "handoff",
			aborted: false,
			skipped: false,
			result: undefined,
			errorMessage: "boom",
		} as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("失败：boom");

		dock.restore([]);
		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "omp")?.text).toContain("失败：boom");
		expect(rows.length).toBeGreaterThan(0);
	});

	it("keeps the running row across an empty same-branch replay", () => {
		const { dock } = makeDock({ messages: [], runActive: true });
		dock.observe({ type: "agent_start" });
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toBe("等待模型响应");

		dock.restore([]);
		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "omp")?.text).toBe("等待模型响应");
		expect(rows.length).toBeGreaterThan(0);
	});
});

describe("CompactDock lifecycle", () => {
	it("sends the successful turn's completion, call count and time to the Tern dock", async () => {
		const { dock, context } = makeDock({});
		await using ui = await nativeShell(context.shell);
		dock.observe({
			type: "agent_end",
			messages: [
				{ role: "user", content: "Check the parser", timestamp: 1000 },
				{
					role: "toolResult",
					toolCallId: "parser-test",
					toolName: "bash",
					content: [],
					isError: false,
					timestamp: 2000,
				},
				{ ...assistant, content: [{ type: "text", text: "Tests passed." }], timestamp: 2000, completedAt: 3000 },
			],
		});

		const action = ui.children(ui.node("row", "0-omp")).find(node => node.id.endsWith("/detail"));
		expect(action?.p.spans).toContainEqual(expect.objectContaining({ t: "已完成 · 1 次调用 · 2.0s" }));
	});

	it("clears the summary, content rows, and retained tools", () => {
		const { dock, context } = makeDock({});
		finish(presentTool(context, "bash", { command: "echo kept" }));
		expect(dock.render(120).length).toBeGreaterThan(0);

		dock.clear();
		expect(dock.render(120)).toEqual([]);
	});

	it("mirrors manual maintenance in the OMP row", () => {
		const { dock, context } = makeDock({});
		const spec = { label: "Opening worktree on feature…", startedAt: Date.now() };
		context.showWorking("maintenance", spec);
		context.hud.status.row.set({ kind: "working", spec });
		const omp = dock.render(120).find(row => row.tag === "omp");
		expect(omp?.text).toContain("Opening worktree on feature");
	});

	it("shows compaction in the OMP row and exposes the stop action", () => {
		const { dock, context } = makeDock({});
		const spec = {
			label: "Compacting context…",
			startedAt: Date.now(),
			variant: { kind: "compaction" as const },
			interruptKey: "escape",
		};
		context.showWorking("compaction", spec);
		context.hud.status.row.set({ kind: "working", spec });
		const omp = dock.render(120).find(row => row.tag === "omp");
		expect(omp?.text).toContain("正在压缩上下文");
		expect(omp?.action).toBe("interrupt");

		context.clearWorking("compaction");
		context.hud.status.row.set(undefined);
		dock.observe({ type: "manual_compaction_end", aborted: true });
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("已取消压缩");

		// Spotlight ends with no CompactionResult, like shake: success and skip are not failures.
		dock.observe({ type: "auto_compaction_start", action: "spotlight" } as never);
		dock.observe({ type: "auto_compaction_end", action: "spotlight", skipped: false, result: undefined } as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("等待输入");

		dock.observe({ type: "auto_compaction_start", action: "spotlight" } as never);
		dock.observe({ type: "auto_compaction_end", action: "spotlight", skipped: true, result: undefined } as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("等待输入");

		dock.observe({ type: "auto_compaction_start", action: "spotlight" } as never);
		dock.observe({
			type: "auto_compaction_end",
			action: "spotlight",
			skipped: false,
			result: undefined,
			errorMessage: "boom",
		} as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("失败：boom");

		dock.observe({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Provider unavailable" });
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("失败：Provider unavailable");
		dock.observe({ type: "auto_retry_end", success: true, attempt: 2 });
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("等待输入");
	});

	it("names the paused run's advisor wait instead of the model stage", () => {
		const { dock } = makeDock({ runActive: true, waitLabel: () => "Waiting for advisor review" });
		const omp = dock.render(120).find(row => row.tag === "omp");
		expect(omp?.text).toBe("Waiting for advisor review");
	});

	it("reports a failed or interrupted run and the retry hint", () => {
		const { dock } = makeDock({ abortedTail: true });
		const failed: AssistantMessage = {
			...assistant,
			content: [{ type: "text", text: "failed" }],
			stopReason: "error",
			errorMessage: "boom",
		};
		dock.observe({ type: "agent_end", messages: [failed] } as never);
		const omp = dock.render(120).find(row => row.tag === "omp");
		expect(omp?.text).toContain("失败：boom");
		expect(omp?.text).toContain("重试");

		dock.observe({
			type: "agent_end",
			messages: [{ ...failed, stopReason: "aborted", errorMessage: undefined }],
		} as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("已中断");
	});

	it("sanitizes job labels before rendering", () => {
		const labelled = { ...job("7"), label: "\u001b[31mred\nline" };
		const { dock } = makeDock({ jobs: () => snapshot([labelled]) });
		const row = dock.render(120).find(row => row.tag === "bg");
		expect(row?.text).not.toContain("\u001b");
		expect(row?.text).not.toContain("\n");
		expect(row?.text).toContain("red line");
	});
});
