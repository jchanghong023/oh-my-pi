/**
 * Esc on a turn the model has not answered yet (no text, no reasoning, no tool call) withdraws
 * the turn instead of leaving an empty reply: the prompt goes back into the composer and the
 * branch no longer carries it, so resending cannot duplicate it.
 */
import { describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { pressKey, transcriptText } from "./helpers/mode-terminal";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeHarness } from "./helpers/tcodingagen19";

const PROMPT = "explain the build";

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for the escape restore");
		await Bun.sleep(5);
	}
}

describe("Esc before the model answers", () => {
	it("withdraws the turn and returns its prompt to the editor", async () => {
		// The first token never arrives: the request sits in the mock's delay until the abort.
		const model = createMockModel({ responses: [{ delayMs: 60_000, content: ["late"] }] });
		const h = await createModeHarness({
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
			startTerminal: true,
			terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
		});
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			h.mode.composer.setText(PROMPT);
			h.mode.composer.submit();
			await until(() => model.calls.length === 1);

			pressKey(h.mode.shell, "escape");
			await until(() => h.mode.composer.text() === PROMPT);
			await h.term.settle();

			expect(h.mode.composer.text()).toBe(PROMPT);
			const branch = h.session.sessionManager.getBranch();
			expect(branch.some(entry => entry.type === "message" && entry.message.role === "user")).toBe(false);
			expect(transcriptText(h.mode.shell)).not.toContain(PROMPT);
		} finally {
			await h.dispose();
		}
	});

	for (const context of ["kept", "compacted"] as const) {
		it(`stops only the approval turn after a silently aborted plan proposal (${context} context)`, async () => {
			const model = createMockModel({
				responses: [{ content: ["finished work"] }, { delayMs: 60_000, content: ["late"] }],
			});
			const h = await createModeHarness({
				setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
				agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
				startTerminal: true,
				terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
			});
			try {
				await h.mode.init({ suppressWelcomeIntro: true });
				await h.session.prompt(PROMPT);
				await h.session.waitForIdle();
				const proposal = createAssistantMessage("");
				proposal.content = [];
				proposal.stopReason = "aborted";
				h.session.sessionManager.appendMessage(proposal);
				// Compaction leaves the typed prompt on the branch but not in the model's context.
				if (context === "kept") h.session.agent.appendMessage(proposal);
				else h.session.agent.replaceMessages([]);
				const before = h.session.sessionManager.getBranch().map(entry => entry.id);

				const approval = h.session.prompt("Plan approved", { synthetic: true });
				await until(() => model.calls.length === 2);
				pressKey(h.mode.shell, "escape");
				await approval;
				await h.session.waitForIdle();
				await h.term.settle();

				const after = h.session.sessionManager.getBranch().map(entry => entry.id);
				expect(after.slice(0, before.length)).toEqual(before);
				expect(h.mode.composer.text()).toBe("");
			} finally {
				await h.dispose();
			}
		});
	}

	it("leaves a turn that already reasoned to the ordinary abort", async () => {
		const h = await createModeHarness({});
		try {
			h.session.agent.state.isStreaming = true;
			h.session.agent.state.messages.push({ role: "user", content: "keep going", timestamp: Date.now() });
			const assistant = createAssistantMessage("");
			assistant.content = [{ type: "thinking", thinking: "weighing the options" }];
			h.session.agent.state.messages.push(assistant);

			expect(h.mode.restoreUnstartedTurn()).toBe(false);
		} finally {
			await h.dispose();
		}
	});
});

describe("Scheduled prompt handback", () => {
	it("shows the deterministic refusal reason beside the restored text", async () => {
		const h = await createModeHarness({});
		try {
			const shown = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
			let accepted = false;
			h.mode.restoreDroppedPrompt({
				text: "send this later",
				reason: "No API key found for anthropic.",
				acceptScheduledHandback: () => {
					accepted = true;
				},
			});
			expect(shown).toHaveBeenCalledWith("No API key found for anthropic.");
			expect(accepted).toBe(true);
			expect(h.mode.composer.text()).toBe("send this later");
		} finally {
			await h.dispose();
		}
	});

	it("holds the refusal while an agent is viewed and restores it on return to the main session", async () => {
		const h = await createModeHarness({});
		try {
			const shown = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
			let accepted = false;
			const reason = "No API key found for anthropic.";
			const prompt = {
				text: "send this later",
				reason,
				acceptScheduledHandback: () => {
					accepted = true;
				},
			};
			Object.defineProperty(h.mode, "focusedAgentId", { configurable: true, get: () => "agent-1" });
			h.mode.restoreDroppedPrompt(prompt);
			expect(h.mode.composer.text()).toBe("");
			expect(shown).not.toHaveBeenCalled();
			expect(accepted).toBe(false);

			// Staying in an agent view (another clear) must not steal the schedule from the main editor.
			h.mode.clearTransientSessionUi({ viewOnly: true });
			expect(h.mode.composer.text()).toBe("");
			expect(accepted).toBe(false);

			Object.defineProperty(h.mode, "focusedAgentId", { configurable: true, get: () => undefined });
			h.mode.clearTransientSessionUi({ viewOnly: true });
			expect(shown).toHaveBeenCalledWith(reason);
			expect(accepted).toBe(true);
			expect(h.mode.composer.text()).toBe("send this later");
		} finally {
			await h.dispose();
		}
	});

	it("holds the refusal while the draft addresses an agent and restores it once the address clears", async () => {
		const h = await createModeHarness({});
		try {
			const shown = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
			let accepted = false;
			h.mode.composer.setAddressee(() => ({ doing: "" }));
			h.mode.composer.addressTo(["worker-1"]);
			expect(h.mode.composer.address()).toBeDefined();

			h.mode.restoreDroppedPrompt({
				text: "send this later",
				reason: "The provider is disabled.",
				acceptScheduledHandback: () => {
					accepted = true;
				},
			});
			h.mode.clearTransientSessionUi({ viewOnly: true });
			expect(h.mode.composer.text()).not.toContain("send this later");
			expect(accepted).toBe(false);

			h.mode.composer.clearAddress();
			await until(() => h.mode.composer.text() === "send this later");
			expect(shown).toHaveBeenCalledWith("The provider is disabled.");
			expect(accepted).toBe(true);
		} finally {
			await h.dispose();
		}
	});

	it("drops a held refusal instead of pouring it into a replacement session", async () => {
		const h = await createModeHarness({});
		try {
			const shown = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
			let accepted = false;
			let sessionId = "session-a";
			vi.spyOn(h.mode.sessionManager, "getSessionId").mockImplementation(() => sessionId);
			Object.defineProperty(h.mode, "focusedAgentId", { configurable: true, get: () => "agent-1" });
			h.mode.restoreDroppedPrompt({
				text: "send this later",
				reason: "No API key found for anthropic.",
				acceptScheduledHandback: () => {
					accepted = true;
				},
			});

			// Another session took the transcript before the view returned to main.
			sessionId = "session-b";
			Object.defineProperty(h.mode, "focusedAgentId", { configurable: true, get: () => undefined });
			h.mode.clearTransientSessionUi({ viewOnly: true });
			expect(h.mode.composer.text()).toBe("");
			expect(shown).not.toHaveBeenCalled();
			expect(accepted).toBe(false);

			// Nothing stale resurfaces even if an old id is seen again later.
			sessionId = "session-a";
			h.mode.clearTransientSessionUi({ viewOnly: true });
			expect(h.mode.composer.text()).toBe("");
			expect(accepted).toBe(false);
		} finally {
			await h.dispose();
		}
	});

	it("clears held refusals when the session is replaced while the draft is addressed", async () => {
		const h = await createModeHarness({});
		try {
			const shown = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
			let accepted = false;
			h.mode.composer.setAddressee(() => ({ doing: "" }));
			h.mode.composer.addressTo(["worker-1"]);
			h.mode.restoreDroppedPrompt({
				text: "send this later",
				reason: "The provider is disabled.",
				acceptScheduledHandback: () => {
					accepted = true;
				},
			});

			h.mode.clearTransientSessionUi({ sessionReplaced: true });
			h.mode.composer.clearAddress();
			await until(() => h.mode.composer.address() === undefined);
			expect(h.mode.composer.text()).not.toContain("send this later");
			expect(shown).not.toHaveBeenCalled();
			expect(accepted).toBe(false);
		} finally {
			await h.dispose();
		}
	});
});
