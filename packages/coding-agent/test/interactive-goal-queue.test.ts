import { beforeEach, describe, expect, it, vi } from "bun:test";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { stubTool } from "./helpers/agent-session-9";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { pressKey } from "./helpers/mode-terminal";
import { type ModeHarness, useModeHarness } from "./helpers/tcodingagen19";
import { IMAGE_ONE } from "./helpers/tcodingagen23";

const ACTIVE = "Keep the release train running.";
const EMPTY = "Goal queue is empty.";

/** Wait for the real Enter callback (which runs even without a main-loop input waiter). */
function pressSubmit({ mode }: ModeHarness): Promise<void> {
	const submit = mode.composer.onSubmit;
	if (!submit) throw new Error("Composer has no submit handler");
	const finished = Promise.withResolvers<void>();
	mode.composer.onSubmit = (...args) => {
		mode.composer.onSubmit = submit;
		finished.resolve(Promise.resolve(submit(...args)));
	};
	pressKey(mode.shell, "enter");
	return finished.promise;
}

function submit(h: ModeHarness, text: string): Promise<void> {
	h.mode.composer.setText(text);
	return pressSubmit(h);
}

function waitForRows(h: ModeHarness, ...parts: (string | RegExp)[]): Promise<void> {
	return h.term.waitFor(rows => {
		const text = rows.join("\n");
		return parts.every(part => (typeof part === "string" ? text.includes(part) : part.test(text)));
	});
}

function requestText(context: Context): string {
	return JSON.stringify([context.systemPrompt, context.messages]);
}

async function sessionLog({ session: { sessionManager } }: ModeHarness): Promise<string> {
	await sessionManager.flush();
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a file-backed session");
	return Bun.file(file).text();
}

describe("InteractiveMode /goal-queue command", () => {
	let runTool: OmitThisParameter<agentCore.AgentTool["execute"]>;
	const h = useModeHarness({
		terminal: { columns: 120, rows: 36 },
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
		session: () => ({
			settings: Settings.isolated({
				modelRoles: { smol: "anthropic/claude-sonnet-4-5" },
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 1_000_000,
				"compaction.methodOrder": ["soft"],
				"retry.enabled": false,
			}),
			toolRegistry: new Map([["read", stubTool("read", (...args) => runTool(...args))]]),
			builtInToolNames: ["read"],
			createVibeTools: () => VIBE_TOOL_NAMES.map(name => stubTool(name)),
		}),
	});

	let reviews: string[];
	beforeEach(async () => {
		runTool = async () => ({ content: [{ type: "text", text: "Read complete." }] });
		reviews = [];
		vi.spyOn(vcs, "git").mockReturnValue(null);
		vi.spyOn(vcs, "repo").mockReturnValue(null);
		vi.spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(async (_model, context, _options, trace) => {
			if (trace?.oneshotKind === "task_goal_review") reviews.push(requestText(context));
			return createAssistantMessage("No verdict.");
		});
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	it("keeps ordered multiline and duplicate objectives local; refuses workers and clears only waiting goals", async () => {
		const mock = createMockModel({ responses: [{ content: ["The release still needs work."] }] });
		h.session.agent.streamFn = mock.stream;
		await submit(h, "/goal-queue Cannot run without a current objective");
		await waitForRows(h, /start.*goal|no.*goal|requires.*goal/i);
		await submit(h, "/goal-queue");
		await waitForRows(h, EMPTY);
		expect(mock.calls).toHaveLength(0);

		await submit(h, "/team");
		await submit(h, `/task-goal set ${ACTIVE}`);
		const park = "clear stale caches\n  Acceptance: old builds must remain reproducible.";
		await submit(h, `/goal-queue\n${park}`);
		await submit(h, "/goal-queue retry the staging migration");
		await submit(h, `/goal-queue ${park}`);
		await submit(h, "/goal-queue");
		await waitForRows(
			h,
			/1[.)]\s+clear stale caches[\s\S]*Acceptance: old builds must remain reproducible\./,
			/2[.)]\s+retry the staging migration[\s\S]*3[.)]\s+clear stale caches[\s\S]*Acceptance: old builds must remain reproducible\./,
		);

		const workerModel = createMockModel();
		const worker = new AgentSession({
			agent: new agentCore.Agent({ initialState: { model: h.model }, streamFn: workerModel.stream }),
			sessionManager: SessionManager.inMemory(h.dir),
			settings: Settings.isolated({}),
			modelRegistry: h.modelRegistry,
		});
		const workerId = "GoalQueueWorker";
		const registry = AgentRegistry.global();
		registry.register({
			id: workerId,
			displayName: workerId,
			kind: "sub",
			parentId: "Main",
			session: worker,
			status: "running",
		});
		try {
			await h.mode.focusAgentSession(workerId);
			expect(h.mode.viewSession).toBe(worker);
			await submit(h, "/goal-queue Forbidden worker objective");
			await waitForRows(h, /goal.queue.*main session|goal.queue.*worker/i);
			expect(workerModel.calls).toHaveLength(0);
		} finally {
			await h.mode.unfocusSession();
			registry.unregister(workerId);
			await worker.dispose();
		}

		h.mode.composer.setRichText(["/goal-queue Objective with image ", { type: "image", n: 1 }], [IMAGE_ONE]);
		await pressSubmit(h);
		await waitForRows(h, /goal.queue.*text only/i);
		expect(h.mode.composer.pendingImages).toEqual([IMAGE_ONE]);
		h.mode.composer.setRichText([], []);

		await submit(h, "/goal-queue");
		const lastQueued = /3[.)]\s+clear stale caches/;
		await waitForRows(h, lastQueued);
		expect(h.term.screen().join("\n")).not.toMatch(/[4-9][.)]\s+(?:Forbidden worker objective|Objective with image)/);
		await submit(h, "/goal-queue  clear  ");
		await submit(h, "/goal-queue");
		await h.term.waitFor(
			rows => rows.findLastIndex(row => row.includes(EMPTY)) > rows.findLastIndex(row => lastQueued.test(row)),
		);
		expect(h.session.taskGoalState?.objective).toBe(ACTIVE);
		expect(mock.calls).toHaveLength(1);
		const remoteCommands = await buildAvailableSlashCommands(h.session, async () => []);
		expect(remoteCommands.some(command => command.name === "goal-queue")).toBe(false);
	}, 10_000);

	it("does not send waiting objectives to the main model, tools, compaction, review, or history", async () => {
		const inStream = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		const inTool = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const inCompaction = Promise.withResolvers<void>();
		const releaseCompaction = Promise.withResolvers<void>();
		const summary = "Earlier release discussion was recorded.";
		// The body of an explicit /queue command remains a message when compaction replays it.
		const ordinary = "/goal-queue Report regular follow-up MQ-187.";
		const streamingObjective = "Future streaming objective MQ-181.";
		const toolObjective = "Future tool objective MQ-182.";
		const compactObjective = "Future compaction objective MQ-183.";
		const compactionSources: string[] = [];
		runTool = async () => {
			inTool.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text", text: "Read complete." }] };
		};
		vi.spyOn(compaction, "compact").mockImplementation(async preparation => {
			compactionSources.push(JSON.stringify([preparation.messagesToSummarize, preparation.turnPrefixMessages]));
			inCompaction.resolve();
			await releaseCompaction.promise;
			return {
				summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});
		const mock = createMockModel({
			responses: [
				{ content: ["Earlier reply."] },
				async () => {
					inStream.resolve();
					await releaseStream.promise;
					return { content: [{ type: "toolCall", name: "read", arguments: {} }] };
				},
				{ content: ["The release is still in progress."] },
				{ content: ["Regular follow-up acknowledged."] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		await h.session.prompt("Earlier release discussion:\n" + "The rollback plan was reviewed.\n".repeat(160));
		await submit(h, "/team");
		const setting = submit(h, `/task-goal set ${ACTIVE}`);
		let compacting: Promise<void> | undefined;
		try {
			await inStream.promise;
			await submit(h, `/goal-queue ${streamingObjective}`);
			releaseStream.resolve();
			await inTool.promise;
			await submit(h, `/goal-queue ${toolObjective}`);
			releaseTool.resolve();
			await setting;
			await h.session.waitForIdle();

			compacting = submit(h, "/compact soft");
			await inCompaction.promise;
			h.mode.composer.setText(`/goal-queue ${compactObjective}`);
			pressKey(h.mode.shell, "ctrl+q");
			await waitForRows(h, "Queued goal #3.");
			await submit(h, `/queue ${ordinary}`);
			releaseCompaction.resolve();
			await compacting;
			await h.session.waitForIdle();
		} finally {
			releaseStream.resolve();
			releaseTool.resolve();
			releaseCompaction.resolve();
			await Promise.all([setting, compacting]);
		}

		await submit(h, "/goal-queue");
		await waitForRows(h, streamingObjective, toolObjective, compactObjective);
		const lastRequest = requestText(mock.calls.at(-1)!.context);
		expect(lastRequest).toContain(ordinary);
		await h.term.waitFor(() => reviews.some(review => review.includes("Regular follow-up acknowledged.")));
		expect(reviews.every(review => review.includes(ACTIVE))).toBe(true);
		const log = await sessionLog(h);
		expect(log).toContain(summary);
		expect(log).toContain(ordinary);
		const history = h.mode.historyStorage;
		if (!history) throw new Error("Expected prompt history to be available");
		await history.flush();
		const prompts = history.getRecent(100, { sessionId: h.session.sessionId }).map(entry => entry.prompt);
		expect(prompts).toContain(`/queue ${ordinary}`);
		const destinations = [
			log,
			...prompts,
			...compactionSources,
			...reviews,
			...mock.calls.map(call => requestText(call.context)),
		];
		for (const objective of [streamingObjective, toolObjective, compactObjective]) {
			expect(destinations.some(text => text.includes(objective))).toBe(false);
		}
	}, 10_000);
});
