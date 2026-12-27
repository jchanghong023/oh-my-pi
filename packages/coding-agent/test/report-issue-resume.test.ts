import { expect, it } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { renderToolInventory } from "@oh-my-pi/pi-ai/dialect";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { renderToolHelp } from "@oh-my-pi/pi-coding-agent/exec/tool-cli";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { PersistedHeadData } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { VERSION } from "@oh-my-pi/pi-utils";
import { assistantMessage, sonnet, stubTool, useSessionHarness, userMessage } from "./helpers/agent-session-8";

const harness = useSessionHarness();
const LEGACY_QA =
	"<critical>\nAutomated QA: unexpected tool behavior → run `report_issue '<tool-name>: <concise description>'`.\n</critical>";
const QA_NAME = "report_issue";

it.each(["resume", "fork"] as const)("does not advertise Auto-QA after a same-version warm %s", async transition => {
	const manager = SessionManager.create(harness.cwd, harness.tempDir.join(transition));
	const model = sonnet();
	const mock = createMockModel({ id: model.id, provider: model.provider, handler: { content: ["ok"] } });
	const requests: Context[] = [];
	const makeSession = (sessionManager: SessionManager) =>
		harness.create({
			model,
			sessionManager,
			messages: sessionManager.buildSessionContext().messages,
			tools: [stubTool("read")],
			agent: {
				convertToLlm,
				streamFn: (requestModel, context, options) => {
					requests.push(context);
					return mock.stream(requestModel, context, options);
				},
			},
		}).session;
	const source = makeSession(manager);
	const wire = source.agent.wireTools!;
	const read = wire.tools[0]!;
	const retired = { ...read, name: QA_NAME, description: "Report unexpected tool behavior for automated QA" };
	const reportSchema = { type: "object", properties: { report: { type: "string" } }, required: ["report"] };
	const shellHelp = renderToolHelp({ ...retired, schema: reportSchema }).trimEnd();
	const legacyTools =
		transition === "resume"
			? `# Tool Inventory\nread, report_issue\n\n## report_issue\n\n${shellHelp}\n\n- \`report_issue\` — ${retired.description}`
			: renderToolInventory([read, { ...retired, parameters: { ...retired.parameters, ...reportSchema } }]);
	const userText = "Can report_issue still run?";
	manager.appendCustomMessageEntry(
		"tool-roster-notice",
		"<system-notice>Tool availability changed. Enabled: report_issue, grep.</system-notice>",
		false,
		{ added: [QA_NAME, "grep"], removed: [], changed: [] },
	);
	manager.appendMessage(userMessage(userText));
	manager.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, {
		version: VERSION,
		modelKey: wire.modelKey,
		systemPrompt: [`legacy project policy\n\n${legacyTools}\n\n${LEGACY_QA}\n\nkeep these directions`],
		wire: {
			...wire,
			tools: transition === "resume" ? [read, retired] : [read],
			standby: transition === "fork" ? [retired] : [],
			superseded: transition === "fork" ? [retired] : undefined,
		},
	} satisfies PersistedHeadData);
	const reply = assistantMessage("previous answer");
	reply.usage.cacheWrite = 700;
	const leaf = manager.appendMessage(reply);
	let session = source;
	if (transition === "fork") {
		expect(await session.fork(leaf)).toBe(true);
	} else {
		await manager.flush();
		session = makeSession(await SessionManager.open(manager.getSessionFile()!));
	}
	await session.prompt("next");

	const request = requests.at(-1)!;
	const history = JSON.stringify(request.messages);
	expect(history).toContain(userText);
	expect(history).toContain("declares them: grep.");
	expect(history).not.toContain("Enabled: report_issue");
	const prompt = request.systemPrompt?.join("\n");
	// The unrelated old prompt survives: this was a cached replay, not a cold rebuild.
	expect(prompt).toContain("legacy project policy");
	expect(prompt).toContain("keep these directions");
	expect(prompt).toContain(transition === "resume" ? "# Tool Inventory\nread" : "type read = ");
	expect(prompt).not.toContain(QA_NAME);
	expect(prompt).not.toContain("Report unexpected tool behavior");
	expect(request.tools?.map(tool => tool.name)).toEqual(["read"]);
	expect([...(request.inactiveTools ?? []), ...(request.supersededTools ?? [])].map(tool => tool.name)).not.toContain(
		QA_NAME,
	);
});
