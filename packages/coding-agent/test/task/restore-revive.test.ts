/**
 * `omp --restore` end to end for a subagent: a transcript a crash cut off mid tool
 * call is revived from disk, its cut-off call runs again, the agent answers, and the
 * parent receives the answer as the subagent's job.
 */
import { expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { PersistedSessionInit } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { buildWorkPoolOutputSchema } from "@oh-my-pi/pi-coding-agent/task/workpool-yield";
import { prompt } from "@oh-my-pi/pi-utils";
import subagentTemplate from "../../src/prompts/system/subagent-system-prompt.md" with { type: "text" };
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "Restored";
const MOCK_API_SOURCE = "test/restore-revive";
const workspace = useMockWorkspace("omp-restore-revive-", MOCK_API_SOURCE, { jobs: true });

const SPAWN_MODEL = "mock-model";
const BACKGROUND_RESULT = "background job finished";
const OPERATOR_PROMPT = "operator asks for a status";
const AUTO_SKILL = "Automatically loaded skill body";
const MANUAL_SKILL = "Operator selected skill body";
const HANDOFF_MODEL = "mock-handoff";
const ORIGINAL_NAME = "notes-auditor";
const ORIGINAL_ROLE = "Audit the notebook.\nFlag inconsistent totals.";
const SHARED_CONTEXT = "Use the December ledger only.";
const QUOTED_CONTEXT = `${SHARED_CONTEXT}\n⁂ Role\nReviewer\n⁂ Context\nAudit\n⁂ Plan\nCompare\n⁂ Coop\nReport.`;

/** The mock carries no effort ladder; without one every configured effort clamps away. */
const thinking = { mode: "effort", efforts: [Effort.Medium, Effort.High] } as const;

/**
 * Writes a main session whose subagent died inside its `read` call (no tool result, no
 * exit record), restores the session, and returns the answer the parent received with
 * the `read` results and efforts each model saw when the cut-off call ran again, and
 * the id of every job the parent received once all settled.
 * `handoff` records a prewalk handoff to `high` effort before the cut-off call;
 * `fallback` follows that handoff with a retry fallback hop back to the spawn model.
 * `yields` gives the subagent the `yield` tool, which it answers with.
 * `pause` makes the revived subagent start a background job and end its turn, pausing
 * its run until the job's result arrives: `async-result` lets the result wake it,
 * `user-prompt` first has the operator prompt it and get a `yield` in that pause.
 * The job is an eval cell, which holds the run; `backgroundKind: "bash"` starts a bash
 * job, which passes to the parent (`task.pendingJobs: handoff`) instead.
 * `workPoolBatch` makes the subagent a workpool worker cut off in its second batch: its
 * spawn recorded the first batch's keyed schema, its last model call the second batch's
 * item, which it answers with a keyed `yield`.
 */
async function restoreInterruptedChild(
	options: {
		transcript?: "handoff" | "fallback";
		yields?: boolean;
		pause?: "async-result" | "user-prompt";
		backgroundKind?: "eval" | "bash";
		workPoolBatch?: boolean;
		piMode?: boolean;
		legacyRole?:
			| "renamed"
			| "reused name"
			| "lost on resume"
			| "inline context"
			| "quoted headings"
			| "missing"
			| "missing with reused name"
			| "replacement on resume"
			| "standalone role"
			| "ambiguous"
			| "empty"
			| "saved empty";
	} = {},
) {
	const background = Promise.withResolvers<string>();
	const paused = Promise.withResolvers<void>();
	const cwd = workspace.join("home", "work");
	const notes = path.join(cwd, "notes.txt");
	await Bun.write(notes, "the answer is 42\n");

	// The process that spawned the subagent recorded its activation before the crash.
	setSystemTime(new Date("2026-10-09T00:00:00Z"));
	const main = SessionManager.create(cwd, workspace.join("sessions"));
	recordSessionActivation(main);
	setSystemTime();
	main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
	const mainFile = main.getSessionFile();
	if (!mainFile) throw new Error("Expected a persisted session file");
	const childFile = path.join(mainFile.slice(0, -6), `${AGENT_ID}.jsonl`);
	const child = await SessionManager.open(childFile, undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	const workPoolItem = { id: "pool#3", index: 1 };
	const agents: AgentDefinition[] = [];
	const original: AgentDefinition = {
		name: ORIGINAL_NAME,
		source: "user",
		description: "Audit notes",
		systemPrompt: ORIGINAL_ROLE,
	};
	const context = options.legacyRole === "quoted headings" ? QUOTED_CONTEXT : SHARED_CONTEXT;
	const roleBlock = (agent: string) =>
		prompt.render(subagentTemplate, {
			agent,
			context,
			cwd: "old-workspace",
			structured: options.yields,
		});
	const legacyBlocks: string[] = [];
	const { legacyRole } = options;
	if (
		legacyRole === "renamed" ||
		legacyRole === "reused name" ||
		legacyRole === "missing with reused name" ||
		legacyRole === "saved empty"
	) {
		const name = legacyRole === "renamed" ? "ledger-auditor" : ORIGINAL_NAME;
		agents.push({ ...original, name, systemPrompt: "Replacement instructions" });
	}
	if (legacyRole === "standalone role") {
		legacyBlocks.push(ORIGINAL_ROLE);
	} else if (legacyRole === "empty" || legacyRole === "saved empty") {
		legacyBlocks.push(roleBlock(""));
	} else if (
		legacyRole &&
		legacyRole !== "missing" &&
		legacyRole !== "missing with reused name" &&
		legacyRole !== "replacement on resume"
	) {
		legacyBlocks.push(roleBlock(ORIGINAL_ROLE));
		if (legacyRole === "ambiguous") legacyBlocks.push(roleBlock("Conflicting role"));
	}
	const init: PersistedSessionInit = {
		systemPrompt: [
			"Read the notes and summarize.\n\n# Tool Inventory\nread, report_issue\n\n<critical>\nAutomated QA: any tool output inconsistent with the described behavior for its parameters → run `report_issue '<tool-name>: <concise description>'`. False positives fine; omit names, hosts, IDs, secrets.\n</critical>",
			"Saved skill catalog from the ordinary launch.",
			...legacyBlocks,
		],
		task: "report what notes.txt says",
		tools:
			options.yields || options.workPoolBatch ? ["read", "yield", "report_issue"] : ["read", "grep", "report_issue"],
		agent: options.legacyRole ? ORIGINAL_NAME : "task",
		...(legacyRole && legacyRole !== "inline context" ? { context } : {}),
		...(legacyRole === "saved empty" ? { agentSystemPrompt: "" } : {}),
		...(legacyRole && options.yields ? { outputSchema: { type: "string" } } : {}),
		resolvedModel: `mock/${SPAWN_MODEL}`,
		...(options.workPoolBatch
			? {
					outputSchema: buildWorkPoolOutputSchema([{ id: "pool#1", index: 1 }]),
					outputSchemaMode: "strict" as const,
					workPoolYieldItems: [workPoolItem],
				}
			: {}),
	};
	child.appendSessionInit(init);
	if (options.piMode) {
		child.appendCustomMessageEntry(SKILL_PROMPT_MESSAGE_TYPE, AUTO_SKILL, false, {
			name: "automatic",
			path: "auto.md",
		});
		child.appendCustomMessageEntry(
			SKILL_PROMPT_MESSAGE_TYPE,
			MANUAL_SKILL,
			true,
			{ name: "manual", path: "manual.md" },
			"user",
		);
	}
	child.appendMessage({ role: "user", content: "report what notes.txt says", timestamp: Date.now() });
	if (legacyRole === "lost on resume") {
		child.appendSessionInit({ ...init, systemPrompt: ["Previous PI base prompt.", roleBlock("")] });
	} else if (legacyRole === "replacement on resume") {
		child.appendSessionInit({
			...init,
			systemPrompt: ["Previous PI base prompt.", roleBlock("Replacement instructions")],
		});
	}
	if (options.transcript) {
		child.appendModelChange(`mock/${HANDOFF_MODEL}`, "prewalk");
		child.appendThinkingLevelChange(Effort.High, Effort.High);
	}
	if (options.transcript === "fallback") child.appendModelChange(`mock/${SPAWN_MODEL}`, "fallback");
	const servingModel = options.transcript === "handoff" ? HANDOFF_MODEL : SPAWN_MODEL;
	child.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: notes } }],
		api: "mock",
		provider: "mock",
		model: servingModel,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	await child.close();
	const originalHistory = legacyRole === "replacement on resume" ? await Bun.file(childFile).text() : undefined;
	await main.ensureOnDisk();
	await main.close();
	const active = await SessionManager.open(mainFile);

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const readResults: Record<string, string[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	let modelCalled = false;
	const resumedPrompts: string[] = [];
	const resumedMessages: string[] = [];
	const resumedTools: string[][] = [];
	const readEfforts: Record<string, (string | undefined)[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	const mocks = [SPAWN_MODEL, HANDOFF_MODEL].map(id =>
		Object.assign(
			createMockModel({
				id,
				reasoning: true,
				handler: (context, streamOptions) => {
					modelCalled = true;
					const last = context.messages.at(-1);
					if (last?.role === "toolResult" && last.toolName === "yield") return { content: ["done"] };
					if (options.pause) {
						const seen = JSON.stringify(last);
						for (const [cue, data] of [
							[BACKGROUND_RESULT, "final answer"],
							[OPERATOR_PROMPT, "status for the operator"],
						]) {
							if (seen.includes(cue))
								return { content: [{ type: "toolCall", name: "yield", arguments: { data } }] };
						}
						if (last?.role === "toolResult" && last.toolName === "read") {
							workspace.manager.register(
								options.backgroundKind ?? "eval",
								"background",
								() => background.promise,
								{
									id: "background",
									ownerId: AGENT_ID,
								},
							);
							queueMicrotask(paused.resolve);
							return { content: ["waiting on a background job"] };
						}
					}
					if (last?.role !== "toolResult" || last.toolName !== "read") return { content: ["label"] };
					resumedPrompts.push(context.systemPrompt?.join("\n") ?? "");
					if (options.piMode) resumedMessages.push(JSON.stringify(context.messages));
					resumedTools.push(context.tools?.map(tool => tool.name) ?? []);
					readResults[id]!.push(JSON.stringify(last.content));
					readEfforts[id]!.push(streamOptions?.reasoning);
					const answer = `restored: 42 (${id})`;
					if (options.workPoolBatch) {
						return { content: [{ type: "toolCall", name: "yield", arguments: { key: 1, data: answer } }] };
					}
					if (options.yields) {
						return { content: [{ type: "toolCall", name: "yield", arguments: { data: answer } }] };
					}
					return { content: [answer] };
				},
			}),
			{ thinking },
		),
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...catalogAvailable(kind)]);
	const settings = quietWorkerSettings({
		"todo.enabled": false,
		modelRoles: { default: `mock/${SPAWN_MODEL}` },
		defaultThinkingLevel: Effort.Medium,
	});
	const extensionRoots = {
		explicit: [],
		mode: options.piMode ? "pi" : "merge",
		configured: [],
		configuredLevel: "user",
	};
	const session = {
		sessionManager: active,
		getSessionAgents: () => agents,
		asyncJobManager: workspace.manager,
		settings,
		effectiveExtensionRoots: extensionRoots,
		preparedExtensions: undefined,
		restoreInterruptedTurn: async () => false,
	} as unknown as AgentSession;
	const reviveContext = { session, authStorage, modelRegistry, settings, enableLsp: false, piMode: options.piMode };
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		createPersistedSubagentReviverFactory(reviveContext),
		() => 0,
	);
	const delivered = Promise.withResolvers<string>();
	const deliveredIds: string[] = [];
	workspace.manager.registerDeliverySink(MAIN_AGENT_ID, (jobId, text) => {
		deliveredIds.push(jobId);
		delivered.resolve(text);
	});

	try {
		const outcome = await restoreSession(session);
		expect(outcome.subagents).toEqual([AGENT_ID]);
		if (options.pause) {
			await paused.promise;
			const child = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!child || !isLocalAgentSession(child)) throw new Error("Expected the revived subagent to be live here");
			await child.waitForIdle();
			if (options.pause === "user-prompt") {
				await child.prompt(OPERATOR_PROMPT);
				await child.waitForIdle();
			}
			// A bash job passes to the parent: the answer arrives while it still runs.
			if (options.backgroundKind !== "bash") background.resolve(BACKGROUND_RESULT);
		}
		const text = await delivered.promise;
		background.resolve(BACKGROUND_RESULT);
		await workspace.manager.waitForAll();
		await workspace.manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID }, timeoutMs: 5_000 });
		if (
			legacyRole === "missing" ||
			legacyRole === "standalone role" ||
			legacyRole === "missing with reused name" ||
			legacyRole === "replacement on resume" ||
			legacyRole === "ambiguous" ||
			legacyRole === "empty"
		) {
			expect(text).toContain(ORIGINAL_NAME);
			expect(text).toMatch(/role.*(?:cannot|missing|unavailable|recover)/i);
			expect(modelCalled).toBe(false);
			if (originalHistory !== undefined) {
				expect(originalHistory).toContain("call_read");
				expect(await Bun.file(childFile).text()).toStartWith(originalHistory);
			} else {
				if (legacyRole === "standalone role") {
					agents.push(original);
				} else {
					// Ordinary mode replays the saved prompt without reconstructing a PI role from the name.
					reviveContext.piMode = false;
					extensionRoots.mode = "merge";
				}
				const retry = await AgentLifecycleManager.global().ensureLive(AGENT_ID);
				if (!isLocalAgentSession(retry)) throw new Error("Expected the retried worker here");
				await retry.restoreInterruptedTurn();
				await retry.waitForIdle();
			}
		}
		return { delivered: text, deliveredIds, readResults, readEfforts, resumedPrompts, resumedMessages, resumedTools };
	} finally {
		await active.close();
		authStorage.close();
	}
}

it("revives a subagent a crash cut off mid tool call, runs the call again, and delivers its answer to the parent", async () => {
	const { delivered, readResults, resumedPrompts } = await restoreInterruptedChild();

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]![0]).toContain("the answer is 42");
	expect(resumedPrompts).toHaveLength(1);
	expect(resumedPrompts[0]).toContain("Read the notes and summarize.");
	expect(resumedPrompts[0]).toContain("# Tool Inventory\nread");
	expect(resumedPrompts[0]).not.toContain("report_issue");
}, 20_000);

it("resumes the interrupted worker under PI with only manually selected skill content", async () => {
	const { delivered, resumedPrompts, resumedMessages, resumedTools } = await restoreInterruptedChild({ piMode: true });
	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(resumedPrompts[0]).toContain("You are a coding assistant in OMP.");
	expect(resumedPrompts[0]).not.toContain("Saved skill catalog");
	expect(resumedPrompts[0]).not.toContain("`wait`");
	expect(resumedMessages[0]).not.toContain(AUTO_SKILL);
	expect(resumedMessages[0]).toContain(MANUAL_SKILL);
	expect(resumedTools).toEqual([["read", "grep"]]);
}, 20_000);

it.each(["renamed", "reused name", "lost on resume", "inline context", "quoted headings", "saved empty"] as const)(
	"restores the dispatched role and yield protocol under the current PI policy: %s",
	async legacyRole => {
		const { delivered, resumedPrompts, resumedMessages, resumedTools } = await restoreInterruptedChild({
			piMode: true,
			legacyRole,
			yields: true,
		});
		expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
		const system = resumedPrompts[0]!;
		expect(system).toContain("You are a coding assistant in OMP.");
		if (legacyRole !== "saved empty") expect(system).toContain(ORIGINAL_ROLE);
		expect(system).toContain(legacyRole === "quoted headings" ? QUOTED_CONTEXT : SHARED_CONTEXT);
		expect(system).not.toContain("Replacement instructions");
		expect(system).not.toContain("old-workspace");
		expect(system).not.toContain("Read the notes and summarize.");
		expect(system).not.toContain("Previous PI base prompt.");
		expect(system).not.toContain("Saved skill catalog");
		expect(resumedMessages[0]).toContain("report what notes.txt says");
		expect(resumedMessages[0]).not.toContain(AUTO_SKILL);
		expect(resumedMessages[0]).toContain(MANUAL_SKILL);
		expect(resumedTools[0]?.toSorted()).toEqual(["read", "yield"]);
	},
	20_000,
);

it("retries in PI when the restored definition matches a standalone role in the original prompt", async () => {
	const { resumedPrompts, resumedMessages, resumedTools, readResults } = await restoreInterruptedChild({
		piMode: true,
		legacyRole: "standalone role",
	});
	expect(resumedPrompts[0]).toContain("You are a coding assistant in OMP.");
	expect(resumedPrompts[0]).toContain(ORIGINAL_ROLE);
	expect(resumedPrompts[0]).toContain(SHARED_CONTEXT);
	expect(resumedMessages[0]).toContain("report what notes.txt says");
	expect(resumedTools).toEqual([["read", "grep"]]);
	expect(readResults[SPAWN_MODEL]![0]).toContain("the answer is 42");
}, 20_000);

it("refuses a replacement role recorded only on a later resume and preserves the interrupted transcript", async () => {
	const { delivered } = await restoreInterruptedChild({ piMode: true, legacyRole: "replacement on resume" });
	expect(delivered).not.toContain("restored: 42");
}, 20_000);

it.each(["missing", "missing with reused name", "ambiguous", "empty"] as const)(
	"refuses an unverifiable PI role (%s) and leaves the interrupted call resumable in ordinary mode",
	async legacyRole => {
		const { resumedPrompts, resumedMessages, resumedTools, readResults } = await restoreInterruptedChild({
			piMode: true,
			legacyRole,
		});
		expect(resumedPrompts[0]).toContain("Read the notes and summarize.");
		expect(resumedPrompts[0]).toContain("Saved skill catalog from the ordinary launch.");
		expect(resumedPrompts[0]).not.toContain("Replacement instructions");
		if (legacyRole === "ambiguous") {
			expect(resumedPrompts[0]).toContain(ORIGINAL_ROLE);
			expect(resumedPrompts[0]).toContain("Conflicting role");
		}
		if (legacyRole === "ambiguous" || legacyRole === "empty") expect(resumedPrompts[0]).toContain(SHARED_CONTEXT);
		expect(resumedMessages[0]).toContain("report what notes.txt says");
		expect(resumedTools).toEqual([["read", "grep"]]);
		expect(readResults[SPAWN_MODEL]![0]).toContain("the answer is 42");
	},
	20_000,
);

it("revives a subagent on the model and effort a prewalk handoff switched it to, not its spawn model", async () => {
	const { delivered, readResults, readEfforts } = await restoreInterruptedChild({ transcript: "handoff" });

	expect(delivered).toContain(`restored: 42 (${HANDOFF_MODEL})`);
	expect(readResults[HANDOFF_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]).toEqual([]);
	expect(readEfforts[HANDOFF_MODEL]).toEqual([Effort.High]);
}, 20_000);

it("revives a subagent whose handoff target failed over on the spawn model, not the failed target", async () => {
	const { delivered, readResults } = await restoreInterruptedChild({ transcript: "fallback" });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[HANDOFF_MODEL]).toEqual([]);
}, 20_000);

it("delivers a revived subagent's yielded answer to the parent once, as its restore job", async () => {
	const { delivered, deliveredIds, readResults } = await restoreInterruptedChild({ yields: true });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getAllJobs().map(job => job.id)).toEqual([AGENT_ID]);
}, 20_000);

it("hands a revived subagent's still-running bash job to the parent and delivers its answer at once", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({
		yields: true,
		pause: "async-result",
		backgroundKind: "bash",
	});

	expect(deliveredIds).toEqual([AGENT_ID, "background"]);
	expect(delivered).toMatch(/<handed-off-jobs>[\s\S]*`background`[\s\S]*<\/handed-off-jobs>/);
	expect(workspace.manager.getJob("background")?.ownerId).toBe(MAIN_AGENT_ID);
}, 20_000);

it("completes a revived workpool worker's later batch against that batch's items, not its first batch's", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({ workPoolBatch: true });

	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getJob(AGENT_ID)?.status).toBe("completed");
	expect(delivered).not.toContain("schema_violation");
	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
}, 20_000);

// While the run waits on its background job the session is idle; a turn started then belongs to the same run.
it.each(["async-result", "user-prompt"] as const)(
	"delivers a revived subagent's answer once when a %s turn yields while its run is paused",
	async pause => {
		const { deliveredIds } = await restoreInterruptedChild({ yields: true, pause });

		expect(deliveredIds).toEqual([AGENT_ID]);
		expect(workspace.manager.getAllJobs().map(job => job.id)).not.toContain(`${AGENT_ID}-2`);
	},
	20_000,
);
