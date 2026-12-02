import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { createNoOpUIContext } from "../../src/extensibility/extensions/noop-ui-context";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal } from "../helpers/mode-terminal";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const BUSINESS_NOTES = "export-workflow.md";
const CATALOG = "Export reads only visible rows.";
const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const read = (id: string, target: string) => call(id, "read", { path: target });

function result(session: AgentSession, id: string): ToolResultMessage {
	const message = session.messages.find(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === id,
	);
	if (!message) throw new Error(`Missing tool result ${id}`);
	return message;
}

function text(message: ToolResultMessage): string {
	return message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

async function prompt(session: AgentSession, user: string, ...calls: ToolCall[]): Promise<void> {
	const done = { content: ["End of turn."] };
	session.agent.streamFn = createMockModel({ responses: [{ content: calls }], handler: done }).stream;
	expect(await session.prompt(user)).toBe(true);
}

it("reads local business notes and saves requirements without host confirmation", async () => {
	initTheme();
	await using kit = new LeanSessionKit("@pi-document-flows-", { keys: ["openai"] });
	await using cleanup = new AsyncDisposableStack();
	const cwd = kit.dir.path();
	const current = Settings.current;
	if (!current) cleanup.defer(resetSettingsForTest);
	await (current ?? Settings.init({ inMemory: true, cwd, agentDir: cwd }));
	cleanup.defer(() => VibeSessionRegistry.resetGlobalForTests());
	cleanup.defer(() => kit.disposeSessions());
	const { session, setToolUIContext } = await kit.create({
		hasUI: true,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "async.widgets": false }),
		toolNames: ["read"],
	});
	const terminal = cleanup.adopt(createModeTerminal(), term => term.dispose());
	const mode = new InteractiveMode(session, "test", setToolUIContext, undefined, undefined, undefined, terminal.frame);
	cleanup.defer(() => mode.shell.stop());
	cleanup.defer(() => mode.stop());
	await mode.handleVibeModeCommand(undefined, undefined, "requirements");

	await Bun.write(path.join(cwd, BUSINESS_NOTES), `${CATALOG}\n`);
	await prompt(
		session,
		"Investigate CSV export for operators.",
		read("business-notes", BUSINESS_NOTES),
		read("interview-example", "omp://requirements-interview.md"),
	);
	const notes = result(session, "business-notes");
	expect(notes.isError, text(notes)).toBe(false);
	expect(text(notes)).toContain(CATALOG);

	const example = result(session, "interview-example");
	expect(example.isError, text(example)).toBe(false);
	expect(text(example)).toContain("**Q2**");
	expect(text(example)).toContain("<your recommended answer>");

	const target = "requirements/csv-export/requirement.md";
	const canonicalTarget = path.join(await fs.realpath(cwd), target);
	const body = "# CSV export requirements\n运营人员 can export only their visible rows.\n";
	expect(await Bun.file(canonicalTarget).exists()).toBe(false);
	setToolUIContext(
		createNoOpUIContext(() => false),
		true,
	);
	await prompt(
		session,
		`Save that draft to ${target}.`,
		call("save-requirements", "write", { path: target, content: body }),
	);
	const saved = result(session, "save-requirements");
	expect(saved.isError, text(saved)).toBe(false);
	expect(saved.toolName).toBe("write");
	expect(text(saved)).toContain("Successfully wrote");
	expect(await fs.readFile(canonicalTarget, "utf8")).toBe(body);
	await expect(fs.access(path.join(cwd, "openspec"))).rejects.toHaveProperty("code", "ENOENT");
}, 15_000);
