/**
 * A tool approval waiting in the main session keeps the composer mounted, and a
 * message typed there steers the turn that asked, denying the call. When the
 * user is viewing a subagent, that submission must still reach the main
 * session: sent to the focused child, it never denies the approval.
 */
import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

describe("approval composer routing from a focused view", () => {
	it("steers the main session while its approval owns the composer, else the focused agent", async () => {
		for (const approvalOwnsComposer of [true, false]) {
			const focusedPrompt = vi.fn(async () => true);
			const viewSession = { isStreaming: true, queuedMessageCount: 0, prompt: focusedPrompt, abort: vi.fn() };
			const t = createInputContext({
				ctx: { viewSession, focusedAgentId: "Worker", approvalOwnsComposer },
				session: { isStreaming: true },
			});
			const controller = new InputController(t.ctx);
			controller.setupEditorSubmitHandler();
			submitDraft(t.editor, "keep the build dir");
			await controller.waitForSubmissionDispatches();

			expect(t.session.prompt).toHaveBeenCalledTimes(approvalOwnsComposer ? 1 : 0);
			expect(focusedPrompt).toHaveBeenCalledTimes(approvalOwnsComposer ? 0 : 1);
		}
	});

	it("keeps the approval draft local during WeLink takeover and allows /welink off", async () => {
		const yellowChat = {
			on: true,
			command(args: string | undefined) {
				if (args === "off") this.on = false;
			},
		};
		const t = createInputContext({
			ctx: { yellowChat, approvalOwnsComposer: true },
			session: { isStreaming: true },
		});
		const controller = new InputController(t.ctx);
		controller.setupEditorSubmitHandler();

		await submitDraft(t.editor, "keep the build dir");
		expect(t.editor.text()).toBe("keep the build dir");
		expect(t.session.prompt).not.toHaveBeenCalled();

		t.editor.clearDraft();
		await submitDraft(t.editor, "/welink off");
		expect(yellowChat.on).toBe(false);
		expect(t.session.prompt).not.toHaveBeenCalled();

		await submitDraft(t.editor, "now steer the turn");
		await controller.waitForSubmissionDispatches();
		expect(t.session.prompt).toHaveBeenCalledWith("now steer the turn", expect.anything());
	});
});
