import { beforeAll, describe, expect, it } from "bun:test";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { CompactDock, type CompactDockContext } from "@oh-my-pi/pi-coding-agent/modes/interactive/compact-dock";
import type { AsyncJobSnapshot, AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type {
	LiveToolOutputPreview,
	LiveToolOutputSnapshot,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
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

function liveTool(id: string, text: string, running = false): LiveToolOutputPreview {
	const call: LiveToolOutputSnapshot = {
		toolCallId: id,
		toolName: "bash",
		args: { command: "echo hi" },
		dispatchOrder: 1,
		...(running ? {} : { terminalAt: 2 }),
		result: { content: [{ type: "text", text }], isError: false },
	};
	return { call, text };
}

function makeDock(options: {
	jobs?: () => AsyncJobSnapshot;
	preview?: () => LiveToolOutputPreview | undefined;
	runActive?: boolean;
	awaited?: string[];
	abortedTail?: boolean;
	messages?: readonly unknown[];
}): { dock: CompactDock; context: ReturnType<typeof createInteractiveModeContext> } {
	const context = createInteractiveModeContext({
		session: {
			isRunActive: options.runActive ?? false,
			isStreaming: false,
			wakeSources: options.awaited ? { jobs: options.awaited, agents: [], queued: false } : undefined,
			getAsyncJobSnapshot: () => options.jobs?.() ?? snapshot([]),
			hasAbortedToolCallTail: options.abortedTail ?? false,
			getLiveToolOutputPreview: () => options.preview?.(),
			getLiveToolOutputSnapshot: () => [],
			activeToolExecutionUpdates: () => [],
			agent: {
				state: { messages: options.messages ?? [assistant], streamMessage: null, pendingToolCalls: new Set() },
			},
		} as never,
	});
	context.setToolActivity("compact");
	const statusLine = context.statusLine as unknown as {
		activityState(): { running: boolean; awaiting: boolean };
	};
	statusLine.activityState = () => ({ running: false, awaiting: false });
	const dock = new CompactDock(context as unknown as CompactDockContext, { set() {}, clear() {} });
	dock.setActive(true);
	return { dock, context };
}

beforeAll(() => {
	initTheme();
});

describe("CompactDock five-row content", () => {
	it("fills three job rows in wait/background order and reports the overflow", () => {
		const { dock } = makeDock({
			runActive: true,
			awaited: ["1", "2"],
			jobs: () => snapshot([job("1"), job("2"), job("3"), job("4"), job("5")]),
		});
		const rows = dock.render(120);
		expect(rows.map(row => row.tag)).toEqual(["think", "omp", "wait", "wait", "bg"]);
		expect(rows.at(-1)?.text).toContain("+2 (/jobs)");
		expect(rows.find(row => row.tag === "think")?.icon).toBeUndefined();
		expect(rows.find(row => row.tag === "omp")?.icon).toBeUndefined();
		expect(rows.find(row => row.tag === "wait")?.iconRunning).toBe(true);
		expect(rows.find(row => row.tag === "bg")?.iconRunning).toBe(true);
	});

	it("freezes a settled job with a terminal tag and stops its sweep", () => {
		let jobs = snapshot([job("7")]);
		const { dock } = makeDock({ jobs: () => jobs });
		const running = dock.render(120).find(row => row.tag === "bg");
		expect(running?.text).toContain("bun run task-7");
		expect(running?.animated).toBe(true);
		expect(running?.iconRunning).toBe(true);

		jobs = snapshot([], [job("7", "completed")]);
		const done = dock.render(120).find(row => row.tag === "done");
		expect(done?.text).toContain("bun run task-7");
		expect(done?.animated).toBe(false);
		expect(done?.icon).toBe("success");
		expect(done?.iconRunning).toBe(false);
	});

	it("projects one tool title and at most two effective body lines", () => {
		const { dock } = makeDock({ preview: () => liveTool("call-1", "first\nsecond\nthird") });
		const rows = dock.render(120);
		const tool = rows.filter(row => row.tag === "tool" || row.tag === "");
		expect(tool[0]?.text).toContain("bash · echo hi · done");
		expect(tool[0]?.icon).toBe("success");
		expect(tool.slice(1).map(row => row.text)).toEqual(["second", "third"]);
	});

	it("keeps the tool group height when its final output is shorter", () => {
		let preview: LiveToolOutputPreview | undefined = liveTool("call-1", "first\nsecond\nthird", true);
		const { dock } = makeDock({ preview: () => preview });
		const toolRows = () => dock.render(120).filter(row => row.tag === "tool" || row.tag === "");
		expect(toolRows()).toHaveLength(3);

		preview = liveTool("call-1", "done");
		const after = toolRows();
		expect(after).toHaveLength(3);
		expect(after[0]?.text).toContain("done");

		// Several short updates must not evict the long body that keeps the height.
		for (let i = 0; i < 5; i++) {
			preview = liveTool("call-1", `short ${i}`);
			expect(toolRows()).toHaveLength(3);
		}

		// The retained raw body is re-wrapped, never reused as over-wide rendered rows.
		expect(dock.render(40).filter(row => row.tag === "tool" || row.tag === "")).toHaveLength(3);
	});

	it("keeps the tool row across a hidden mode and freezes it after expiry", () => {
		let preview: LiveToolOutputPreview | undefined = liveTool("call-1", "retained line");
		const { dock } = makeDock({ preview: () => preview });
		expect(dock.render(120).some(row => row.text.includes("retained line"))).toBe(true);

		dock.setActive(false);
		dock.setActive(true);
		expect(dock.render(120).some(row => row.text.includes("retained line"))).toBe(true);

		preview = undefined;
		const frozenRows = dock.render(120);
		expect(frozenRows.some(row => row.text.includes("retained line"))).toBe(true);
		expect(frozenRows.find(row => row.tag === "tool")?.icon).toBe("success");
	});

	it("keeps three content rows when old groups are trimmed", () => {
		const ten = Array.from({ length: 10 }, (_, i) => job(String(i + 1)));
		let jobs = snapshot(ten);
		const { dock } = makeDock({ jobs: () => jobs });
		const contentRows = () => dock.render(120).filter(row => row.tag !== "think" && row.tag !== "omp");
		expect(contentRows()).toHaveLength(3);

		jobs = snapshot(
			[],
			ten.map(item => ({ ...item, status: "completed" as const })),
		);
		expect(contentRows()).toHaveLength(3);

		// A new group makes the dock trim the oldest inactive groups; the visible three stay.
		jobs = snapshot(
			[job("11")],
			ten.map(item => ({ ...item, status: "completed" as const })),
		);
		expect(contentRows()).toHaveLength(3);
	});

	it("leaves up/down to the composer even with an expanded diff", () => {
		const user = { role: "user", content: [{ type: "text", text: "edit" }], timestamp: 0 };
		const result = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "edit",
			content: [{ type: "text", text: "" }],
			isError: false,
			details: { path: "/tmp/a.ts", diff: "-old\n+new" },
			timestamp: 1,
		};
		const { dock } = makeDock({ messages: [user, result] });
		expect(dock.handleKey("up")).toBe(false);
		expect(dock.handleKey("down")).toBe(false);
	});

	it("mirrors manual maintenance in the OMP row", () => {
		const { dock, context } = makeDock({});
		const spec = { label: "Opening worktree on feature…", startedAt: Date.now() };
		context.showWorking("maintenance", spec);
		context.hud.status.row.set({ kind: "working", spec });
		const omp = dock.render(120).find(row => row.tag === "omp");
		expect(omp?.text).toContain("Opening worktree on feature");
	});

	it("does not repeat the tool name while preparing a call", () => {
		const { dock } = makeDock({});
		dock.observe({
			type: "message_update",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "git status" } }],
			},
		} as never);
		const omp = dock.render(120).find(row => row.tag === "omp");
		expect(omp?.text).toContain("Preparing call");
		expect(omp?.text).not.toContain("bash · bash");
	});

	it("sanitizes job labels before rendering", () => {
		const labelled = { ...job("7"), label: "\u001b[31mred\nline" };
		const { dock } = makeDock({ jobs: () => snapshot([labelled]) });
		const row = dock.render(120).find(row => row.tag === "bg");
		expect(row?.text).not.toContain("\u001b");
		expect(row?.text).not.toContain("\n");
		expect(row?.text).toContain("red line");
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
		expect(omp?.text).toContain("Compacting context");
		expect(omp?.action).toBe("interrupt");
	});

	it("uses error and pending glyphs for failed and cancelled jobs", () => {
		let jobs = snapshot([job("8"), job("9")]);
		const { dock } = makeDock({ jobs: () => jobs });
		dock.render(120);
		jobs = snapshot([], [job("8", "failed"), job("9", "cancelled")]);
		const rows = dock.render(120);
		expect(rows.find(row => row.tag === "failed")?.icon).toBe("error");
		expect(rows.find(row => row.tag === "cancel")?.icon).toBe("pending");
	});

	it("uses a spinner icon for a running tool and a status glyph when it settles", () => {
		let preview: LiveToolOutputPreview | undefined = liveTool("call-1", "working", true);
		const { dock } = makeDock({ preview: () => preview });
		const running = dock.render(120).find(row => row.tag === "tool");
		expect(running?.iconRunning).toBe(true);
		expect(running?.icon).toBeUndefined();

		preview = liveTool("call-1", "done");
		const done = dock.render(120).find(row => row.tag === "tool");
		expect(done?.icon).toBe("success");
		expect(done?.iconRunning).toBe(false);
	});

	it("resets every row and the retained groups on clear", () => {
		const { dock } = makeDock({ preview: () => liveTool("call-1", "kept line") });
		expect(dock.render(120).length).toBeGreaterThan(0);
		dock.clear();
		expect(dock.render(120)).toEqual([]);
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
		expect(omp?.text).toContain("Failed: boom");
		expect(omp?.text).toContain("to retry");

		dock.observe({
			type: "agent_end",
			messages: [{ ...failed, stopReason: "aborted", errorMessage: undefined }],
		} as never);
		expect(dock.render(120).find(row => row.tag === "omp")?.text).toContain("Interrupted");
	});
});
