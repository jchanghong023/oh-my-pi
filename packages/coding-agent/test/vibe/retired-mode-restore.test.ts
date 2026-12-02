import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { useModeHarness } from "../helpers/tcodingagen19";

describe("persisted Vibe mode restoration", () => {
	const h = useModeHarness({ session: () => ({ createVibeTools: () => [] }) });

	it("clears a retired /proposal session instead of activating ordinary /vibe", async () => {
		const manager = h.session.sessionManager;
		manager.appendModeChange("vibe", { workModeId: "proposal" });

		await h.mode.init({ suppressWelcomeIntro: true });

		expect(h.session.getVibeModeState()).toBeUndefined();
		expect(manager.buildSessionContext().mode).toBe("none");
	});

	it("does not activate a new mode before the unsupported mode's exit is durable", async () => {
		const { mode, session } = h;
		const manager = session.sessionManager;
		manager.appendModeChange("vibe", { workModeId: "unrecognized-mode" });
		vi.spyOn(manager, "appendEntriesAtomically").mockRejectedValueOnce(new Error("journal unavailable"));

		await expect(mode.handleVibeModeCommand(undefined, undefined, "team")).rejects.toThrow("journal unavailable");
		expect(session.getVibeModeState()).toBeUndefined();
		expect(manager.buildSessionContext()).toMatchObject({
			mode: "vibe",
			modeData: { workModeId: "unrecognized-mode" },
		});

		await mode.handleVibeModeCommand(undefined, undefined, "team");
		expect(session.getVibeModeState()).toEqual({ enabled: true, workModeId: "team" });
	});

	it("retires persisted workers even across branches before another mode can reuse them", async () => {
		const { mode, session } = h;
		const manager = session.sessionManager;
		const retiredMode = manager.appendModeChange("vibe", { workModeId: "unknown-legacy-work-mode" });
		await manager.ensureOnDisk();
		const parentFile = manager.getSessionFile()!;
		const workerIds = ["retired-off-branch-worker", "retired-on-branch-worker"];
		try {
			for (const id of workerIds) {
				manager.branch(retiredMode);
				const timestamp = new Date().toISOString();
				const childSessionFile = `${id}.jsonl`;
				const base = {
					version: VIBE_LIFECYCLE_VERSION,
					id,
					ownerId: MAIN_AGENT_ID,
					parentSessionId: manager.getSessionId(),
				};
				manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
					...base,
					action: "spawn",
					cli: "scout",
					agent: "scout",
					childSessionFile,
					createdAt: Date.now(),
				});
				manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base, action: "turn-settled", turn: 1 });
				await Bun.write(
					path.join(parentFile.slice(0, -6), childSessionFile),
					[
						{
							type: "session",
							version: CURRENT_SESSION_VERSION,
							id,
							cwd: h.dir,
							timestamp,
							parentSession: parentFile,
						},
						{
							type: "session_init",
							id: "init",
							parentId: null,
							timestamp,
							systemPrompt: [],
							task: "Investigate requirements",
							tools: ["read"],
							agent: "scout",
						},
					]
						.map(entry => JSON.stringify(entry))
						.join("\n") + "\n",
				);
			}
			await mode.init({ suppressWelcomeIntro: true });
			expect(session.getVibeModeState()).toBeUndefined();
			const reopened = await SessionManager.open(parentFile);
			try {
				expect(reopened.buildSessionContext().mode).toBe("none");
				const entries = reopened.getEntries();
				for (const id of workerIds) {
					expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
					expect(entries).toContainEqual(
						expect.objectContaining({
							type: "custom",
							customType: VIBE_LIFECYCLE_CUSTOM_TYPE,
							data: expect.objectContaining({ id, action: "tombstone", reason: "mode-exit" }),
						}),
					);
				}
			} finally {
				await reopened.close();
			}

			await mode.handleVibeModeCommand(undefined, undefined, "team");
			expect(session.getVibeModeState()).toEqual({ enabled: true, workModeId: "team" });
			await manager.flush();
			VibeSessionRegistry.resetGlobalForTests();
			expect(await session.switchSession(parentFile)).toBe(true);
			expect(VibeSessionRegistry.global().listIdsByOwner(MAIN_AGENT_ID)).toEqual([]);
		} finally {
			for (const id of workerIds) AgentRegistry.global().unregister(id);
			VibeSessionRegistry.resetGlobalForTests();
		}
	});

	it("still restores ordinary /vibe without a persisted work-mode ID", async () => {
		h.session.sessionManager.appendModeChange("vibe");

		await h.mode.init({ suppressWelcomeIntro: true });

		expect(h.session.getVibeModeState()).toEqual({ enabled: true });
	});
});
