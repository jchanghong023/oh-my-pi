import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { compactThinkingDetail } from "../../src/modes/interactive/compact-dock";

function thinkingMessage(thinking: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "thinking", thinking }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-test",
		usage: {} as AssistantMessage["usage"],
		stopReason: "stop",
		timestamp: 1,
	};
}

describe("compact thinking preview", () => {
	it("shows the newest line, fitted to the detail width", () => {
		const detail = compactThinkingDetail(
			thinkingMessage("first line stays hidden\n\nsecond line is the newest tail"),
			true,
			18,
			false,
		);
		expect(detail).not.toContain("first line");
		expect(detail).toContain("newest tail");
		expect(detail.length).toBeLessThanOrEqual(18);
	});

	it("stays empty when thinking is hidden or carries no displayable prose", () => {
		expect(compactThinkingDetail(thinkingMessage("secret reasoning"), true, 40, true)).toBe("");
		expect(compactThinkingDetail(thinkingMessage("…"), true, 40, false)).toBe("");
		expect(compactThinkingDetail(thinkingMessage("<!-- -->"), true, 40, false)).toBe("");
	});

	it("drops fenced code in prose-only mode", () => {
		const detail = compactThinkingDetail(thinkingMessage("plan\n```js\nconst hidden = 1;\n```"), true, 40, false);
		expect(detail.startsWith("plan")).toBe(true);
		expect(detail).not.toContain("hidden");
	});
});
