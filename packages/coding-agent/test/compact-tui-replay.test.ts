import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { Message, ToolCall } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "../src/session/exit-diagnostics";
import { loadSessionFile } from "../src/session/session-loader";
import { committedTodoPhases } from "../src/tools/todo";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { interactiveFixture } from "./helpers/ucodingagen25";

const fixtureDir = `${import.meta.dir}/fixtures/tui-replay/tool-coverage`;
const editSequence = [
	"edit",
	"edit",
	"edit",
	"edit",
	"write",
	"read",
	"read",
	"read",
	"read",
	"read",
	"edit",
	"edit",
	"edit",
	"edit",
	"edit",
];
const editedFiles = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];

describe("recorded compact terminal", () => {
	const fixture = interactiveFixture("compact-tui-replay-", { columns: 160, rows: 60 });

	for (const recording of ["session.jsonl", "session/ToolcovAgentA.jsonl", "session/ToolcovAgentB.jsonl"]) {
		it(`checks the frame at every recorded tool start and result in ${recording}`, async () => {
			const { entries } = await loadSessionFile(`${fixtureDir}/${recording}`);
			const { mode, session, term } = fixture;
			await mode.init({ suppressWelcomeIntro: true });
			mode.setToolActivity("compact");
			void mode.getUserInput();

			const results = entries.flatMap(entry =>
				entry.type === "message" && entry.message.role === "toolResult" ? [entry.message.toolName] : [],
			);
			const batchStart = results.findIndex((_, index) =>
				editSequence.every((tool, offset) => results[index + offset] === tool),
			);
			expect(batchStart, "recorded edit/read sequence").toBeGreaterThanOrEqual(0);

			const dispatch = mode.eventController.dispatchSessionEvent.bind(mode.eventController);
			const calls = new Map<string, ToolCall>();
			const running = new Set<string>();
			let completed = 0;

			const diffHeaders = () =>
				term.screen().flatMap(row => Bun.stripANSI(row).match(/(?:Edit|Create|Write):.*?([a-e]\.txt)/)?.[1] ?? []);
			const checkFrame = async (checkpoint: string) => {
				await mode.shell.nextFrame();
				const screen = term.screen();
				const end = screen.length - (mode.shell.rowsBelow("compact") ?? 0);
				const start = screen.length - (mode.shell.rowsBelow("widgetsAbove") ?? 0);
				const statusRows = screen.slice(start, end);
				expect(statusRows.length, checkpoint).toBeLessThanOrEqual(8); // Six content rows and the frame.
				expect(
					statusRows.filter(row => /\b\d{2}:\d{2}:\d{2} \S+ /.test(row)).length,
					checkpoint,
				).toBeLessThanOrEqual(4);
				expect(statusRows.join("\n"), checkpoint).not.toMatch(/[+-]\d+\|.*edited[12]/);
				const batchStep = completed - batchStart;
				if (batchStep >= 4 && batchStep <= 10) {
					const files = batchStep === 4 ? editedFiles.slice(0, 4) : editedFiles;
					expect(diffHeaders(), checkpoint).toEqual(files);
					if (batchStep >= 5) {
						expect(screen.join("\n"), checkpoint).toMatch(/Write:.*e\.txt.*3 lines/);
						expect(screen.join("\n"), checkpoint).toMatch(/\b1\s+echo sample E/);
						expect(screen.join("\n"), checkpoint).toContain("Submitted text");
					}
					expect(term.screen().join("\n"), checkpoint).not.toContain("alpha edited2");
				} else if (batchStep >= 11 && batchStep <= 15) {
					expect(diffHeaders(), checkpoint).toEqual(editedFiles.slice(0, batchStep - 10));
					expect(term.screen().join("\n"), checkpoint).toContain("alpha edited2");
				}
				if (batchStep >= 4 && batchStep <= 15) {
					expect(term.scrollback().join("\n"), checkpoint).not.toMatch(/(?:Edit|Create|Write):.*?[a-e]\.txt/);
				}
			};

			for (const entry of entries) {
				if (entry.type === "custom" && entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE) {
					const data = entry.data;
					if (!isRecord(data) || typeof data.toolCallId !== "string") throw new Error("Invalid tool start");
					const call = calls.get(data.toolCallId);
					if (!call || running.has(call.id)) throw new Error(`Unexpected tool start: ${data.toolCallId}`);
					running.add(call.id);
					await dispatch({
						type: "tool_execution_start",
						toolCallId: call.id,
						toolName: call.name,
						args: call.arguments,
						intent: typeof data.intent === "string" ? data.intent : call.intent,
					});
					await checkFrame(`${call.name} ${call.id} start`);
					continue;
				}
				if (entry.type !== "message") continue;
				const { message } = entry;
				if (message.role === "user" || message.role === "assistant") {
					await dispatch({ type: "message_start", message });
					if (message.role === "assistant") {
						for (const block of message.content) {
							if (block.type === "toolCall") calls.set(block.id, block);
						}
					}
				} else if (message.role === "toolResult") {
					const { toolCallId, toolName, content, details, isError } = message;
					expect(running.delete(toolCallId), `${toolName} ${toolCallId} result without a start`).toBe(true);
					// In a live turn the todo tool commits its state before emitting this result.
					const phases = toolName === "todo" && !isError ? committedTodoPhases(message) : undefined;
					if (phases) session.setTodoPhases(phases);
					await dispatch({
						type: "tool_execution_end",
						toolCallId,
						toolName,
						result: { content, details },
						isError,
					});
				} else {
					continue;
				}
				session.agent.appendMessage(message);
				session.sessionManager.appendMessage(message);
				await dispatch({ type: "message_end", message });
				if (message.role !== "toolResult") continue;
				completed++;
				await checkFrame(`${message.toolName} ${message.toolCallId} result`);

				if (message.toolName === "todo" && isRecord(message.details) && message.details.op === "init") {
					expect(term.screen().join("\n"), "recorded todo initialization").toContain(
						"建临时根目录 main/agent-a/agent-b",
					);
				}
			}
			expect(running.size).toBe(0);
			expect(completed).toBe(results.length);
		}, 30_000);
	}

	it("restores a home-relative legacy write and labels its truncated submitted text", async () => {
		const { mode, session, term } = fixture;
		const filePath = path.join(os.homedir(), "legacy-write.txt");
		const messages: Message[] = [
			{ role: "user", content: "Write an example", timestamp: 1 },
			{
				...createAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "legacy-write",
						name: "write",
						arguments: { path: "~/legacy-write.txt", content: "first submitted line\n" + "x".repeat(52 * 1024) },
					},
				],
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: "legacy-write",
				toolName: "write",
				content: [],
				isError: false,
				details: { resolvedPath: filePath },
				timestamp: 3,
			},
		];
		for (const message of messages) {
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
		}
		await mode.init({ suppressWelcomeIntro: true });
		mode.setToolActivity("compact");
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await mode.shell.nextFrame();
		const screen = term.screen().join("\n");
		expect(screen).toMatch(/Write:.*legacy-write\.txt.*1 line/);
		expect(screen).toMatch(/\b1\s+first submitted line/);
		expect(screen).toContain("Submitted text");
		expect(screen).toContain("truncated");
	});
});
