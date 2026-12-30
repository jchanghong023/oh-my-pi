import { expect, it } from "bun:test";
import type { AgentOptions } from "@oh-my-pi/pi-agent-core";
import type { AgentSessionEventListener } from "../src/session/agent-session-events";
import { ChatBatch, watchReplies } from "../src/welink/yellow-chat";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const imageFiles = Buffer.from(
	JSON.stringify([{ file_name: "截图.png", file_path: "C:\\WeLink\\ReceiveFiles\\截图.png" }]),
).toString("base64");

it.each([
	{ kind: "text", text: "补充", files: "" },
	{ kind: "an image without a caption", text: "", files: imageFiles },
])("times the quiet window from $kind and ignores later reply fragments", ({ text, files }) => {
	const batch = new ChatBatch();
	const record = { time: 0, files: "" };
	batch.append([{ ...record, id: 1, text: "/welink on" }], 0);
	batch.append([{ ...record, id: 2, text, files }], 1000);
	batch.append(
		[
			{ ...record, id: 3, text: "【OMP】\n第一段" },
			{ ...record, id: 4, text: "【OMP】第二段" },
		],
		2000,
	);
	expect(batch.ready(2999)).toBe(false);
	expect(batch.ready(3000)).toBe(true);
	expect(batch.messages.map(m => [m.text, m.files])).toEqual([
		["/welink on", ""],
		[text, files],
	]);
});

it("sends only visible progress and complete replies, never drafts or late messages from a previous session", () => {
	let event!: AgentSessionEventListener;
	let observe: AgentOptions["onAssistantMessageEvent"];
	const session = {
		agent: {
			setAssistantMessageEventInterceptor(listener: AgentOptions["onAssistantMessageEvent"]) {
				observe = listener;
			},
		},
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
	observe!(progress, { type: "text_end", contentIndex: 0, content: "已检查。", partial: progress });
	expect(sent).toEqual([]);
	observe!(progress, { type: "done", reason: "toolUse", message: progress });
	expect(sent).toEqual(["已检查。继续验证。"]);
	const toolOnly = { ...progress, content: progress.content.slice(1, 3) };
	observe!(toolOnly, { type: "done", reason: "toolUse", message: toolOnly });
	for (const reason of ["error", "aborted"] as const) {
		const draft = { ...progress, stopReason: reason };
		observe!(draft, { type: "error", reason, error: draft });
	}
	const truncated = { ...progress, stopReason: "length" as const };
	observe!(truncated, { type: "done", reason: "length", message: truncated });
	const blank = createAssistantMessage("  ");
	observe!(blank, { type: "done", reason: "stop", message: blank });
	session.committedTranscriptGeneration++;
	const stale = createAssistantMessage("旧会话");
	observe!(stale, { type: "done", reason: "stop", message: stale });
	event({ type: "agent_start" });
	const final = createAssistantMessage("已完成");
	observe!(final, { type: "done", reason: "stop", message: final });
	event({ type: "message_end", message: final });
	event({ type: "agent_end", messages: [final] });
	expect(sent).toEqual(["已检查。继续验证。", "已完成"]);
});
