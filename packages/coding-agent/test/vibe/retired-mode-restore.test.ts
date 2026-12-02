import { describe, expect, it } from "bun:test";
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

	it("still restores ordinary /vibe without a persisted work-mode ID", async () => {
		h.session.sessionManager.appendModeChange("vibe");

		await h.mode.init({ suppressWelcomeIntro: true });

		expect(h.session.getVibeModeState()).toEqual({ enabled: true });
	});
});
