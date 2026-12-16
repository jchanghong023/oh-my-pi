import { describe, expect, it } from "bun:test";
import type { FreeModelPerf } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { orderFreeModels } from "@oh-my-pi/pi-coding-agent/session/free-ranking";

const a = { provider: "opencode-go", id: "a" };
const b = { provider: "opencode-go", id: "b" };

function measured(ttftMs: number | null, tps: number | null, degraded = false): FreeModelPerf {
	return { ttftMs, tps, degraded };
}

describe("free model ranking", () => {
	it.each([
		{ aPerf: measured(500, 30), bPerf: measured(2000, 100), expected: [b, a] },
		{ aPerf: measured(500, 100), bPerf: measured(4000, 130), expected: [a, b] },
	])("weighs both first-token time and the 500-token generation", ({ aPerf, bPerf, expected }) => {
		const rows = orderFreeModels(
			[a, b],
			new Map([
				["opencode-go/a", aPerf],
				["opencode-go/b", bPerf],
			]),
		);
		expect(rows.map(row => row.model)).toEqual([...expected]);
	});

	it("falls back to finite catalog speeds and keeps unmeasured candidates with stable ties", () => {
		const models = [
			{ ...b, tps: 50 },
			{ ...a, tps: 50 },
			{ ...a, id: "unknown", tps: 0 },
		];
		const rows = orderFreeModels(
			models,
			new Map([
				["opencode-go/a", measured(Infinity, NaN)],
				["opencode-go/b", measured(null, -20)],
				["opencode-go/revoked", measured(5, 1000)],
			]),
		);
		expect(rows.map(row => row.key)).toEqual(["opencode-go/a", "opencode-go/b", "opencode-go/unknown"]);
		expect(rows.map(row => row.seconds)).toEqual([10, 10, Infinity]);
	});

	it("keeps a failed fast model as a fallback, then lets it lead after a successful sample", () => {
		const perf = new Map([["opencode-go/a", measured(200, 100, true)]]);
		expect(orderFreeModels([a, b], perf).map(row => row.model)).toEqual([b, a]);
		perf.set("opencode-go/a", measured(200, 100));
		expect(orderFreeModels([a, b], perf).map(row => row.model)).toEqual([a, b]);
	});
});
