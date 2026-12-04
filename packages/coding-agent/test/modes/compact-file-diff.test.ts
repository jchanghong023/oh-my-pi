import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { CompactFileDiff, type CompactDiffContext } from "@oh-my-pi/pi-coding-agent/modes/compact-file-diff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { UiNode } from "@oh-my-pi/pi-tui";
import type { BashToolDetails } from "../../src/tools/details/bash";
import type { EvalToolDetails } from "../../src/tools/details/eval";
import { FileChanges } from "../../src/tools/file-changes";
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
		shell: { size: () => ({ columns: 80, rows: 30 }), focused: () => field, native: () => false },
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

async function fileChangeDispatch(file: string, before: string | null, after: string | null) {
	const changes = new FileChanges();
	changes.add({ path: path.resolve(file), before, after });
	return (await changes.dispatches())![0]!;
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

	it("shows a filename and an omission notice for oversized diffs live and on rebuild", async () => {
		initTheme();
		const prompt: AgentMessage = { role: "user", content: "Replace the file", timestamp: 1 };
		const result: ToolResultMessage<BashToolDetails> = {
			role: "toolResult",
			toolCallId: "large-edit",
			toolName: "bash",
			isError: false,
			content: [],
			timestamp: 2,
			details: { changes: [await fileChangeDispatch("large-file.ts", "old\n".repeat(130), "new\n".repeat(130))] },
		};
		const live = makeDiff(() => 10, [prompt]);
		deliver(live, {
			type: "tool_execution_end",
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			result,
			isError: false,
		});
		const shown = text(live);
		expect(shown).toContain("large-file.ts");
		expect(shown).toContain("Diff preview omitted");
		const rebuilt = makeDiff(() => 10, [prompt, result]);
		rebuilt.restore([prompt, result]);
		expect(text(rebuilt)).toBe(shown);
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
		expect(liveText).toMatch(/Create:.*new-file\.ts/);
		expect(liveText.match(/Create:.*eval-file\.ts/g)).toHaveLength(1);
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

	it.each(["bash", "eval"] as const)(
		"shows only settled %s frames live and rebuilds them from a running return",
		async toolName => {
			initTheme();
			const messages: AgentMessage[] = [{ role: "user", content: "Start a job", timestamp: 1 }];
			const updates: ToolUpdate[] = [];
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
		},
	);

	it("preserves an early settled frame before the running return is persisted", async () => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Start a quick Bash job", timestamp: 1 }];
		const live = makeDiff(() => 30, messages);
		const { start, running, end, settled } = await backgroundJob("bash");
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

	it.each(["bash", "eval"] as const)("does not put a late %s frame in a newer turn", async toolName => {
		initTheme();
		const messages: AgentMessage[] = [{ role: "user", content: "Start a job", timestamp: 1 }];
		const { start, running, end, settled } = await backgroundJob(toolName);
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
				async: { jobId: "job-1", state: "completed", type: toolName },
				changes: [await fileChangeDispatch("job-file.ts", "original\n", "SETTLED_CHANGE\n")],
			},
		},
	};
	return { start, running, end, settled, progress };
}
