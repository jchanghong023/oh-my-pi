import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgDisplayUsageItems } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { STEP_SUMMARY_PURPOSE } from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import { STEP_SUMMARY_MARKER } from "@oh-my-pi/pi-coding-agent/utils/caption";
import { createAssistantMessage } from "../../helpers/agent-session-setup";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

const AT = new Date(2026, 0, 2, 3, 4, 5).getTime();
const USAGE = {
	input: 1_000,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 1_010,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const prompt = (): AgentMessage => ({ role: "user", content: "go", timestamp: AT });

function reply(text: string, timestamp: number, completedAt: number): AssistantMessage {
	return assistantMessage([{ type: "text", text }], { usage: USAGE, timestamp, completedAt });
}

function withHelpers(ctx: ReturnType<typeof createInteractiveModeContext>): UiHelpers {
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
	return helpers;
}

describe("EventController live turn usage footer", () => {
	it("paints the turn footer in a plain terminal", async () => {
		cfgDisplayUsageItems.set(settings, ["turn.time", "turn.tokens"]);
		const ctx = createInteractiveModeContext();
		withHelpers(ctx);
		const controller = new EventController(ctx);
		const answer = reply("Done.", AT + 1_000, AT + 3_000);

		await controller.handleEvent({ type: "message_start", message: prompt() });
		await controller.handleEvent({ type: "message_start", message: answer });
		await controller.handleEvent({ type: "message_end", message: answer });

		expect(ctx.shell.native()).toBe(false);
		expect(renderTranscript(ctx).join("\n")).toMatch(/[\d.]+(?:ms|s|m) · 1K tok this turn/);
	});
});

describe("EventController in-run loop handoff", () => {
	it("keeps each reply's metrics under that reply across pauses and the run end", async () => {
		cfgDisplayUsageItems.set(settings, ["request.delta", "request.input"]);
		const ctx = createInteractiveModeContext();
		withHelpers(ctx);
		const controller = new EventController(ctx);
		ctx.eventController = controller;
		const first = reply("first answer", AT + 1_000, AT + 3_000);
		const second = reply("second answer", AT + 5_000, AT + 8_000);
		const third = reply("third answer", AT + 9_000, AT + 11_000);

		await controller.handleEvent({ type: "agent_start" });
		await controller.handleEvent({ type: "message_start", message: prompt() });
		await controller.handleEvent({ type: "message_start", message: first });
		await controller.handleEvent({ type: "message_end", message: first });
		for (const [previous, next] of [
			[first, second],
			[second, third],
		] as const) {
			await controller.handleEvent({ type: "agent_pause", messages: [previous], yielded: true, awaiting: true });
			await controller.handleEvent({ type: "agent_start" });
			await controller.handleEvent({ type: "message_start", message: next });
			await controller.handleEvent({ type: "message_end", message: next });
		}

		const expectPairedRows = () => {
			const screen = renderTranscript(ctx).join("\n");
			const rows = screen
				.split("\n")
				.filter(line => /answer|Δ /.test(line))
				.map(line => line.trim());
			expect(rows).toEqual([
				"first answer",
				expect.stringMatching(/Δ 3\.0s.*1K/),
				"second answer",
				expect.stringMatching(/Δ 8\.0s.*1K/),
				"third answer",
				expect.stringMatching(/Δ 11\.0s.*1K/),
			]);
		};
		expectPairedRows();
		await controller.handleEvent({ type: "agent_end", messages: [first, second, third] });
		expectPairedRows();
	});
});

describe("EventController replay handoff", () => {
	it("keeps a saved step summary on its request row after a view switch", async () => {
		const sessionManager = SessionManager.inMemory(process.cwd());
		const step: AssistantMessage = {
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "bun test" } }],
			stopReason: "toolUse",
			usage: USAGE,
			timestamp: AT + 1_000,
			completedAt: AT + 6_000,
		};
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			timestamp: AT + 2_000,
			isError: false,
		};
		const user: AgentMessage = { role: "user", content: "run checks", timestamp: AT };
		sessionManager.appendMessage(user);
		sessionManager.appendMessage(step);
		sessionManager.appendMessage(result);
		journalCompletion(sessionManager, { purpose: STEP_SUMMARY_PURPOSE, role: "tiny" })?.(
			createAssistantMessage("Ran the parser tests"),
		);
		const messages = [user, step, result];
		const ctx = createInteractiveModeContext({
			sessionManager,
			session: { isStreaming: true, runStartedAt: AT },
			settings: Settings.isolated({
				"display.usage.items": ["request.delta", "request.input"],
				"display.stepSummaries": true,
			}),
		});
		const helpers = withHelpers(ctx);
		const controller = new EventController(ctx);
		ctx.eventController = controller;

		helpers.renderSessionContext({ messages } as never);
		await controller.handleEvent({ type: "agent_end", messages });

		const screen = renderTranscript(ctx).join("\n");
		expect(screen).toContain(`${STEP_SUMMARY_MARKER} Ran the parser tests`);
	});
});
