import { afterEach, describe, expect, test } from "bun:test";
import { fetchWellKnownModels } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-utils";

const originalOffline = process.env.OMP_OFFLINE;

afterEach(() => {
	if (originalOffline === undefined) {
		delete process.env.OMP_OFFLINE;
	} else {
		process.env.OMP_OFFLINE = originalOffline;
	}
});

describe("models.dev catalog under OMP_OFFLINE", () => {
	test("company intranet mode rejects without touching the network", async () => {
		process.env.OMP_OFFLINE = "1";
		let fetches = 0;
		const fetchImpl: FetchImpl = async () => {
			fetches++;
			return Response.json({});
		};

		await expect(fetchWellKnownModels(fetchImpl)).rejects.toThrow(/OMP_OFFLINE/);
		expect(fetches).toBe(0);
	});

	test("normal mode still fetches the shared catalog", async () => {
		delete process.env.OMP_OFFLINE;
		let fetches = 0;
		const fetchImpl: FetchImpl = async () => {
			fetches++;
			return Response.json({ provider: {} });
		};

		await expect(fetchWellKnownModels(fetchImpl)).resolves.toEqual({ provider: {} });
		expect(fetches).toBe(1);
	});
});
