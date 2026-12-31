import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import type { VibeWaitOutcome } from "@oh-my-pi/pi-coding-agent/tools/details/vibe";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { VibeListTool, VibeSendTool, VibeSpawnTool, VibeWaitTool } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { manyToolName } from "../fixtures/many-tools-mcp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";
import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

it.each([
	["runs queued Team messages with room for another job", "available"],
	["runs queued Team messages in order after waiting for a slot", "capacity"],
	["cancels queued Team messages when exit is confirmed", "exit"],
] as const)("%s", async (_, scenario) => {
	const atCapacity = scenario === "capacity";
	const exiting = scenario === "exit";
	const ownerId = "vibe-queued-parent";
	const manager = new AsyncJobManager({ maxRunningJobs: atCapacity ? 1 : 2, onJobComplete: () => {} });
	const parent = vibeParent(manager, { getAgentId: () => ownerId });
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const releaseOtherJob = Promise.withResolvers<string>();
	using _initial = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
		started.resolve();
		await release.promise;
		AgentRegistry.global().register({
			id: options.id,
			displayName: options.id,
			kind: "sub",
			parentId: ownerId,
			session: null,
			status: "parked",
		});
		return finishedVibeRun(options);
	});
	using followUp = vi
		.spyOn(executor, "runSubagentFollowUpTurn")
		.mockImplementation(async options =>
			finishedVibeRun({ ...options, index: options.index ?? 0, task: options.message }),
		);
	try {
		const spawned = await new VibeSpawnTool(parent, "team").execute("spawn", { cli: "fast", prompt: "Start work" });
		const { id, jobId } = spawned.details!.spawned!;
		await Promise.race([started.promise, manager.getJob(jobId)!.promise]);
		const message = "Apply the revised requirement";
		const sent = await new VibeSendTool(parent).execute("send", { session: id, message });
		expect(sent.details?.send).toEqual({ id, mode: "queued" });
		expect((await new VibeListTool(parent).execute()).details?.screens).toMatchObject([{ id, queued: 1 }]);
		expect(followUp).not.toHaveBeenCalled();

		const wait = new VibeWaitTool(parent);
		const first = wait.execute("wait-first", { sessions: [id], timeout: 1 });
		let otherJobId: string | undefined;
		if (atCapacity) {
			// Another tool claims the slot on settlement, before the queue can use it.
			const unsubscribe = manager.onJobSettled(() => {
				unsubscribe();
				otherJobId = manager.register("task", "unrelated work", () => releaseOtherJob.promise);
			});
		}
		const registry = VibeSessionRegistry.global();
		const scope = registry.ownerScope(parent);
		using _admission = exiting ? registry.holdTurnAdmissionForExit(scope) : undefined;
		release.resolve();
		expect((await first).details?.wait?.settled).toEqual([{ id, jobId, status: "completed" }]);
		if (exiting) {
			expect(registry.screens(parent)).toMatchObject([{ id, queued: 1, state: "idle" }]);
			const pending = wait.execute("wait-queued", { sessions: [id], timeout: 1 });
			await registry.killAll(parent, scope);
			const cancelled = await pending;
			expect(cancelled.details?.wait?.settled).toEqual([{ id, status: "cancelled" }]);
			expect(cancelled.content[0]).toMatchObject({
				text: expect.stringContaining("Queued follow-up was cancelled before it started."),
			});
			expect(registry.screens(parent)).toMatchObject([{ id, queued: 0, state: "dead" }]);
			expect(followUp).not.toHaveBeenCalled();
			return;
		}

		let nextMessage = message;
		let nextWait: Promise<VibeWaitOutcome>;
		if (atCapacity) {
			const pending = await new VibeListTool(parent).execute();
			expect(pending.details?.screens).toMatchObject([{ id, queued: 1 }]);
			const later = "Also update the acceptance example";
			const queued = await new VibeSendTool(parent).execute("later", { session: id, message: later });
			expect(queued.details?.send).toEqual({ id, mode: "queued" });
			expect(followUp).not.toHaveBeenCalled();
			nextMessage += `\n\n${later}`;
			for (const sessions of [[id], undefined]) {
				expect(await registry.wait(parent, { sessions, timeoutMs: 5 })).toEqual({
					settled: [],
					stillRunning: [id],
					timedOut: true,
				});
			}
			nextWait = registry.wait(parent, { timeoutMs: 1_000 });
			releaseOtherJob.resolve("done");
			await manager.getJob(otherJobId!)!.promise;
		} else {
			nextWait = registry.wait(parent, { sessions: [id], timeoutMs: 1_000 });
		}
		const { settled } = await nextWait;
		expect(settled).toMatchObject([{ id, status: "completed" }]);
		expect(settled[0]?.jobId).not.toBe(jobId);
		expect(manager.isJobResultConsumed(settled[0]!.jobId!)).toBe(true);
		expect(followUp.mock.calls.map(([options]) => ({ id: options.id, message: options.message }))).toEqual([
			{ id, message: nextMessage },
		]);
	} finally {
		release.resolve();
		releaseOtherJob.resolve("done");
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	}
});

it("honors a lower Team limit through cancellation and deferred worker cleanup", async () => {
	const manager = new AsyncJobManager({ maxRunningJobs: 4, onJobComplete: () => {} });
	let limit = 2;
	manager.getTaskConcurrencyOverride = () => limit;
	const parent = vibeParent(manager, { getAgentId: () => "team-limit-parent" });
	const registry = VibeSessionRegistry.global();
	const release = Promise.withResolvers<void>();
	const cleanup = Promise.withResolvers<void>();
	const bothStarted = Promise.withResolvers<void>();
	const examplesStarted = Promise.withResolvers<void>();
	const finishExamples = Promise.withResolvers<void>();
	const starts: string[] = [];
	using _run = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
		starts.push(options.task);
		if (starts.length === 2) bothStarted.resolve();
		if (options.task === "Imports") options.onCleanupDeferred?.(cleanup.promise);
		if (options.task === "Examples") {
			examplesStarted.resolve();
			await finishExamples.promise;
		}
		await release.promise;
		return finishedVibeRun(options);
	});
	try {
		const spawn = (prompt: string) => registry.spawn(parent, { cli: "fast", prompt });
		const imports = await spawn("Imports");
		const exports = await spawn("Exports");
		await bothStarted.promise;
		limit = 1;
		manager.notifyTaskConcurrencyChanged();
		const cancelled = await spawn("Cancelled");
		const next = await spawn("Examples");
		expect(manager.availableSlots).toBe(2);
		expect((await registry.kill(parent, cancelled.id)).cancelledTurn).toBe(true);
		release.resolve();
		for (const worker of [imports, exports]) {
			await manager.getJob(worker.jobId)!.promise;
			expect(manager.getJob(worker.jobId)?.status).toBe("completed");
		}
		expect(manager.getJob(next.jobId)?.queued).toBe(true);
		expect(manager.availableSlots).toBe(4);
		cleanup.resolve();
		await examplesStarted.promise;
		const docs = await spawn("Docs");
		expect(manager.getJob(docs.jobId)?.queued).toBe(true);
		expect(starts.slice(2)).toEqual(["Examples"]);
		finishExamples.resolve();
		await manager.getJob(next.jobId)!.promise;
		await manager.getJob(docs.jobId)!.promise;
		expect(starts.slice(0, 2).sort()).toEqual(["Exports", "Imports"]);
		expect(starts.slice(2)).toEqual(["Examples", "Docs"]);
	} finally {
		release.resolve();
		cleanup.resolve();
		finishExamples.resolve();
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	}
});

describe("Vibe worker reports", () => {
	const workspace = useMockWorkspace("@omp-vibe-reviewer-", "test/vibe-reviewer", { jobs: true });

	it("delivers the reviewer's yielded verdict on spawn and follow-up", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
		let verdict = { overall_correctness: "incorrect", explanation: "Missing empty-input handling", confidence: 0.9 };
		const mock = createMockModel({
			handler: context =>
				context.tools?.some(tool => tool.name === "yield")
					? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: verdict } }] }
					: { content: ["No structured review available."] },
		});
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		using _model = vi
			.spyOn(modelRegistry, "getAvailable")
			.mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
		const parent = vibeParent(workspace.manager, {
			cwd: workspace.join("home", "work"),
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				modelRoles: { default: "mock/mock-model", slow: "mock/mock-model" },
			}),
		});
		try {
			const registry = VibeSessionRegistry.global();
			const result = await new VibeSpawnTool(parent, "team").execute("spawn", {
				name: "Review",
				cli: "reviewer",
				prompt: "Review the change.",
			});
			const spawned = result.details?.spawned;
			if (!spawned) throw new Error("Team did not spawn a reviewer.");
			const { id } = spawned;
			const first = await registry.wait(parent, { sessions: [id] });
			expect(first.settled[0]?.resultText).toContain(JSON.stringify(verdict, null, 2));

			verdict = { overall_correctness: "correct", explanation: "Empty input now handled", confidence: 0.9 };
			await registry.send(parent, { session: id, message: "Review the revised change." });
			const followUp = await registry.wait(parent, { sessions: [id] });
			expect(followUp.settled[0]?.resultText).toContain(JSON.stringify(verdict, null, 2));
		} finally {
			VibeSessionRegistry.resetGlobalForTests();
			authStorage.close();
		}
	});

	it("keeps PI Requirements scans read-only and bounded across MCP refresh and tool-free reports", async () => {
		const cwd = workspace.join("home", "work");
		const evidence = "Local evidence for the scan";
		await Bun.write(workspace.join("home", "work", "evidence.txt"), evidence);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
		const mcpManager = new MCPManager(cwd, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		const connectKnowledge = (flags: string[] = []) =>
			mcpManager.connectServers(
				{
					knowledge: {
						type: "stdio",
						command: process.execPath,
						args: [path.join(import.meta.dir, "../fixtures/many-tools-mcp.ts"), "--read-only-hints", ...flags],
					},
				},
				{},
				undefined,
				0,
			);
		const firstLookup = `mcp__knowledge_${manyToolName(0)}`;
		const retainedLookup = `mcp__knowledge_${manyToolName(3)}`;
		const denied = [
			"lsp",
			"write",
			"edit",
			"bash",
			"eval",
			`mcp__knowledge_${manyToolName(1)}`,
			`mcp__knowledge_${manyToolName(2)}`,
		];
		let lookup = firstLookup;
		let requests = 0;
		let report = "Initial evidence report";
		const mock = createMockModel({
			maxTokens: 4096,
			handler: context => {
				if (!context.tools?.length) return { content: [report] };
				if (++requests > 6) return { content: ["Scan exceeded its exploration limit."] };
				return {
					content: [
						requests === 1
							? { type: "toolCall", name: lookup, arguments: {} }
							: { type: "toolCall", name: "read", arguments: { path: "evidence.txt" } },
					],
				};
			},
		});
		using _model = vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock]);
		const settings = quietWorkerSettings({
			modelRoles: { default: "mock/mock-model", smol: "mock/mock-model" },
			"model.toolCallLoopGuard.enabled": false,
			"task.workerThreads": 0,
			"tools.approvalMode": "yolo",
		});
		settings.maxContext = 30_000;
		const parent = vibeParent(workspace.manager, {
			cwd,
			piMode: true,
			getAgentId: () => "RequirementsDirector",
			getVibeModeState: () => ({ enabled: true, workModeId: "requirements" }),
			authStorage,
			modelRegistry,
			researchMCP: async () => mcpManager,
			enableMCP: false,
			enableLsp: true,
			settings,
		});
		const registry = VibeSessionRegistry.global();
		let workerId: string | undefined;
		try {
			await connectKnowledge();
			const spawned = await new VibeSpawnTool(parent, "requirements").execute("spawn", {
				cli: "scan",
				prompt: "Check the knowledge base and local evidence.",
			});
			const id = spawned.details?.spawned?.id;
			if (!id) throw new Error("Requirements did not spawn a scan worker.");
			workerId = id;
			const checkReport = async (offset: number) => {
				const result = await registry.wait(parent, { sessions: [id] });
				expect(result.settled).toEqual([
					expect.objectContaining({ id, status: "completed", resultText: expect.stringContaining(report) }),
				]);
				const calls = mock.calls.slice(offset);
				expect(calls).toHaveLength(7);
				const tools = calls[0]?.context.tools?.map(tool => tool.name);
				expect(tools).toContain(lookup);
				for (const name of denied) {
					expect(tools).not.toContain(name);
				}
				if (lookup !== firstLookup) expect(tools).not.toContain(firstLookup);
				expect(calls.at(-1)?.context.tools ?? []).toEqual([]);
				expect(calls.at(-1)?.context.messages).toContainEqual(
					expect.objectContaining({
						role: "toolResult",
						toolName: lookup,
						isError: false,
						content: expect.arrayContaining([
							expect.objectContaining({ text: `Called ${lookup.slice("mcp__knowledge_".length)}` }),
						]),
					}),
				);
				expect(calls.at(-1)?.context.messages).toContainEqual(
					expect.objectContaining({
						role: "toolResult",
						isError: false,
						content: expect.arrayContaining([
							expect.objectContaining({ text: expect.stringContaining(evidence) }),
						]),
					}),
				);
			};
			await checkReport(0);
			const child = AgentRegistry.global().get(id)?.session;
			if (!child || !isLocalAgentSession(child)) throw new Error("Expected the PI scan to stay live for follow-up");
			expect(child.getContextUsage()?.contextWindow).toBe(30_000);

			const staleLookup = child.getToolByName(firstLookup);
			if (!staleLookup) throw new Error("Expected the initial read-only lookup");
			await mcpManager.disconnectAll();
			await connectKnowledge(["--revoke-first-read-only"]);
			await child.runToolRegistryMutation(async () => undefined);
			expect((await staleLookup.execute("revoked-lookup", {})).details).toMatchObject({ isError: true });
			const offset = mock.calls.length;
			requests = 0;
			lookup = retainedLookup;
			report = "Follow-up evidence report";
			await registry.send(parent, { session: id, message: "Verify the evidence again after the refresh." });
			await checkReport(offset);
		} finally {
			try {
				if (workerId) await registry.kill(parent, workerId);
			} finally {
				await mcpManager.disconnectAll();
				VibeSessionRegistry.resetGlobalForTests();
				authStorage.close();
			}
		}
	}, 15_000);

	it("honors a Team scout's configured request budget on spawn and after vibe_send", async () => {
		const cwd = workspace.join("home", "work");
		await Bun.write(workspace.join("home", "work", "scout.txt"), "Local route evidence");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
		let requests = 0;
		let report = "Initial findings at the configured limit";
		const mock = createMockModel({
			handler: (_context, options) => {
				if (options?.toolChoice === "none") return { content: [report] };
				if (++requests > 6) return { content: ["Scout kept exploring past the configured limit."] };
				return { content: [{ type: "toolCall", name: "read", arguments: { path: "scout.txt" } }] };
			},
		});
		using _model = vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock]);
		const parent = vibeParent(workspace.manager, {
			cwd,
			getAgentId: () => "TeamBudgetDirector",
			getVibeModeState: () => ({ enabled: true, workModeId: "team" }),
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				modelRoles: { default: "mock/mock-model", smol: "mock/mock-model" },
				"model.toolCallLoopGuard.enabled": false,
				"task.workerThreads": 0,
				"task.agentSoftRequestBudget": { scout: 2 },
				"tools.approvalMode": "yolo",
			}),
		});
		const registry = VibeSessionRegistry.global();
		let workerId: string | undefined;
		try {
			const spawned = await new VibeSpawnTool(parent, "team").execute("spawn", {
				cli: "scout",
				prompt: "Check the route.",
			});
			const id = spawned.details?.spawned?.id;
			if (!id) throw new Error("Team did not spawn a scout.");
			workerId = id;
			const expectBudgetReport = async () => {
				const result = await registry.wait(parent, { sessions: [id] });
				expect(result.settled).toEqual([
					expect.objectContaining({ id, status: "completed", resultText: expect.stringContaining(report) }),
				]);
				expect(requests).toBe(3);
			};
			await expectBudgetReport();

			requests = 0;
			report = "Follow-up findings at the configured limit";
			await new VibeSendTool(parent).execute("follow-up", { session: id, message: "Check that evidence again." });
			await expectBudgetReport();
		} finally {
			try {
				if (workerId) await registry.kill(parent, workerId);
			} finally {
				VibeSessionRegistry.resetGlobalForTests();
				authStorage.close();
			}
		}
	});

	it.each([
		["vibe", undefined, "fast"],
		["team", "team", "reviewer"],
		["requirements", "requirements", "scan"],
	] as const)("returns long /%s worker results without prompting for progress", async (_, mode, cli) => {
		const director = "VibeProgressDirector";
		const evidence = "Local review evidence: all records were retained.";
		const readPath = "evidence.txt";
		await Bun.write(workspace.join("home", "work", readPath), evidence);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const read = ReadTool.prototype.execute;
		using _hold = vi.spyOn(ReadTool.prototype, "execute").mockImplementation(async function (
			this: ReadTool,
			...args
		) {
			if (args[1].path === readPath) {
				entered.resolve();
				await release.promise;
			}
			return read.apply(this, args);
		});
		const summary = "Evidence checked";
		const finish =
			cli === "reviewer"
				? ({
						content: [
							{
								type: "toolCall",
								name: "yield",
								arguments: {
									type: "result",
									data: { overall_correctness: "correct", explanation: summary, confidence: 0.9 },
								},
							},
						],
					} as const)
				: { content: [summary] };
		let elapsed = 0;
		const realNow = performance.now.bind(performance);
		using _clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + elapsed);
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", name: "read", id: "read-evidence", arguments: { path: readPath } }] },
			],
			handler: finish,
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
		using _model = vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock]);
		const parent = vibeParent(workspace.manager, {
			cwd: workspace.join("home", "work"),
			getAgentId: () => director,
			getVibeModeState: () => ({ enabled: true, workModeId: mode }),
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				modelRoles: { default: "mock/mock-model", slow: "mock/mock-model", smol: "mock/mock-model" },
				"task.workerThreads": 0,
				"tools.approvalMode": "yolo",
			}),
		});
		const delivery = Promise.withResolvers<{ id: string; text: string }>();
		const unregister = workspace.manager.registerDeliverySink(director, (id, text) => delivery.resolve({ id, text }));
		const registry = VibeSessionRegistry.global();
		let workerId: string | undefined;
		try {
			const result = await new VibeSpawnTool(parent, mode).execute("spawn", {
				cli,
				prompt: "Read the local evidence and report the result.",
			});
			const spawned = result.details?.spawned;
			if (!spawned) throw new Error("Vibe did not spawn a worker.");
			workerId = spawned.id;
			const job = workspace.manager.getJob(spawned.jobId);
			if (!job) throw new Error("The worker has no registered job.");
			await Promise.race([
				entered.promise,
				job.promise.then(() => {
					throw new Error(`Worker settled before reading evidence: ${job.errorText ?? job.resultText}`);
				}),
			]);
			elapsed = 11 * 60_000;
			expect((await new VibeListTool(parent).execute()).details?.screens).toMatchObject([
				{ id: spawned.id, state: "running" },
			]);
			release.resolve();
			expect(await delivery.promise).toEqual({ id: spawned.jobId, text: expect.stringContaining(summary) });
			const continuation = mock.calls[1]?.context.messages;
			expect(continuation).toContainEqual(
				expect.objectContaining({
					role: "toolResult",
					toolCallId: "read-evidence",
					isError: false,
					content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(evidence) })]),
				}),
			);
			expect(continuation?.filter(message => message.role === "user").map(message => message.content)).toEqual(
				mock.calls[0]?.context.messages.filter(message => message.role === "user").map(message => message.content),
			);
		} finally {
			release.resolve();
			unregister();
			try {
				if (workerId) await registry.kill(parent, workerId);
			} finally {
				VibeSessionRegistry.resetGlobalForTests();
				authStorage.close();
			}
		}
	});

	it("fork regression: cancelling one Team worker leaves its sibling running to completion", async () => {
		const registry = VibeSessionRegistry.global();
		const parent = vibeParent(workspace.manager, {
			cwd: workspace.join("home", "work"),
			getAgentId: () => "TeamCancellationDirector",
		});
		const cancelledStarted = Promise.withResolvers<void>();
		const siblingStarted = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const cancelledPrompt = "Inspect the imports.";
		using _run = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			const { signal } = options;
			if (!signal) throw new Error("A Team worker did not receive a cancellation signal.");
			if (options.task === cancelledPrompt) {
				await new Promise<void>(resolve => {
					signal.addEventListener("abort", () => resolve(), { once: true });
					cancelledStarted.resolve();
				});
				return { ...finishedVibeRun(options), aborted: true, exitCode: 1 };
			}
			siblingStarted.resolve(signal);
			await release.promise;
			return finishedVibeRun(options);
		});
		try {
			const spawn = new VibeSpawnTool(parent, "team");
			const cancelled = (
				await spawn.execute("spawn-imports", { name: "Imports", cli: "fast", prompt: cancelledPrompt })
			).details?.spawned;
			const sibling = (
				await spawn.execute("spawn-exports", { name: "Exports", cli: "good", prompt: "Inspect the exports." })
			).details?.spawned;
			if (!cancelled || !sibling) throw new Error("Team did not dispatch both workers.");
			const [, siblingSignal] = await Promise.all([cancelledStarted.promise, siblingStarted.promise]);
			const killed = await registry.kill(parent, cancelled.id);
			expect(killed.cancelledTurn).toBe(true);
			expect(siblingSignal.aborted).toBe(false);
			expect(workspace.manager.getJob(sibling.jobId)?.status).toBe("running");
			release.resolve();
			const completed = await registry.wait(parent, { sessions: [sibling.id] });
			expect(completed.settled).toMatchObject([{ id: sibling.id, jobId: sibling.jobId, status: "completed" }]);
		} finally {
			release.resolve();
			VibeSessionRegistry.resetGlobalForTests();
		}
	});
});
