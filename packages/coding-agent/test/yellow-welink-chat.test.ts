import { expect, it } from "bun:test";
import type { AgentSessionEventListener } from "../src/session/agent-session-events";
import { ChatBatch, watchFinalAnswers } from "../src/welink/yellow-chat";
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

function pendingAnswer() {
	let event!: AgentSessionEventListener;
	let wake!: () => void;
	let busy = true;
	const session = {
		isStreaming: false,
		isRunActive: false,
		isSessionTransitioning: false,
		sessionTransitionGeneration: 0,
		subscribe(listener: AgentSessionEventListener) {
			event = listener;
			return () => {};
		},
		subscribeWakeState(listener: () => void) {
			wake = listener;
			return () => {};
		},
	};
	let on = false;
	const sent: string[] = [];
	const stop = watchFinalAnswers(
		session,
		() => busy,
		text => {
			if (on) sent.push(text);
		},
	);
	event({ type: "agent_end", messages: [createAssistantMessage("最终回答")] });
	return {
		session,
		sent,
		enable() {
			on = true;
		},
		settle() {
			busy = false;
			wake();
		},
		[Symbol.dispose]: () => stop[Symbol.dispose](),
	};
}

it("decides whether to reply once, when the background work settles", () => {
	using turn = pendingAnswer();
	turn.enable();
	turn.settle();
	turn.settle();
	expect(turn.sent).toEqual(["最终回答"]);
});

it("drops the previous session's answer on a late wake", () => {
	using turn = pendingAnswer();
	turn.enable();
	turn.session.sessionTransitionGeneration++;
	turn.settle();
	expect(turn.sent).toEqual([]);
});
