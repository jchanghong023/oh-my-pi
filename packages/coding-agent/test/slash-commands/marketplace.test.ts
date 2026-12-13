import { describe, expect, spyOn, test, vi } from "bun:test";
import * as os from "node:os";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";
import { withEnv } from "../helpers/Ucodingagen4";

const CATALOG_ERROR = "Marketplace catalog not found at /gone/marketplace.json. Try: /marketplace update mymkt";

describe("/marketplace interactive selector failures", () => {
	// A selector that fails to load (e.g. a deleted marketplace catalog) must surface as a status
	// line; an unhandled rejection here exits the interactive session.
	test.each(["/marketplace", "/marketplace uninstall"])("%s reports a failing selector as a status", async input => {
		const h = tuiSlash({
			sessionManager: { getCwd: () => "/tmp" },
			showPluginSelector: () => Promise.reject(new Error(CATALOG_ERROR)),
		});
		await h.run(input);
		expect(h.showStatus.mock.calls).toEqual([[`Marketplace error: ${CATALOG_ERROR}`]]);
	});
});

describe("/marketplace in company offline mode", () => {
	test.each(["upgrade", "upgrade demo@mymkt", "update", "update mymkt"])(
		"rejects %s before dispatch in TUI and text/ACP",
		async args => {
			const message = "OMP cannot check for or install plugin updates in offline mode.";
			const blocked = [
				"checkForUpdates",
				"upgradePlugin",
				"upgradeAllPlugins",
				"updateMarketplace",
				"updateAllMarketplaces",
			] as const;
			const spies = blocked.map(method =>
				spyOn(MarketplaceManager.prototype, method).mockRejectedValue(new Error(`Unexpected ${method}`)),
			);
			try {
				const cwd = os.tmpdir();
				const tui = tuiSlash({ sessionManager: { getCwd: () => cwd } });
				const reloadPlugins = vi.fn(async () => {});
				const acp = acpSlash({}, { cwd, reloadPlugins });
				await withEnv({ OMP_OFFLINE: "1" }, async () => {
					const command = `/marketplace ${args}`;
					expect(await tui.run(command)).toBe(true);
					expect(tui.showStatus.mock.calls).toEqual([[message]]);
					expect(await acp.run(command)).toEqual({ consumed: true, failed: true });
					expect(acp.printed()).toBe(message);
				});
				for (const spy of spies) expect(spy).not.toHaveBeenCalled();
				expect(reloadPlugins).not.toHaveBeenCalled();
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		},
	);
});
