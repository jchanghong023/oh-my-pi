import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { CompactFileDiff, type CompactDiffContext } from "@oh-my-pi/pi-coding-agent/modes/compact-file-diff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { UiNode } from "@oh-my-pi/pi-tui";
import type { BashToolDetails } from "../../src/tools/details/bash";
import { initTheme } from "../../src/ui/theme/service";

function makeDiff(availableRows: () => number, messages: readonly AgentMessage[] = []): CompactFileDiff {
	const field = new UiNode("editor", {});
	const sessionManager = SessionManager.inMemory(process.cwd());
	const ctx: CompactDiffContext = {
		displayMode: "compact",
		viewSession: {
			sessionManager,
			agent: { state: { messages } },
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
		const tall = makeDiff(() => 8);
		deliver(tall, editEvent("2", path.resolve("b.ts"), long));
		deliver(tall, editEvent("3", path.resolve("c.ts"), long));
		const capped = tall.render(80);
		expect(capped.length).toBeLessThanOrEqual(8);
		// A first card taller than the dock still announces the other files.
		const over = Bun.stripANSI(capped.join("\n"));
		expect(over).toContain("+1 more file");
	});

	it("collects distinct successful Bash edits from live and replay without duplicating them", () => {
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
			},
		};
		function fileReport(marker: string) {
			return { path: path.resolve("same-file.ts"), op: "update", diff: `@@ -1 +1 @@\n-old\n+${marker}\n` };
		}

		const messages: AgentMessage[] = [prompt];
		const live = makeDiff(() => 20, messages);
		const event = {
			type: "tool_execution_end" as const,
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			result: { content: result.content, details: result.details },
			isError: result.isError,
		};
		deliver(live, event);
		deliver(live, event);
		const text = (diff: CompactFileDiff) => Bun.stripANSI(diff.render(80).join("\n"));
		const liveText = text(live);
		expect(liveText.match(/Edit:/g)).toHaveLength(2);
		expect(liveText).toContain("FIRST_NESTED");
		expect(liveText).toContain("SECOND_NESTED");
		expect(liveText).not.toContain("FAILED_NESTED");
		expect(liveText).not.toContain("HELP_ONLY");
		expect(liveText).not.toContain("SHELL_STDOUT");

		live.restore(messages);
		expect(text(live)).toBe(liveText);
		messages.push(result);
		live.restore(messages);
		deliver(live, event);
		expect(text(live)).toBe(liveText);

		const replay = makeDiff(() => 20, messages);
		replay.restore(messages);
		expect(text(replay)).toBe(liveText);
	});
});
