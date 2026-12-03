import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { CompactFileDiff, type CompactDiffContext } from "@oh-my-pi/pi-coding-agent/modes/compact-file-diff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { UiNode } from "@oh-my-pi/pi-tui";
import { fileChangeDispatch } from "../../src/tools/bash-access";
import type { BashToolDetails } from "../../src/tools/details/bash";
import { initTheme } from "../../src/ui/theme/service";

type ToolUpdate = ReturnType<CompactDiffContext["viewSession"]["activeToolExecutionUpdates"]>[number];

function makeDiff(
	availableRows: () => number,
	messages: readonly AgentMessage[] = [],
	updates: readonly ToolUpdate[] = [],
): CompactFileDiff {
	const field = new UiNode("editor", {});
	const sessionManager = SessionManager.inMemory(process.cwd());
	const ctx: CompactDiffContext = {
		displayMode: "compact",
		viewSession: {
			sessionManager,
			agent: { state: { messages } },
			activeToolExecutionUpdates: () => updates,
		},
		shell: { size: () => ({ columns: 80, rows: 30 }), focused: () => field },
		composer: { field, completing: () => false },
		hyperlinks: () => true,
	};
	return new CompactFileDiff(ctx, availableRows, () => sessionManager.branchNavigationRevision);
}

function editEvent(id: string, file: string, diff: string) {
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

function text(diff: CompactFileDiff): string {
	return Bun.stripANSI(diff.render(80).join("\n"));
}

describe("CompactFileDiff live rendering", () => {
	it("draws the upstream card by default and caps it to the rows", () => {
		initTheme();
		const file = path.resolve("a.ts");
		const diff = makeDiff(() => 8);

		// The empty turn renders first and must not consume the default card.
		expect(diff.render(80)).toEqual([]);

		deliver(diff, editEvent("1", file, "@@ -1 +1 @@\n-old\n+new\n"));
		const folded = Bun.stripANSI(diff.render(80).join("\n"));
		expect(folded).toContain("Edit:");
		expect(folded).toContain("+1/-1");
		expect(folded).toContain("new");
		expect(diff.toggle()).toBe(true);

		const long = `@@ -1,60 +1,60 @@\n${Array.from({ length: 60 }, (_, i) => `+line ${i}`).join("\n")}\n`;
		let available = 8;
		const tall = makeDiff(() => available);
		deliver(tall, editEvent("2", path.resolve("b.ts"), long));
		deliver(tall, editEvent("3", path.resolve("c.ts"), long));
		expect(tall.render(80).length).toBeLessThanOrEqual(available);
		expect(text(tall)).toMatch(/Edit:.*b\.ts[\s\S]*Edit:.*c\.ts/);

		deliver(tall, editEvent("4", path.resolve("d.ts"), long));
		available = 2;
		expect(text(tall)).toMatch(/\+2 more files\n.*Edit:.*d\.ts/);
		available = 1;
		expect(text(tall)).toMatch(/^[^\n]*Edit:.*d\.ts[^\n]*$/);
	});

	it("shows nested edits and Bash filesystem diffs once in live and rebuilt views", () => {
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
					fileChangeDispatch(path.resolve("same-file.ts"), "old\n", "SHELL_CHANGE\n"),
					{ tool: "edit", mode: "execute", exitCode: 0, inner: { ...fileReport("FIRST_NESTED"), op: undefined } },
					fileChangeDispatch(path.resolve("old-file.ts"), "MOVED_CONTENT\n", null),
					fileChangeDispatch(path.resolve("new-file.ts"), null, "MOVED_CONTENT\n"),
				],
			},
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
		deliver(live, event);
		deliver(live, event);
		const liveText = text(live);
		expect(liveText.match(/Edit:/g)).toHaveLength(3);
		expect(liveText).toContain("FIRST_NESTED");
		expect(liveText).toContain("SECOND_NESTED");
		expect(liveText).toContain("SHELL_CHANGE");
		expect(liveText).toMatch(/Delete:.*old-file\.ts/);
		expect(liveText).toMatch(/Create:.*new-file\.ts/);
		expect(liveText).toContain("MOVED_CONTENT");
		expect(liveText).not.toContain("Move:");
		expect(liveText).not.toContain("FAILED_NESTED");
		expect(liveText).not.toContain("HELP_ONLY");
		expect(liveText).not.toContain("SHELL_STDOUT");

		live.restore(messages);
		expect(text(live)).toBe(liveText);
		messages.push(result);
		live.restore(messages);
		deliver(live, event);
		expect(text(live)).toBe(liveText);

		const replay = makeDiff(() => 30, messages);
		replay.restore(messages);
		expect(text(replay)).toBe(liveText);
	});

	it("shows only settled Bash frames live and rebuilds them from a persisted running return", () => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Start a Bash job", timestamp: 1 }];
		const updates: ToolUpdate[] = [];
		const live = makeDiff(() => 30, messages, updates);
		const { start, running, end, settled, progress } = backgroundBash("bash-1");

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
	});

	it("preserves an early settled frame before the running return is persisted", () => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Start a quick Bash job", timestamp: 1 }];
		const live = makeDiff(() => 30, messages);
		const { start, running, end, settled } = backgroundBash("bash-1");
		deliver(live, start);
		deliver(live, settled);
		deliver(live, end);
		messages.push(running);
		live.restore(messages);
		const finalText = text(live);
		expect(finalText).toContain("SETTLED_CHANGE");
		expect(finalText).not.toContain("RUNNING_CHANGE");
		expect(finalText.match(/Edit:/g)).toHaveLength(1);
	});

	it("does not put a late Bash frame in a newer turn", () => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Start a Bash job", timestamp: 1 }];
		const { start, running, end, settled } = backgroundBash("bash-1");
		const updates: ToolUpdate[] = [];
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
});

function backgroundBash(toolCallId: string) {
	const toolName = "bash";
	const start = { type: "tool_execution_start", toolCallId, toolName, args: {} } as const;
	const running: ToolResultMessage<BashToolDetails> = {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [],
		isError: false,
		timestamp: 2,
		details: {
			async: { jobId: "job-1", state: "running", type: "bash" },
			changes: [fileChangeDispatch(path.resolve("job-file.ts"), "original\n", "RUNNING_CHANGE\n")],
		},
	};
	const end = { type: "tool_execution_end", toolCallId, toolName, result: running, isError: false } as const;
	const progress: ToolUpdate = {
		type: "tool_execution_update",
		toolCallId,
		toolName,
		args: {},
		partialResult: running,
	};
	const settled: ToolUpdate = {
		...progress,
		partialResult: {
			content: [],
			details: {
				async: { jobId: "job-1", state: "completed", type: "bash" },
				changes: [fileChangeDispatch(path.resolve("job-file.ts"), "original\n", "SETTLED_CHANGE\n")],
			},
		},
	};
	return { start, running, end, settled, progress };
}
