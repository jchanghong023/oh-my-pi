import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, Usage } from "@oh-my-pi/pi-ai";
import { setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { CompactDock } from "@oh-my-pi/pi-coding-agent/modes/interactive/compact-dock";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AsyncJobSnapshot, AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { ASK_TIMED_OUT_UNANSWERED } from "@oh-my-pi/pi-coding-agent/tools/details/ask";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { createRoot, jsx, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { disposeStatusLines, statusLine, statusSession } from "../helpers/session-status-line";
import { compactIconWidth } from "../../src/modes/interactive/compact-dock-view";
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
	todos?: () => TodoPhase[];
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
			...(options.todos && { getTodoPhases: options.todos }),
			agent: {
				state: { messages: options.messages ?? [assistant], streamMessage: null, pendingToolCalls: new Set() },
			},
		} as never,
	});
	context.setToolActivity("compact");
	const dockContext = Object.assign(context, {
		collabGuest: context.collabGuest,
		statusLine: statusLine(statusSession()),
		hyperlinks: () => false,
		transcriptContext: () => ({ messages: context.viewSession.agent.state.messages }),
	});
	options.prepare?.(dockContext);
	const dock = new CompactDock(dockContext, options.waitLabel);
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
beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterEach(() => {
	disposeStatusLines();
	resetSettingsForTest();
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

	it("only groups consecutive successful language-server calls with the same action", () => {
		const { dock, context } = makeDock({});
		finish(presentTool(context, "lsp", { action: "definition", file: "src/a.ts" }));
		finish(presentTool(context, "lsp", { action: "references", file: "src/a.ts" }));
		finish(presentTool(context, "lsp", { action: "references", file: "src/b.ts" }));

		const rows = dock.render(120).filter(row => row.tag === "tool");
		expect(rows.map(row => row.tool?.name)).toEqual(["lsp ×2", "lsp"]);
		expect(rows[0]?.text).toContain("references");
		expect(rows[1]?.text).toContain("definition");
	});

	it("keeps mixed edits between two updates from being counted as one kind of edit", () => {
		const { dock, context } = makeDock({});
		finish(presentTool(context, "edit", { path: "a.ts" }), { details: { op: "update", path: "a.ts" } });
		finish(presentTool(context, "edit", { path: "b.ts" }), {
			details: {
				perFileResults: [
					{ op: "update", path: "b.ts" },
					{ op: "delete", path: "c.ts" },
				],
			},
		});
		finish(presentTool(context, "edit", { path: "d.ts" }), { details: { op: "update", path: "d.ts" } });
		const tools = dock.render(120).filter(row => row.tag === "tool");
		expect(tools.map(row => [row.tool?.name, row.tool?.file?.path])).toEqual([
			["edit", "d.ts"],
			["edit", "b.ts"],
			["edit", "a.ts"],
		]);
	});

	it("keeps derived file changes out of the tool history", () => {
		const { dock, context } = makeDock({});
		const bash = presentTool(context, "bash", { command: "format project files" });
		const details = {
			changes: ["one.ts", "two.ts"].map(path => ({
				tool: "edit",
				args: { path },
				inner: { path, op: "update", diff: "@@ -1 +1 @@\n-old\n+new\n" },
			})),
		};
		finish(bash, { details });
		context.presentFileChanges(bash.call!.id, "bash", details);
		expect(dock.render(120).find(row => row.tool?.name === "bash")?.text).toStartWith("format project files");
		expect(dock.handleKey("f4")).toBe(true);
		expect(dock.render(120).map(row => row.tool?.name)).toEqual(["bash"]);
	});

	it("uses newest call order across history pages, even when calls are still running or finish out of order", () => {
		const { dock, context } = makeDock({});
		context.keybindings.setUserBindings({ "app.tools.activity": "up" });
		const calls = Array.from({ length: 6 }, (_, index) =>
			presentTool(context, "bash", { command: `echo ${index + 1}` }, 1),
		);
		for (const call of calls) call.setExecutionStarted(call.call!.id, 10);
		for (const [index, call] of [calls[5]!, calls[4]!, calls[2]!, calls[1]!].entries()) {
			call.updateResult({ content: [], isError: false }, false, call.call!.id, 20 + index);
		}
		expect(dock.handleKey("up")).toBe(true);
		const page = () => dock.render(120).map(row => row.text);
		expect(page()).toEqual(["echo 6", "echo 5", "echo 4", "echo 3"]);
		expect(dock.handleKey("end")).toBe(true);
		expect(page()).toEqual(["echo 2", "echo 1"]);
		// A tall draft can leave no space for the history panel; its browsing keys
		// must reach the editor, and the same history page returns once there is room.
		const below = vi
			.spyOn(context.shell, "rowsBelow")
			.mockImplementation(slot => (slot === "compact" ? context.shell.size().rows : 0));
		expect(page()).toEqual([]);
		for (const key of ["pageUp", "pageDown", "home", "end", "escape"]) expect(dock.handleKey(key)).toBe(false);
		below.mockRestore();
		expect(page()).toEqual(["echo 2", "echo 1"]);
		calls[0]!.updateResult({ content: [], isError: false }, false, calls[0]!.call!.id, 30);
		expect(page()).toEqual(["echo 2", "echo 1"]);
		expect(dock.handleKey("home")).toBe(true);
		expect(page()).toEqual(["echo 6", "echo 5", "echo 4", "echo 3"]);
		expect(dock.handleKey("escape")).toBe(true);
		expect(dock.render(120).some(row => row.tag === "omp")).toBe(true);
	});

	it("uses the Bash job's running and terminal rows rather than duplicating its tool summary", () => {
		const shell = job("background");
		let jobs = snapshot([shell]);
		const { dock, context } = makeDock({ runActive: true, jobs: () => jobs });
		const bash = presentTool(context, "bash", { command: shell.label });
		finish(bash, { details: { async: { jobId: shell.id, state: "running" } } });
		expect(
			dock
				.render(120)
				.slice(2)
				.map(row => [row.tag, row.icon]),
		).toEqual([["bg", undefined]]);
		expect(dock.handleKey("f4")).toBe(true);
		expect(dock.render(120)[0]).toMatchObject({
			icon: "status.pending",
			text: expect.stringContaining("已转入后台"),
		});
		expect(dock.handleKey("escape")).toBe(true);

		jobs = snapshot([], [{ ...shell, status: "failed", endTime: 30 }]);
		bash.updateResult(
			{ content: [], isError: true, details: { async: { jobId: shell.id, state: "failed" } } },
			false,
			bash.call!.id,
			30,
		);
		expect(
			dock
				.render(120)
				.slice(2)
				.map(row => [row.tag, row.icon]),
		).toEqual([["failed", "status.error"]]);
	});

	it("shows failures that finished before the user switched to compact", () => {
		let jobs = snapshot([]);
		const { dock, context } = makeDock({ runActive: true, jobs: () => jobs });
		dock.setActive(false);
		context.setToolActivity("detailed");
		const failed = { ...job("offline-job", "failed"), endTime: 30 };
		jobs = snapshot([], [failed]);
		context.setToolActivity("compact");
		dock.setActive(true);
		expect(dock.render(120).find(row => row.tag === "failed")).toMatchObject({
			icon: "status.error",
			text: expect.stringContaining("#offline-job"),
		});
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

	it("restores the named wait target when switching to compact after the wait started", () => {
		const watched = { ...job("reader"), type: "task" as const, label: "Read implementation" };
		const unrelated = { ...job("unrelated"), type: "task" as const };
		const call: ToolCall = { type: "toolCall", id: "active-wait", name: "wait", arguments: {} };
		const { dock, context } = makeDock({
			runActive: true,
			jobs: () => snapshot([unrelated, watched, job("shell")]),
			messages: [{ ...assistant, content: [call], stopReason: "toolUse" }],
		});
		dock.setActive(false);
		context.setToolActivity("detailed");
		context.viewSession.agent.state.pendingToolCalls.add(call.id);
		Object.assign(context.viewSession, {
			activeToolExecutionUpdates: () => [
				{
					type: "tool_execution_update",
					toolCallId: call.id,
					toolName: call.name,
					args: call.arguments,
					partialResult: { content: [], details: { op: "wait", jobs: [{ ...watched, durationMs: 1 }] } },
				},
			],
		});

		context.setToolActivity("compact");
		dock.setActive(true);

		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "omp")?.text).toBe("等待 1 个子代理");
		expect(rows.filter(row => row.tag === "wait").map(row => row.text)).toEqual([
			expect.stringContaining("#reader · Read implementation"),
		]);
		expect(rows.filter(row => row.tag === "bg").map(row => row.text)).toEqual([expect.stringContaining("#shell")]);
		dock.setActive(false);
	});

	it("stops showing a vanished background job without inventing a terminal result", () => {
		let jobs = snapshot([job("vanished"), job("still-running")]);
		const { dock } = makeDock({ runActive: true, jobs: () => jobs });
		const labels = () =>
			dock
				.render(120)
				.filter(row => row.tag !== "omp" && row.tag !== "think")
				.map(row => row.text);
		expect(labels()).toEqual([expect.stringContaining("#vanished"), expect.stringContaining("#still-running")]);

		// A later snapshot need not contain the outcome (for example, if it has already aged out).
		jobs = snapshot([job("still-running")]);
		expect(labels()).toEqual([expect.stringContaining("#still-running")]);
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

	it("updates the visible tool summary when the call arguments change", () => {
		const { dock, context } = makeDock({});
		const pending = presentTool(context, "bash", { command: "echo before" });
		finish(pending);
		expect(dock.render(120).find(row => row.tag === "tool")?.text).toBe("echo before");

		pending.updateArgs({ command: "echo after" }, pending.call!.id);
		expect(dock.render(120).find(row => row.tag === "tool")?.text).toBe("echo after");
	});
});

describe("CompactDock tool summaries", () => {
	it("counts source files for a multi-file apply_patch move", () => {
		const { dock, context } = makeDock({});
		const input = [
			"*** Begin Patch",
			"*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-a\n+b",
			"*** Update File: src/c.ts\n*** Move to: src/d.ts\n@@\n-c\n+d",
			"*** End Patch",
		].join("\n");
		finish(presentTool(context, "apply_patch", { input }));
		const row = dock.render(120).find(candidate => candidate.tag === "tool");
		expect(row?.text).toContain("src/a.ts");
		expect(row?.text).toContain("(2 files)");
	});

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

	it("distinguishes manual asks, timeout submissions, and unanswered timeouts", () => {
		const { dock, context } = makeDock({});
		const args = { html: '<form><label>Transport <input name="transport" value="rail" required></label></form>' };
		const answers = [{ name: "transport", answer: "rail" }];
		finish(presentTool(context, "ask", args), { details: { answers: [], timedOut: true } });
		finish(presentTool(context, "ask", args), { details: { answers: [] }, text: ASK_TIMED_OUT_UNANSWERED });
		finish(presentTool(context, "ask", args), { details: { answers, timedOut: true } });
		finish(presentTool(context, "ask", args), { details: { answers } });

		const asks = dock.render(120).filter(row => row.tool?.name === "ask");
		expect(asks.map(row => row.icon)).toEqual(["status.success", "status.success", "status.error", "status.error"]);
		expect(asks[1]?.text).toBe(`超时自动提交 · ${asks[0]?.text}`);
		expect(asks.slice(2).map(row => row.text)).toEqual(["超时，未作答", "超时，未作答"]);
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

describe("CompactDock todo layout", () => {
	function paintTodo(context: TestContext): string[] {
		const env = staticEnvironment(loadThemeSync("dark"));
		return createRoot(dispose => {
			try {
				const node = jsx("col", { role: "omp.hud.todo", term: { todo: context.hud.todo } });
				const [root] = resolveChildren(node)();
				return root ? paintNode(env, root, 120).rows.map(stripEscapes) : [];
			} finally {
				dispose();
			}
		});
	}

	it("keeps todo details ahead of diff preview when the terminal is one row shorter", () => {
		const height = signal(31);
		const messages: AgentMessage[] = [{ role: "user", content: "Fix the parser", timestamp: 1 }];
		const { dock, context } = makeDock({
			messages,
			prepare: ctx => {
				vi.spyOn(ctx.shell, "size").mockImplementation(() => ({ columns: 120, rows: height() }));
				vi.spyOn(ctx.shell, "rowsBelow").mockReturnValue(12);
			},
		});
		context.hud.todo.phases.set([
			{
				name: "Parser",
				tasks: [
					{ content: "Inspect the lexer", status: "completed" },
					{ content: "Fix parse errors", status: "in_progress" },
					{ content: "Run parser tests", status: "pending" },
				],
			},
		]);
		const edit = {
			type: "tool_execution_end",
			toolCallId: "diff",
			toolName: "edit",
			isError: false,
			result: { content: [], details: { path: "parser.ts", op: "update", diff: "@@ -1 +1 @@\n-old\n+new\n" } },
		} as const;
		dock.noteDiffArrival(edit);
		dock.observe(edit);
		expect(paintTodo(context).join("\n")).toContain("Run parser tests");
		height.set(30); // The seven-row todo tree still fits in the remaining eight rows.
		expect(paintTodo(context).join("\n")).toContain("Run parser tests");
	});

	it("folds to a delegated in-progress task instead of an earlier pending task", () => {
		const { dock, context } = makeDock({
			prepare: ctx => {
				vi.spyOn(ctx.shell, "size").mockReturnValue({ columns: 120, rows: 22 });
			},
		});
		context.hud.todo.phases.set([
			{
				name: "Parser",
				tasks: [
					{ content: "Inspect the lexer", status: "pending" },
					{ content: "Review the parser", status: "pending" },
				],
			},
		]);
		context.hud.todo.descriptions.set(["Review the parser"]);
		expect(paintTodo(context).join("\n")).toContain("Review the parser");
		expect(paintTodo(context).join("\n")).not.toContain("Inspect the lexer");
		context.setToolActivity("detailed");
		dock.setActive(false);
		expect(paintTodo(context).join("\n")).toContain("Inspect the lexer");
	});

	it("shows the running task's stage in the expanded-width compact preview", () => {
		const { context } = makeDock({});
		context.hud.todo.phases.set([
			{ name: "Investigation", tasks: [{ content: "Check input", status: "pending" }] },
			{ name: "Implementation", tasks: [{ content: "Write parser", status: "in_progress" }] },
		]);
		const preview = paintTodo(context).join("\n");
		expect(preview).toContain("Implementation");
		expect(preview).toContain("Write parser");

		context.hud.todo.phases.set([
			{ name: "Investigation", tasks: [{ content: "Check input", status: "pending" }] },
			{ name: "Implementation", tasks: [{ content: "Write parser", status: "pending" }] },
		]);
		context.hud.todo.descriptions.set(["Write parser"]);
		expect(paintTodo(context).join("\n")).toContain("Write parser");
	});

	it("lands End on the last task when its page has no room for the decorative tail", () => {
		const { dock, context } = makeDock({
			prepare: ctx => {
				vi.spyOn(ctx.shell, "size").mockReturnValue({ columns: 120, rows: 22 });
				vi.spyOn(ctx.shell, "rowsBelow").mockReturnValue(19);
			},
		});
		context.hud.todo.phases.set([
			{
				name: "Parser",
				tasks: ["First item", "Second item", "Last item"].map(content => ({ content, status: "pending" })),
			},
		]);
		context.hud.todo.expanded.set(true);
		expect(paintTodo(context).join("\n")).toContain("First item");
		expect(dock.handleKey("end")).toBe(true);
		expect(paintTodo(context).join("\n")).toContain("Last item");
	});
});

describe("Bash todo progress in the dock", () => {
	it.each(["detailed", "concise", "clean", "compact"] as const)(
		"refreshes %s as soon as a Bash todo command commits, without reapplying the same snapshot",
		async mode => {
			const phases: TodoPhase[] = [{ name: "Plan", tasks: [{ content: "New item", status: "pending" }] }];
			const { context } = makeDock({ todos: () => phases });
			context.setToolActivity(mode);
			const controller = new EventController(context);
			const command = { tool: "todo", mode: "execute", exitCode: 0, inner: { op: "append", phases: [] } };
			const frame = {
				type: "tool_execution_update" as const,
				toolCallId: "ongoing-bash",
				toolName: "bash",
				args: {},
				partialResult: {
					content: [],
					details: { toolCommands: [command], async: { jobId: "running", state: "running" } },
				},
			};
			await controller.handleEvent(frame);
			expect(context.setTodos).toHaveBeenCalledWith(phases);
			await controller.handleEvent(frame);
			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: frame.toolCallId,
				toolName: frame.toolName,
				result: { content: [], details: { toolCommands: [command] } },
				isError: false,
			});
			expect(context.setTodos).toHaveBeenCalledTimes(1);
		},
	);
});

describe("CompactDock thinking summary", () => {
	const reasoning = (thinking: string): AssistantMessage => ({
		...assistant,
		content: [{ type: "thinking", thinking }],
	});

	it("keeps a complete recent sentence or both ends rather than a lone wrapped word", () => {
		const { dock } = makeDock({ messages: [reasoning(`${"Long explanation ".repeat(8)}blocking.`)] });
		expect(dock.render(60)[0]?.text).toMatch(/^Long explanation.* … .*blocking\.$/);
		dock.restore({ messages: [reasoning(`${"Existing context ".repeat(6)}done. Checking the final change.`)] });
		expect(dock.render(60)[0]?.text).toBe("Checking the final change.");
		dock.restore({ messages: [reasoning("上一步已完成。\n正在检查配置文\n件。")] });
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
		dock.restore({ messages: history });
		expect(summary()).toBe("Newest on the original path.");

		history.splice(1);
		dock.resetActivity(true);
		dock.restore({ messages: history });
		expect(summary()).toBe("Inspecting the compact state.");
	});
});

describe("CompactDock branch replay", () => {
	it("preserves replaced todo calls in F4 and as search grouping boundaries after replay", () => {
		const { dock, context } = makeDock({});
		const helpers = new UiHelpers(context);
		const messages: AgentMessage[] = [];
		const calls: [string, ToolCall["arguments"]][] = [
			["grep", { pattern: "alpha" }],
			["todo", { op: "init" }],
			["grep", { pattern: "beta" }],
			["todo", { op: "done" }],
		];
		for (const [index, [name, args]] of calls.entries()) {
			const id = `history-${index}`;
			messages.push({
				...assistant,
				content: [{ type: "toolCall", id, name, arguments: args }],
				stopReason: "toolUse",
				timestamp: index * 2 + 1,
			});
			messages.push({
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				content: [],
				...(name === "todo" ? { details: { phases: [] } } : {}),
				isError: false,
				timestamp: index * 2 + 2,
			});
		}
		helpers.renderSessionContext({ ...context.sessionManager.buildSessionContext(), messages });
		expect(
			dock
				.render(120)
				.filter(row => row.tool?.name === "grep")
				.map(row => row.text),
		).toEqual(["beta", "alpha"]);

		expect(dock.handleKey("f4")).toBe(true);
		expect(dock.render(120).map(row => row.text)).toEqual([
			expect.stringContaining("done"),
			"beta",
			expect.stringContaining("init"),
			"alpha",
		]);
	});

	it("restores the selected turn's diff when compaction starts after its prompt", () => {
		const modelMessages: AgentMessage[] = [];
		const { dock, context } = makeDock({ messages: modelMessages });
		const manager = context.sessionManager;
		manager.appendMessage({ role: "user", content: "Edit a file", timestamp: 1 });
		const kept = manager.appendMessage({
			...assistant,
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "compact-edit", name: "edit", arguments: { path: "restored.ts" } }],
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "compact-edit",
			toolName: "edit",
			content: [],
			details: { path: "restored.ts", diff: "@@ -1 +1 @@\n-before\n+after\n" },
			isError: false,
			timestamp: 2,
		});
		manager.appendCompaction("Summary", undefined, kept, 100);
		modelMessages.push(...manager.buildSessionContext().messages);
		const below = vi.spyOn(context.shell, "rowsBelow").mockReturnValue(0);
		try {
			const env = staticEnvironment(loadThemeSync("dark"));
			const slot = context.shell.dock.slot("compactDiff");
			const draw = () => {
				const [node] = resolveChildren(slot.view)();
				return node ? stripEscapes(paintNode(env, node, 80).rows.join("\n")) : "";
			};
			for (const collapseCompactedHistory of [false, true]) {
				dock.restore(manager.buildSessionContext({ transcript: true, collapseCompactedHistory }));
				expect(draw()).toContain("restored.ts");
			}
			manager.appendResetBoundary();
			dock.restore(manager.buildSessionContext({ transcript: true }));
			expect(draw()).not.toContain("restored.ts");
		} finally {
			below.mockRestore();
		}
	});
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
		dock.restore({ messages: fresh });

		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "omp")?.text).toContain("已完成");
		expect(rows.find(row => row.tag === "omp")?.text).not.toContain("失败");
		expect(rows.find(row => row.tag === "think")).toBeUndefined();
	});

	it.each(["error", "aborted"] as const)("restores a transcript-only %s outcome", stopReason => {
		const user: AgentMessage = { role: "user", content: "go", timestamp: 1 };
		const { dock } = makeDock({ messages: [user] });
		dock.restore({ messages: [user, { ...assistant, stopReason, errorMessage: "boom" }] });
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain(
			stopReason === "error" ? "失败：boom" : "已中断",
		);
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

		dock.restore({ messages: [] });
		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "omp")?.text).toContain("失败：boom");
		expect(rows.length).toBeGreaterThan(0);
	});

	it.each([false, true])("shows a guest's mirrored run before the first delta (prompt saved: %s)", saved => {
		const messages: AgentMessage[] = saved ? [{ role: "user", content: "Start work", timestamp: 1 }] : [];
		const { dock, context } = makeDock({
			messages,
			prepare(ctx) {
				Object.assign(ctx, { collabGuest: {}, eventController: new EventController(ctx) });
			},
		});
		if (!saved) {
			dock.restore({ messages });
			expect(dock.render(120).some(row => row.tag === "omp")).toBe(false);
		}
		context.eventController.reconcileMainRun(true);
		dock.restore({ messages });
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toBe("等待模型响应");
		context.eventController.reconcileMainRun(false);
		dock.restore({ messages });
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toBe("等待输入");
	});

	it("keeps the running row across an empty same-branch replay", () => {
		const { dock } = makeDock({ messages: [], runActive: true });
		dock.observe({ type: "agent_start" });
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toBe("等待模型响应");

		dock.restore({ messages: [] });
		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "omp")?.text).toBe("等待模型响应");
		expect(rows.length).toBeGreaterThan(0);
	});
});

describe("CompactDock lifecycle", () => {
	it("summarizes a successful turn with its call count and elapsed time", () => {
		const { dock } = makeDock({});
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

		expect(dock.render(120).find(row => row.tag === "omp")?.text).toBe("已完成 · 1 次调用 · 2.0s");
	});

	it("times a directly invoked skill through a same-turn developer reminder", () => {
		const { dock } = makeDock({});
		dock.observe({
			type: "agent_end",
			messages: [
				{
					role: "custom",
					customType: "skill-prompt",
					attribution: "user",
					display: true,
					content: "Review the parser",
					timestamp: 1000,
				},
				{ role: "developer", content: "Remember the review criteria", timestamp: 2000 },
				{ ...assistant, content: [{ type: "text", text: "Reviewed." }], timestamp: 2000, completedAt: 3000 },
			],
		});
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toBe("已完成 · 2.0s");
	});

	it("keeps interview calls across injected reminders without counting the previous turn", () => {
		const { dock } = makeDock({});
		dock.observe({
			type: "agent_end",
			messages: [
				{ role: "user", content: "Edit notes", timestamp: 1000 },
				{ role: "toolResult", toolCallId: "edit", toolName: "edit", content: [], isError: false, timestamp: 1500 },
				{ role: "developer", synthetic: true, content: "Start interview", timestamp: 2000 },
				{ role: "toolResult", toolCallId: "notes", toolName: "read", content: [], isError: false, timestamp: 2200 },
				{ role: "developer", content: "Review criteria", timestamp: 2300 },
				{ role: "user", synthetic: true, attribution: "agent", content: "Late result", timestamp: 2400 },
				{ ...assistant, content: [{ type: "text", text: "What next?" }], timestamp: 2500, completedAt: 3000 },
			],
		});
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toBe("已完成 · 1 次调用");
	});

	it("does not borrow a previous clock or calls for an untimed hidden kickoff", () => {
		const { dock } = makeDock({});
		dock.observe({
			type: "agent_end",
			messages: [
				{ role: "user", content: "Read notes", timestamp: 1000 },
				{ role: "toolResult", toolCallId: "notes", toolName: "read", content: [], isError: false, timestamp: 1500 },
				{ role: "developer", synthetic: true, content: "Start interview", timestamp: 2000 },
				{ ...assistant, content: [{ type: "text", text: "What next?" }], timestamp: 2500, completedAt: 3000 },
			],
		});
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toBe("已完成");
	});

	it("mirrors manual maintenance in the OMP row", () => {
		const { dock, context } = makeDock({});
		const spec = { label: "Opening worktree on feature…", startedAt: Date.now() };
		context.showWorking("maintenance", spec);
		context.hud.status.row.set({ kind: "working", spec });
		const omp = dock.render(120).find(row => row.tag === "omp");
		expect(omp?.text).toContain("Opening worktree on feature");
		expect(omp?.action).toBeUndefined();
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

		dock.observe({ type: "auto_compaction_start", action: "shake" } as never);
		dock.observe({ type: "auto_compaction_end", action: "shake", skipped: false, result: undefined } as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("等待输入");

		dock.observe({ type: "auto_compaction_start", action: "shake" } as never);
		dock.observe({ type: "auto_compaction_end", action: "shake", skipped: true, result: undefined } as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("等待输入");

		dock.observe({ type: "auto_compaction_start", action: "shake" } as never);
		dock.observe({
			type: "auto_compaction_end",
			action: "shake",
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

	it("offers pointer-only compaction Stop in a focused subagent", () => {
		const { dock, context } = makeDock({
			prepare: context => {
				Object.assign(context, { focusedAgentId: "child" });
			},
		});
		const spec = {
			label: "Compacting context…",
			startedAt: Date.now(),
			variant: { kind: "compaction" as const },
			stoppable: true,
		};
		context.showWorking("compaction", spec);
		context.hud.status.row.set({ kind: "working", spec });
		const omp = dock.render(120).find(row => row.tag === "omp");
		expect(omp?.action).toBe("interrupt");
		expect(omp?.text).not.toContain("Esc");
	});

	it("keeps background compaction and its cancel key visible when switching modes mid-turn", () => {
		const { dock, context } = makeDock({ runActive: true });
		context.setToolActivity("detailed");
		dock.setActive(false);
		context.showWorking("turn", { label: "Working…", startedAt: Date.now() });
		const background = {
			label: "Creating handoff summary in the background",
			startedAt: Date.now(),
		};
		context.hud.status.background.run.set({ ...background, interruptKey: "escape" });

		context.setToolActivity("compact");
		dock.setActive(true);
		expect(dock.render(120).find(row => row.tag === "omp")).toMatchObject({
			text: expect.stringMatching(/正在压缩上下文.*Esc 取消/),
			action: "interrupt",
		});

		context.hud.status.background.run.set(background);
		const unbound = dock.render(120).find(row => row.tag === "omp");
		expect(unbound?.action).toBe("interrupt");
		expect(unbound?.text).not.toContain("Esc");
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

describe("CompactDock wait and timing", () => {
	const BASE = 1_700_000_000_000;
	const taskJob = (id: string, startTime = BASE): AsyncJobSnapshotItem => ({
		...job(id),
		type: "task",
		label: `Agent ${id}`,
		startTime,
	});
	const waitJobs = (items: readonly AsyncJobSnapshotItem[]) =>
		items.map(item => ({
			id: item.id,
			type: item.type,
			status: item.status,
			label: item.label,
			durationMs: Math.max(0, Date.now() - item.startTime),
			startedAtMs: item.startTime,
			...(item.endTime === undefined ? {} : { settledAtMs: item.endTime }),
		}));
	const startWait = (dock: CompactDock, toolCallId: string) =>
		dock.observe({ type: "tool_execution_start", toolCallId, toolName: "wait", args: {} });
	const updateWait = (dock: CompactDock, toolCallId: string, items: readonly AsyncJobSnapshotItem[]) =>
		dock.observe({
			type: "tool_execution_update",
			toolCallId,
			toolName: "wait",
			args: {},
			partialResult: { content: [], details: { op: "wait", jobs: waitJobs(items) } },
		});
	const endWait = (dock: CompactDock, toolCallId: string, details: unknown) =>
		dock.observe({
			type: "tool_execution_end",
			toolCallId,
			toolName: "wait",
			isError: false,
			result: { content: [], details },
		});

	afterEach(() => {
		setSystemTime();
	});

	it("accumulates consecutive no-output waits on the same jobs without duplicating frozen records", () => {
		setSystemTime(BASE);
		const batch = [taskJob("a"), taskJob("b")];
		const { dock, context } = makeDock({ runActive: true, jobs: () => snapshot(batch) });
		const first = presentTool(context, "wait", {}, BASE);
		const firstId = first.call!.id;
		context.sessionManager.appendMessage({
			...assistant,
			content: [{ type: "toolCall", id: firstId, name: "wait", arguments: {} }],
			stopReason: "toolUse",
			timestamp: BASE,
		});
		first.setExecutionStarted(firstId, BASE);
		startWait(dock, firstId);
		updateWait(dock, firstId, batch);
		const open = { op: "wait", jobs: waitJobs(batch) };
		first.updateResult({ content: [], isError: false, details: open }, true, firstId, BASE);

		setSystemTime(BASE + 5_000);
		const expired = { op: "wait", jobs: [], expired: true };
		first.updateResult({ content: [], isError: false, details: expired }, false, firstId, BASE + 5_000);
		endWait(dock, firstId, expired);
		const frozen = dock.render(120);
		const firstWaitRow = frozen.find(row => row.tag === "tool" && row.tool?.name === "wait");
		expect(firstWaitRow?.tool?.clock).toBeDefined();
		const firstClock = firstWaitRow!.tool!.clock;

		setSystemTime(BASE + 6_000);
		first.seal();
		context.shell.transcript.remove(first.block);
		const second = presentTool(context, "wait", {}, BASE + 6_000);
		const secondId = second.call!.id;
		second.setExecutionStarted(secondId, BASE + 6_000);
		startWait(dock, secondId);
		updateWait(dock, secondId, batch);
		second.updateResult({ content: [], isError: false, details: open }, true, secondId, BASE + 6_000);

		setSystemTime(BASE + 13_000);
		const rows = dock.render(120);
		const omp = rows.find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("等待 2 个子代理");
		expect(omp).toContain("12s");
		expect(omp).not.toContain("13s");
		const jobRows = rows.filter(row => row.tag === "wait");
		expect(jobRows).toHaveLength(2);
		expect(new Set(jobRows.map(row => row.text)).size).toBe(2);
		expect(rows.filter(row => ["done", "failed", "cancel"].includes(row.tag))).toHaveLength(0);
		const waitTools = rows.filter(row => row.tag === "tool" && row.tool?.name === "wait");
		expect(waitTools.some(row => row.tool?.clock === firstClock)).toBe(false);
		expect(waitTools.length).toBeLessThanOrEqual(1);
		dock.setActive(false);
	});

	it("starts wait time over after a wait settles a job", () => {
		setSystemTime(BASE);
		const batch = [taskJob("a"), taskJob("b")];
		const { dock } = makeDock({ runActive: true, jobs: () => snapshot(batch) });
		startWait(dock, "wait-1");
		updateWait(dock, "wait-1", batch);
		setSystemTime(BASE + 5_000);
		const settled = waitJobs(batch).map((item, index) =>
			index === 0 ? { ...item, status: "completed", settledAtMs: BASE + 5_000 } : item,
		);
		endWait(dock, "wait-1", { op: "wait", jobs: settled });

		setSystemTime(BASE + 6_000);
		startWait(dock, "wait-2");
		updateWait(dock, "wait-2", batch);
		setSystemTime(BASE + 13_000);
		const omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("等待 2 个子代理");
		expect(omp).toContain("7s");
		expect(omp).not.toContain("12s");
		dock.setActive(false);
	});

	it("does not carry wait time over to a different batch of jobs", () => {
		setSystemTime(BASE);
		const firstBatch = [taskJob("a"), taskJob("b")];
		const nextBatch = [taskJob("c")];
		let running = firstBatch;
		const { dock } = makeDock({ runActive: true, jobs: () => snapshot(running) });
		startWait(dock, "wait-1");
		updateWait(dock, "wait-1", firstBatch);
		setSystemTime(BASE + 5_000);
		endWait(dock, "wait-1", { op: "wait", jobs: [], expired: true });

		running = nextBatch;
		setSystemTime(BASE + 6_000);
		startWait(dock, "wait-2");
		updateWait(dock, "wait-2", nextBatch);
		setSystemTime(BASE + 13_000);
		const rows = dock.render(120);
		const omp = rows.find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("等待 1 个子代理");
		expect(omp).toContain("7s");
		expect(omp).not.toContain("12s");
		const waitRows = rows.filter(row => row.tag === "wait");
		expect(waitRows).toHaveLength(1);
		expect(waitRows[0]?.text).toContain("#c");
		dock.setActive(false);
	});

	it("shows task elapsed time and bash remaining time while keeping plain background rows unchanged", () => {
		setSystemTime(BASE);
		const task = taskJob("task-1");
		const deadline = { ...job("bash-deadline"), label: "bun run build", startTime: BASE, deadlineAt: BASE + 42_000 };
		const plain = { ...job("bash-plain"), label: "plain job", startTime: BASE };
		const { dock } = makeDock({
			runActive: true,
			awaited: ["task-1"],
			jobs: () => snapshot([task, deadline, plain]),
		});

		setSystemTime(BASE + 12_000);
		let rows = dock.render(120);
		const waitRow = rows.find(row => row.tag === "wait");
		expect(waitRow?.text).toContain("#task-1");
		expect(waitRow?.text).toContain("12s");
		expect(waitRow?.text).not.toContain("剩余");
		const deadlineRow = rows.find(row => row.text.includes("#bash-deadline"));
		expect(deadlineRow?.text).toContain("12s");
		expect(deadlineRow?.text).toContain("剩余 30s");
		const plainRow = rows.find(row => row.text.includes("#bash-plain"));
		expect(plainRow?.text).toContain("plain job");
		expect(plainRow?.text).not.toContain("12s");
		expect(plainRow?.text).not.toContain("剩余");

		setSystemTime(BASE + 155_000);
		rows = dock.render(120);
		expect(rows.find(row => row.tag === "wait")?.text).toContain("2m35s");
		dock.setActive(false);
	});

	it("shows model waiting and compaction durations after one second", () => {
		setSystemTime(BASE);
		const { dock, context } = makeDock({ runActive: true });
		dock.observe({ type: "turn_start" });
		setSystemTime(BASE + 999);
		let omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("等待模型响应");
		expect(omp).not.toMatch(/\d+(?:ms|s)/);

		setSystemTime(BASE + 1_000);
		omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("等待模型响应");
		expect(omp).toContain("1s");

		setSystemTime(BASE + 155_000);
		omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("等待模型响应");
		expect(omp).toContain("2m35s");

		const startedAt = BASE + 160_000;
		const spec = {
			label: "Compacting context…",
			startedAt,
			variant: { kind: "compaction" as const },
			interruptKey: "escape",
		};
		context.showWorking("compaction", spec);
		context.hud.status.row.set({ kind: "working", spec });
		setSystemTime(startedAt + 12_000);
		omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("正在压缩上下文");
		expect(omp).toContain("12s");
		dock.setActive(false);
	});

	it("shows the retry countdown and quota reset separately", () => {
		setSystemTime(BASE);
		const { dock, context } = makeDock({});
		const spec = {
			label: "Retrying (1/3)",
			startedAt: BASE,
			variant: {
				kind: "retry" as const,
				attempt: 1,
				max: 3,
				delayMs: 5_000,
				resetAt: BASE + 30_000,
			},
			interruptKey: "escape",
		};
		context.showWorking("retry", spec);
		context.hud.status.row.set({ kind: "working", spec });
		let omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toMatch(/5\s*秒后重试/);
		expect(omp).toContain("30s");
		expect(omp).toContain("后重置");

		setSystemTime(BASE + 5_000);
		omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("正在重试");
		expect(omp).toContain("25s");
		expect(omp).toContain("后重置");
		dock.setActive(false);
	});

	it("keeps the streaming edit duration steady when its id becomes real", () => {
		setSystemTime(BASE);
		const { dock } = makeDock({ runActive: true });
		const streamingAssistant = (editId: string, editJson: string): AssistantMessage => {
			const read: ToolCall = {
				type: "toolCall",
				id: "read-ready",
				name: "read",
				arguments: { path: "ready.ts" },
			};
			const edit: ToolCall = {
				type: "toolCall",
				id: editId,
				name: "edit",
				arguments: {},
			};
			setStreamingPartialJson(edit, editJson);
			return { ...assistant, content: [read, edit] };
		};
		dock.observe({ type: "turn_start" });
		const started = streamingAssistant("", '{"path":"src/app.ts","input":"Update');
		dock.observe({
			type: "message_update",
			message: started,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial: started },
		});
		setSystemTime(BASE + 8_000);
		let omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("正在生成编辑内容");
		expect(omp).toContain("8s");

		const delta = streamingAssistant("edit-real", '{"path":"src/app.ts","input":"Update the file');
		dock.observe({
			type: "message_update",
			message: delta,
			assistantMessageEvent: {
				type: "toolcall_delta",
				contentIndex: 1,
				delta: " the file",
				partial: delta,
			},
		});
		setSystemTime(BASE + 9_000);
		omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("正在生成编辑内容");
		expect(omp).toContain("9s");
		expect(omp).not.toContain("1s");
		dock.setActive(false);
	});

	it("does not keep preparing a provisional call after the final tool finishes", () => {
		const { dock } = makeDock({ runActive: true });
		const preview: ToolCall = { type: "toolCall", id: "preview", name: "edit", arguments: { path: "app.ts" } };
		const partial: AssistantMessage = { ...assistant, content: [preview] };
		dock.observe({ type: "turn_start" });
		dock.observe({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial },
		});
		const toolCall = { ...preview, id: "edit-final" };
		const final: AssistantMessage = { ...partial, content: [toolCall], stopReason: "toolUse" };
		dock.observe({
			type: "message_update",
			message: final,
			assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall, partial: final },
		});
		dock.observe({ type: "message_end", message: final });
		dock.observe({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		dock.observe({
			type: "tool_execution_end",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			result: { content: [] },
			isError: false,
		});
		const omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).not.toContain("准备调用");
		expect(omp).not.toContain("app.ts");
		dock.setActive(false);
	});

	it("keeps bash remaining time when its live snapshot drops to wait progress only", () => {
		setSystemTime(BASE);
		const bash = { ...job("bash-1"), label: "bun run build", startTime: BASE, deadlineAt: BASE + 42_000 };
		let running = [bash];
		const { dock } = makeDock({ runActive: true, jobs: () => snapshot(running) });
		startWait(dock, "wait-1");
		updateWait(dock, "wait-1", running);
		const initial = dock.render(120).find(row => row.text.includes("#bash-1"));
		expect(initial?.text).toContain("剩余 42s");

		running = [];
		setSystemTime(BASE + 12_000);
		const row = dock.render(120).find(row => row.text.includes("#bash-1"));
		expect(row?.tag).toBe("wait");
		expect(row?.text).toContain("12s");
		expect(row?.text).toContain("剩余 30s");
		dock.setActive(false);
	});

	it("does not carry an empty expired wait into the first real job frame", () => {
		setSystemTime(BASE);
		const batch = [taskJob("a")];
		const { dock } = makeDock({ runActive: true, jobs: () => snapshot(batch) });
		startWait(dock, "wait-empty");
		setSystemTime(BASE + 5_000);
		endWait(dock, "wait-empty", { op: "wait", jobs: [], expired: true });

		setSystemTime(BASE + 6_000);
		startWait(dock, "wait-jobs");
		updateWait(dock, "wait-jobs", batch);
		setSystemTime(BASE + 13_000);
		const omp = dock.render(120).find(row => row.tag === "omp")?.text ?? "";
		expect(omp).toContain("等待 1 个子代理");
		expect(omp).toContain("7s");
		expect(omp).not.toContain("12s");
		dock.setActive(false);
	});
});
