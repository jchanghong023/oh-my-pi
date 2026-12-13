import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as promptEnhancement from "@oh-my-pi/pi-coding-agent/modes/controllers/prompt-enhancement";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { withTimeout } from "@oh-my-pi/pi-utils/async";
import { gate } from "./helpers/tcodingagen16";
import { useModeHarness } from "./helpers/tcodingagen19";

const h = useModeHarness({ terminal: { columns: 120, rows: 35 } });

it("cancels an unresolved paste with one Esc even while the compact file diff is open", async () => {
	const { mode, term, dir } = h;
	const reading = gate();
	vi.spyOn(imageLoading, "loadImageInput").mockImplementationOnce(async () => {
		await reading.hold();
		return null;
	});
	try {
		await mode.init({ suppressWelcomeIntro: true });
		mode.setToolActivity("compact");
		const submitted = mode.getUserInput();
		const file = path.join(dir, "changed.txt");
		const toolCallId = "edit-before-paste";
		const toolName = "edit";
		await mode.eventController.dispatchSessionEvent({
			type: "tool_execution_start",
			toolCallId,
			toolName,
			args: { path: file },
		});
		await mode.eventController.dispatchSessionEvent({
			type: "tool_execution_end",
			toolCallId,
			toolName,
			isError: false,
			result: { content: [], details: { path: file, op: "update", diff: "@@ -1 +1 @@\n-old\n+visible diff\n" } },
		});
		mode.shell.focus(mode.composer.field);
		expect(mode.toggleCompactDetails()).toBe(true);
		await term.waitFor(rows => rows.some(row => row.includes("visible diff")), 1_200);

		const paths = ["first.png", "second.png"].map(name => path.join(dir, name).replaceAll("\\", "/"));
		term.paste(paths.map(path => `"${path}"`).join("\n"));
		await withTimeout(reading.entered, 1_200, "the pasted image never started loading");
		term.press("enter");
		term.press("escape");
		const input = await withTimeout(submitted, 1_200, "Escape did not release the waiting Enter");
		expect(input.text).toBe(paths.join(" "));
	} finally {
		reading.release();
	}
});

it("settles the old optimization before a worker view takes over and accepts a new rewrite immediately", async () => {
	const { mode, term, dir, model, modelRegistry } = h;
	const mainRewrite = Promise.withResolvers<string>();
	const enhance = vi
		.spyOn(promptEnhancement, "enhancePrompt")
		.mockReturnValueOnce(mainRewrite.promise)
		.mockResolvedValueOnce("rewritten worker draft");
	const worker = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: [], tools: [], messages: [] } }),
		agentKind: "sub",
		agentId: "enhancement-worker",
		sessionManager: SessionManager.inMemory(dir),
		settings: Settings.isolated(),
		modelRegistry,
	});
	const registry = AgentRegistry.global();
	const ref = registry.register({
		id: "enhancement-worker",
		displayName: "enhancement-worker",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: worker,
	});
	try {
		await mode.init({ suppressWelcomeIntro: true });
		await mode.renderInitialMessages();
		mode.shell.focus(mode.composer.field);
		mode.composer.setText("main draft");
		term.press("alt+u");
		await term.waitFor(rows => rows.some(row => row.includes("Optimizing prompt")), 1_200);

		await mode.focusAgentSession(ref.id);
		expect(enhance.mock.calls[0]?.[2].aborted).toBe(true);
		mode.shell.focus(mode.composer.field);
		mode.composer.setText("worker draft");
		term.press("alt+u");
		await term.waitFor(() => mode.composer.text() === "rewritten worker draft", 1_200);
		expect(enhance.mock.calls[1]?.[0]).toBe(worker);

		mainRewrite.resolve("stale main rewrite");
		await mode.unfocusSession();
		await term.waitFor(() => term.text().includes("Prompt optimization canceled"), 1_200);
		expect(term.text()).not.toContain("Optimizing prompt");
		expect(mode.composer.text()).not.toContain("stale main rewrite");
	} finally {
		mainRewrite.resolve("");
		await mode.unfocusSession();
		registry.unregister(ref.id, ref);
		await worker.dispose();
	}
});
