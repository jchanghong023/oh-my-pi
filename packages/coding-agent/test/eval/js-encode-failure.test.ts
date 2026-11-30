import { afterEach, describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import type { ToolSession } from "../../src/tools";

afterEach(async () => {
	await disposeAllVmContexts();
});

function toolSession(cwd: string, tool?: AgentTool): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getToolByName: (name: string) => (tool?.name === name ? tool : undefined),
	};
}

describe("a JavaScript cell whose outbound frame cannot be encoded", () => {
	it("fails that call only and keeps the worker state", async () => {
		using dir = TempDir.createSync("@omp-js-encode-failure-");
		const sessionId = `js-encode-failure:${crypto.randomUUID()}`;
		// Accepts any argument shape, so the failure happens in frame encoding
		// (bun:jsc cannot clone a function) rather than in argument validation.
		const acceptsAnything: AgentTool = {
			name: "acceptsAnything",
			label: "Accepts anything",
			description: "A host operation that accepts any argument shape",
			parameters: { type: "object", properties: {}, additionalProperties: true },
			execute: async () => ({
				content: [{ type: "text", text: "the host operation ran" }],
				details: {},
			}),
		};
		const session = (): ToolSession => toolSession(dir.path(), acceptsAnything);

		const failed = await executeJs(
			[
				"globalThis.survive = 42;",
				"try {",
				"  await tool.acceptsAnything({ callback: () => 1 });",
				'  console.log("the call unexpectedly succeeded");',
				"} catch (error) {",
				"  console.log('call-error=' + error.message);",
				"}",
			].join("\n"),
			{ session: session(), sessionId },
		);
		expect(failed.cancelled).toBe(false);
		expect(failed.exitCode).toBe(0);
		expect(failed.output).toContain("call-error=The object can not be cloned.");
		expect(failed.output).not.toContain("the call unexpectedly succeeded");

		const next = await executeJs("console.log('survive=' + globalThis.survive);", {
			session: session(),
			sessionId,
		});
		expect(next.exitCode).toBe(0);
		expect(next.output).toContain("survive=42");
	});
});
