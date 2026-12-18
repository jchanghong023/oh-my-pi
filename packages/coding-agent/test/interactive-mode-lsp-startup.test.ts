import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "@oh-my-pi/pi-coding-agent/lsp/startup-events";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { LspStartupServerInfo } from "@oh-my-pi/pi-coding-agent/tools";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode LSP startup events", () => {
	const h = useModeHarness({ eventBus: true });

	it("stays silent on successful startup and suppresses startup warnings when quiet", async () => {
		const server: LspStartupServerInfo = { name: "rust-analyzer", status: "connecting", fileTypes: [".rs"] };
		const lspServers = [{ ...server }];
		const mode = new InteractiveMode(h.session, "test", () => {}, lspServers, undefined, h.eventBus, h.term.frame);
		try {
			await mode.init();
			const showStatus = vi.spyOn(mode, "showStatus");
			lspServers[0] = { ...server, status: "ready" };
			h.eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, {
				type: "completed",
				servers: [{ ...server, status: "ready" }],
			} satisfies LspStartupEvent);
			expect(showStatus).not.toHaveBeenCalled();

			cfgStartupQuiet.set(h.session.settings, true);
			const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
			h.eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, {
				type: "failed",
				error: "rust-analyzer timed out",
			} satisfies LspStartupEvent);
			expect(showWarning).not.toHaveBeenCalled();
		} finally {
			mode.stop();
		}
	});

	it("shows a brief startup error without disturbing the draft or exposing credentials", async () => {
		const { mode, term } = h;
		await mode.init({ suppressWelcomeIntro: true });
		mode.composer.setText("unfinished draft");
		mode.showStartupError("Could not load integration: token=private-ui-secret\nverbose continuation");
		await mode.renderInitialMessages({ preserveExistingChat: true });
		await term.settle();

		expect(term.text().match(/Could not load integration/g)).toHaveLength(1);
		expect(term.text()).toContain("token=[REDACTED]");
		expect(term.text()).not.toMatch(/private-ui-secret|verbose continuation/);
		expect(mode.composer.text()).toBe("unfinished draft");
	});

	it("surfaces a sanitized warning when session persistence fails", async () => {
		const { mode, session } = h;
		await mode.init();
		await session.sessionManager.ensureOnDisk();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const writeFailure = vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw Object.assign(new Error("ENOSPC:\tdisk full\n\u001b[31mretry later\u001b[0m"), { code: "ENOSPC" });
		});
		session.sessionManager.appendCustomEntry("persistence-failure-probe", {});

		expect(showWarning).toHaveBeenCalledTimes(1);
		const warning = showWarning.mock.calls[0]?.[0] ?? "";
		expect(warning).toContain("Session persistence failed: ENOSPC:");
		expect(warning).toContain("Unsaved entries remain in memory");
		expect(warning).not.toMatch(/[\t\n\u001b]/);
		writeFailure.mockRestore();
		session.sessionManager.appendCustomEntry("persistence-recovery-probe", {});
	});
});
