import { expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import type { VibeToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { createNoOpUIContext } from "../../src/extensibility/extensions/noop-ui-context";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal } from "../helpers/mode-terminal";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { finishedVibeRun } from "../helpers/Ucodingagen20";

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

async function prompt(session: AgentSession, user: string, ...content: MockContent[]): Promise<void> {
	const done = { content: ["End of turn."] };
	session.agent.streamFn = createMockModel({ responses: [{ content }], handler: done }).stream;
	expect(await session.prompt(user)).toBe(true);
}

async function openDocumentMode(kit: LeanSessionKit, cleanup: AsyncDisposableStack, cwd = kit.dir.path()) {
	initTheme();
	const current = Settings.current;
	if (!current) cleanup.defer(resetSettingsForTest);
	await (current ?? Settings.init({ inMemory: true, cwd, agentDir: cwd }));
	cleanup.defer(() => VibeSessionRegistry.resetGlobalForTests());
	cleanup.defer(() => kit.disposeSessions());
	const { session, setToolUIContext } = await kit.create({
		cwd,
		hasUI: true,
		settings: Settings.isolated({ "tools.approvalMode": "yolo", "async.widgets": false }),
		toolNames: ["read"],
	});
	const terminal = cleanup.adopt(createModeTerminal(), term => term.dispose());
	const mode = new InteractiveMode(session, "test", setToolUIContext, undefined, undefined, undefined, terminal.frame);
	cleanup.defer(() => mode.shell.stop());
	cleanup.defer(() => mode.stop());
	return { mode, session, setToolUIContext };
}

it("reads local business notes and saves requirements without host confirmation", async () => {
	await using kit = new LeanSessionKit("@pi-document-flows-", { keys: ["openai"] });
	await using cleanup = new AsyncDisposableStack();
	const cwd = kit.dir.path();
	const { mode, session, setToolUIContext } = await openDocumentMode(kit, cleanup);
	await mode.handleVibeModeCommand(undefined, undefined, "requirements");

	await Bun.write(path.join(cwd, BUSINESS_NOTES), `${CATALOG}\n`);
	const model = createMockModel({
		responses: [{ content: [read("business-notes", BUSINESS_NOTES)] }],
		handler: { content: ["End of turn."] },
	});
	session.agent.streamFn = model.stream;
	expect(await session.prompt("Investigate CSV export for operators.")).toBe(true);
	const notes = result(session, "business-notes");
	expect(notes.isError, text(notes)).toBe(false);
	expect(text(notes)).toContain(CATALOG);

	const modelContext = JSON.stringify(model.calls[0]?.context.messages);
	expect(modelContext).toContain("**Q2**");
	expect(modelContext).toContain("<建议答案>");
	expect(modelContext).toMatch(/无 Git 仓库[^。]*主工作目录/);

	const target = "docs/areq/IR-123/requirements.md";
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

it("places fresh requirements guidance before both a direct and a queued interview response", async () => {
	await using kit = new LeanSessionKit("@pi-document-flows-", { keys: ["openai"] });
	await using cleanup = new AsyncDisposableStack();
	const { mode, session } = await openDocumentMode(kit, cleanup);
	await mode.handleVibeModeCommand(undefined, undefined, "requirements");
	const opening = "Explore which rows a CSV export should include.";
	const followUp = "The export should include only visible rows.";
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const model = createMockModel({
		responses: [
			async () => {
				started.resolve();
				await release.promise;
				return { content: ["Which subset should the export include?"] };
			},
			{ content: ["Confirmed."] },
		],
	});
	session.agent.streamFn = model.stream;
	const first = session.prompt(opening);
	try {
		await started.promise;
		expect(await session.followUp(followUp, undefined, { reportAdmission: true })).toBe(true);
	} finally {
		release.resolve();
		await first;
	}
	await session.waitForIdle();

	expect(model.calls).toHaveLength(2);
	const initial = JSON.stringify(model.calls[0]!.context.messages);
	expect(initial).toMatch(/\*\*Q2\*\*[\s\S]*Explore which rows/);
	const queued = JSON.stringify(model.calls[1]!.context.messages);
	expect(queued).toMatch(/Which subset should the export include\?[\s\S]*\*\*Q2\*\*[\s\S]*The export should include/);
	expect(queued.split(followUp)).toHaveLength(2);
}, 10_000);

it("injects document mode guidance once for a queued batch", async () => {
	await using kit = new LeanSessionKit("@pi-document-flows-", { keys: ["openai"] });
	await using cleanup = new AsyncDisposableStack();
	const { mode, session } = await openDocumentMode(kit, cleanup);
	await mode.handleVibeModeCommand(undefined, undefined, "requirements");
	session.setFollowUpMode("all", false);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const model = createMockModel({
		responses: [
			async () => {
				started.resolve();
				await release.promise;
				return { content: ["Next round."] };
			},
			{ content: ["Confirmed."] },
		],
	});
	session.agent.streamFn = model.stream;
	const first = session.prompt("The export should include only visible rows.");
	try {
		await started.promise;
		expect(await session.followUp("It should also show archived rows.", undefined, { reportAdmission: true })).toBe(
			true,
		);
		expect(await session.followUp("Sort by updated time.", undefined, { reportAdmission: true })).toBe(true);
	} finally {
		release.resolve();
		await first;
	}
	await session.waitForIdle();

	expect(model.calls).toHaveLength(2);
	const marker = "把每个问题写成";
	const occurrences = (index: number) => JSON.stringify(model.calls[index]!.context.messages).split(marker).length - 1;
	expect(occurrences(0)).toBeGreaterThan(0);
	expect(occurrences(1)).toBe(occurrences(0) + 1);
	const queued = JSON.stringify(model.calls[1]!.context.messages);
	expect(queued).toContain("It should also show archived rows.");
	expect(queued).toContain("Sort by updated time.");
}, 10_000);

// The provider script supplies the split, numbering, approval decisions and review request.
// This verifies the mode's real tools and dispatch, not whether a model follows the prompt.
it("saves and maintains solution SRs, then returns an explicitly requested review without rewriting them", async () => {
	await using kit = new LeanSessionKit("@pi-solution-flows-", { keys: ["openai"] });
	await using cleanup = new AsyncDisposableStack();
	const root = kit.dir.path();
	const cwd = path.join(root, "app");
	await fs.mkdir(cwd);
	await Bun.$`git init -q`.cwd(root).quiet();
	const ir = "docs/areq/IR-123";
	const requirements = "# CSV export\nOperators export only visible rows.\n";
	await Bun.write(path.join(root, ir, "requirements.md"), requirements);
	const { mode, session } = await openDocumentMode(kit, cleanup, cwd);
	const finding = "SR-002 does not specify how empty exports are reported.";
	using reviewer = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => ({
		...finishedVibeRun(options),
		output: finding,
	}));
	const model = createMockModel({
		responses: [{ content: [read("solution-ir", `../${ir}/requirements.md`)] }],
		handler: { content: ["Ready to discuss the split."] },
	});
	session.agent.streamFn = model.stream;
	await mode.handleVibeModeCommand("Plan the visible-row export.", undefined, "solution");
	await session.waitForIdle();
	expect(JSON.stringify(model.calls[0]?.context.messages)).toMatch(
		/primary working directory itself if no Git repository/,
	);
	const source = result(session, "solution-ir");
	expect(source.isError, text(source)).toBe(false);
	expect(text(source)).toContain("Operators export only visible rows.");

	await prompt(
		session,
		"Check the solution before we have saved one.",
		"Save the solution before requesting a review.",
	);
	await prompt(session, "I agree with the split, but do not save yet.", "No files saved.");
	expect(await fs.readdir(path.join(root, ir))).toEqual(["requirements.md"]);
	expect(reviewer).not.toHaveBeenCalled();

	const files = ["proposal.md", "design.md", "tasks.md", "test-plan.md", "spec.md"];
	const sr = (id: string, title: string) =>
		Object.fromEntries(files.map(file => [`${id}/${file}`, `# ${title} (${file})\n`]));
	const manifest = "sr-dependencies.json";
	const expected: Record<string, string> = { "requirements.md": requirements };
	const checkSaved = async () => {
		for (const [file, body] of Object.entries(expected)) {
			expect(await fs.readFile(path.join(root, ir, file), "utf8"), file).toBe(body);
		}
	};
	const save = async (phase: string, user: string, changes: Record<string, string>) => {
		const writes = Object.entries(changes).map(([file, content], index) =>
			call(`${phase}-${index}`, "write", { path: `../${ir}/${file}`, content }),
		);
		await prompt(session, user, ...writes);
		for (const { id } of writes) {
			const saved = result(session, id);
			expect(saved.isError, text(saved)).toBe(false);
		}
		Object.assign(expected, changes);
		await checkSaved();
		expect(reviewer).not.toHaveBeenCalled();
	};

	await save("save-first", `Save the five SR-001 drafts and dependency list under ${ir}.`, {
		...sr("SR-001", "Export visible rows"),
		[manifest]: '{"SR-001":[]}\n',
	});
	await save("append", `Add the approved SR-002 drafts under ${ir}, with SR-001 as its only prerequisite.`, {
		...sr("SR-002", "Report export status"),
		[manifest]: '{"SR-001":[],"SR-002":["SR-001"]}\n',
	});
	await save("update", `Update only the approved ${ir}/SR-001/design.md.`, {
		"SR-001/design.md": "# Use the existing visible-row filter for the export query\n",
	});

	const assignment = [
		"Review coverage and acceptance criteria in the saved files:",
		...Object.keys(expected).map(file => `../${ir}/${file}`),
	].join("\n");
	session.agent.streamFn = createMockModel({
		responses: [
			{ content: [call("review", "vibe_spawn", { cli: "reviewer", prompt: assignment })] },
			() => {
				const spawn = result(session, "review");
				expect(spawn.isError, text(spawn)).toBe(false);
				const worker = (spawn.details as VibeToolDetails).spawned;
				if (!worker) throw new Error("No reviewer started");
				return { content: [call("review-result", "vibe_wait", { sessions: [worker.id], timeout: 1 })] };
			},
		],
		handler: { content: [finding] },
	}).stream;
	expect(await session.prompt("Review the saved solution for acceptance gaps. Do not change any drafts.")).toBe(true);
	const review = result(session, "review-result");
	expect(review.isError, text(review)).toBe(false);
	expect(text(review)).toContain(finding);
	expect(reviewer).toHaveBeenCalledTimes(1);
	expect(reviewer).toHaveBeenCalledWith(
		expect.objectContaining({ agent: expect.objectContaining({ name: "reviewer" }), assignment }),
	);
	await checkSaved();
}, 15_000);
