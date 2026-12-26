import { expect, test } from "bun:test";
import { fetchWellKnownModels } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

test("company intranet mode rejects the public catalog without touching the network", async () => {
	const originalOffline = process.env.OMP_OFFLINE;
	process.env.OMP_OFFLINE = "1";
	try {
		let fetches = 0;
		await expect(
			fetchWellKnownModels(async () => {
				fetches++;
				return Response.json({});
			}),
		).rejects.toThrow(/OMP_OFFLINE/);
		expect(fetches).toBe(0);
	} finally {
		if (originalOffline === undefined) delete process.env.OMP_OFFLINE;
		else process.env.OMP_OFFLINE = originalOffline;
	}
});
