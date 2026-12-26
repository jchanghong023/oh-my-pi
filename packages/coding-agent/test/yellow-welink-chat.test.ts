import { expect, it } from "bun:test";
import type { AgentSessionEventListener } from "../src/session/agent-session-events";
import { ChatBatch, watchReplies } from "../src/welink/yellow-chat";
import { createAssistantMessage } from "./helpers/agent-session-setup";

it("filters reply fragments before timing the quiet window", () => {
	const batch = new ChatBatch();
	const record = { time: 0, files: "" };
	batch.append([{ ...record, id: 1, text: "/welink on" }], 0);
	batch.append([{ ...record, id: 2, text: "补充" }], 1000);
	batch.append(
		[
			{ ...record, id: 3, text: "【OMP】\n第一段" },
			{ ...record, id: 4, text: "【OMP】第二段" },
		],
		2000,
	);
	expect(batch.ready(2999)).toBe(false);
	expect(batch.ready(3000)).toBe(true);
	expect(batch.messages.map(m => m.text)).toEqual(["/welink on", "补充"]);
});

it("sends only visible progress and complete replies, never drafts or late messages from a previous session", () => {
	let event!: AgentSessionEventListener;
	const session = {
		committedTranscriptGeneration: 0,
		isSessionTransitioning: false,
		sessionManager: { getSessionId: () => "same-session" },
		subscribe(listener: AgentSessionEventListener) {
			event = listener;
			return () => {};
		},
	};
	const sent: string[] = [];
	watchReplies(session, text => sent.push(text));
	const progress = createAssistantMessage("已检查。");
	progress.stopReason = "toolUse";
	progress.content.push(
		{ type: "thinking", thinking: "internal" },
		{ type: "toolCall", id: "1", name: "read", arguments: { path: "private" } },
		{ type: "text", text: "继续验证。" },
	);
	event({ type: "message_end", message: progress });
	expect(sent).toEqual(["已检查。继续验证。"]);
	event({ type: "message_end", message: { ...progress, content: progress.content.slice(1, 3) } });
	for (const stopReason of ["error", "aborted", "length"] as const) {
		event({ type: "message_end", message: { ...progress, stopReason } });
	}
	event({ type: "message_end", message: createAssistantMessage("  ") });
	session.committedTranscriptGeneration++;
	event({ type: "message_end", message: createAssistantMessage("旧会话") });
	event({ type: "agent_start" });
	const final = createAssistantMessage("已完成");
	event({ type: "message_end", message: final });
	event({ type: "agent_end", messages: [final] });
	expect(sent).toEqual(["已检查。继续验证。", "已完成"]);
});
