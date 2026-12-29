import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { taskResult } from "../helpers/Ucodingagen10";

function assistant(fields: Partial<AssistantMessage>): AssistantMessage {
	return { ...createAssistantMessage("all done"), model: "claude-sonnet-4-5", ...fields };
}

/** A turn the process died in, mid tool call (no result, no exit record). */
const cutOff: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		stopReason: "toolUse",
	}),
];
/** A turn that ended on the model's own answer. */
const finished: Message[] = [{ role: "user", content: "work", timestamp: Date.now() }, assistant({})];

/** Writes subagent `id`'s transcript under the main session `mainFile`, with its spawn contract. */
async function writeSubagent(
	mainFile: string,
	cwd: string,
	id: string,
	messages: Message[],
	agent?: string,
	parentToolCallId?: string,
	reportOnlyOnBudgetStop?: boolean,
): Promise<string> {
	const file = path.join(mainFile.slice(0, -6), `${id}.jsonl`);
	const manager = await SessionManager.open(file, undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({
		systemPrompt: ["sub prompt"],
		task: `${id} task`,
		tools: ["read", "yield"],
		agent,
		parentToolCallId,
		reportOnlyOnBudgetStop,
	});
	for (const message of messages) manager.appendMessage(message);
	await manager.close();
	return file;
}

describe("restoreSession (omp --restore)", () => {
	const ids = ["Cut", "Done", "Killed", "Fresh", "Kid", "Later", "Scan", "CustomScan"];
	let root: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		await root?.dispose();
		root = undefined;
		authStorage?.close();
		authStorage = undefined;
		for (const id of ids) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function createRoot(sessionManager: SessionManager): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled test model");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		manager = new AsyncJobManager({});
		root = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: createMockModel({ handler: () => ({ content: ["done"] }) }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			ownedAsyncJobManager: manager,
		});
		return root;
	}

	function restoreFixture(
		sessionManager: SessionManager,
		asyncJobManager: AsyncJobManager,
		restoreInterruptedTurn = async () => false,
		settings = Settings.isolated(),
	): AgentSession {
		return { sessionManager, asyncJobManager, settings, restoreInterruptedTurn } as unknown as AgentSession;
	}

	function mockFresh() {
		return vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockResolvedValue(taskResult("Fresh", "Fresh", { agentSource: "user", task: "Fresh task", output: "done" }));
	}

	async function recoverSubagents(): Promise<string[]> {
		if (!root) throw new Error("Expected a root agent session");
		mockFresh();
		const outcome = await restoreSession(root);
		const job = manager?.getJob("Fresh");
		if (!job) throw new Error("Expected restored subagent job");
		await job.promise;
		return outcome.subagents;
	}

	it("goes on with each subagent cut off mid-turn as a job its parent receives, not with finished or killed ones", async () => {
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-subagents-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		setSystemTime();
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Cut", cutOff, "scout");
		await writeSubagent(mainFile, cwd, "Done", finished);
		const killed = await writeSubagent(mainFile, cwd, "Killed", cutOff);
		await Bun.write(getAgentTombstonePath(killed), "");
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);

		manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink(MAIN_AGENT_ID, jobId => {
			delivered.push(jobId);
		});
		const result = taskResult("Cut", "Cut", {
			agentSource: "user",
			task: "Cut task",
			output: "finished after the restart",
		});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(result);
		const restoreTurn = vi.fn(async () => true);
		const session = restoreFixture(active, manager, restoreTurn);

		const outcome = await restoreSession(session);

		expect(outcome).toEqual({ turn: true, subagents: ["Cut"] });
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({
			id: "Cut",
			agent: { name: "Cut" },
			restore: true,
			message: "Cut task",
			softRequestBudget: 100,
		});
		await manager.getJob("Cut")!.promise;
		await manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
		expect(delivered).toEqual(["Cut"]);
		await active.close();
	});

	it("restores the bundled scan budget and tool-less wrap-up only from the persisted spawn contract", async () => {
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-scan-budget-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		setSystemTime();
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Scan", cutOff, "scan", undefined, true);
		await writeSubagent(mainFile, cwd, "CustomScan", cutOff, "scan");
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);

		manager = new AsyncJobManager({});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async ({ id }) => taskResult(id, id, { agentSource: "user", task: `${id} task` }));
		const session = restoreFixture(active, manager);

		expect((await restoreSession(session)).subagents.sort()).toEqual(["CustomScan", "Scan"]);
		// Both definitions report `source: "user"` after cold revival; only the bundled one carries the scan policy.
		expect(followUp).toHaveBeenCalledWith(
			expect.objectContaining({ id: "Scan", restore: true, softRequestBudget: 4, reportOnlyOnBudgetStop: true }),
		);
		expect(followUp).toHaveBeenCalledWith(
			expect.objectContaining({ id: "CustomScan", restore: true, softRequestBudget: 200 }),
		);
		await Promise.all([manager.getJob("Scan")!.promise, manager.getJob("CustomScan")!.promise]);
		await active.close();
	});

	it("does not restart an abandoned subagent after the parent ran a replacement in a later process", async () => {
		setSystemTime(new Date("2026-10-10T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-stale-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		recordSessionActivation(main);
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		setSystemTime(new Date("2026-10-11T00:00:00Z"));
		recordSessionActivation(main);
		await writeSubagent(mainFile, cwd, "Done", finished);
		setSystemTime(new Date("2026-10-11T00:01:00Z"));
		await writeSubagent(mainFile, cwd, "Fresh", cutOff);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = mockFresh();
		const session = restoreFixture(active, manager);

		const outcome = await restoreSession(session);
		expect(outcome.subagents).toEqual(["Fresh"]);
		expect(followUp).toHaveBeenCalledTimes(1);
		await active.close();
	});

	it("tells each parent which of its spawning calls continue as restored children, so it does not spawn them again", async () => {
		setSystemTime(new Date("2026-10-12T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-continuing-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		recordSessionActivation(main);
		setSystemTime(new Date("2026-10-12T00:01:00Z"));
		const cut = await writeSubagent(mainFile, cwd, "Cut", cutOff, undefined, "call_cut");
		await writeSubagent(cut, cwd, "Kid", cutOff, undefined, "call_kid");
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async ({ id }) => taskResult(id, id, { agentSource: "user", task: `${id} task` }));
		const restoreTurn = vi.fn(async () => true);
		const session = restoreFixture(active, manager, restoreTurn);

		expect((await restoreSession(session)).subagents).toEqual(["Cut", "Kid"]);
		expect(restoreTurn).toHaveBeenCalledWith({ call_cut: ["Cut"] });
		await Promise.all([manager.getJob("Cut")!.promise, manager.getJob("Kid")!.promise]);
		const continuing = Object.fromEntries(followUp.mock.calls.map(([options]) => [options.id, options.continuing]));
		expect(continuing).toEqual({ Cut: { call_kid: ["Kid"] }, Kid: {} });
		await active.close();
	});

	it.each([false, true])("restores through a one-slot quota (cancel parent: %s)", async cancelParent => {
		tempDir = TempDir.createSync("pi-restore-queued-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile()!;
		setSystemTime(new Date("2026-10-12T00:00:00Z"));
		recordSessionActivation(main);
		setSystemTime(new Date("2026-10-12T00:01:00Z"));
		const outer = await writeSubagent(mainFile, cwd, "Later", cutOff, undefined, "call_outer");
		const cut = await writeSubagent(outer, cwd, "Cut", cutOff, undefined, "call_cut");
		await writeSubagent(cut, cwd, "Kid", cutOff, undefined, "call_kid");
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		const jobs = new AsyncJobManager({ maxRunningJobs: 1 });
		manager = jobs;
		let limit: number | undefined;
		jobs.getTaskConcurrencyOverride = () => limit;
		const letChildFinish = Promise.withResolvers<void>();
		const parentStarted = Promise.withResolvers<void>();
		const letParentSubscribe = Promise.withResolvers<void>();
		const received: string[] = [];
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async ({ id, signal }) => {
				if (id === "Kid") {
					await letChildFinish.promise;
				} else if (id === "Cut") {
					parentStarted.resolve();
					await letParentSubscribe.promise;
					signal?.throwIfAborted();
					jobs.registerDeliverySink("Cut", jobId => {
						received.push(jobId);
					});
				}
				return taskResult(id, id, { agentSource: "user", output: `result from ${id}` });
			});
		const restoreTurn = vi.fn(async () => {
			expect(jobs.getJob("Kid")?.queued).toBe(false);
			expect(jobs.getJob("Cut")?.queued).toBe(true);
			expect(jobs.getJob("Later")?.queued).toBe(true);
			expect(jobs.availableSlots).toBe(0);
			return true;
		});
		const session = restoreFixture(active, jobs, restoreTurn, Settings.isolated({ "task.maxConcurrency": 2 }));

		try {
			expect(await restoreSession(session)).toEqual({ turn: true, subagents: ["Later", "Cut", "Kid"] });
			expect(restoreTurn).toHaveBeenCalledWith({ call_outer: ["Later"] });
			expect(followUp.mock.calls.map(([opts]) => opts.id)).toEqual(["Kid"]);
			limit = 1;
			jobs.notifyTaskConcurrencyChanged();
			await Promise.resolve();
			letChildFinish.resolve();
			await parentStarted.promise;
			expect(jobs.getJob("Kid")?.resultText).toContain("result from Kid");
			expect(jobs.isDeliveryPending("Kid")).toBe(true);
			if (cancelParent) expect(jobs.cancel("Cut")).toBe(true);
			letParentSubscribe.resolve();
			await jobs.waitForAll();
			expect(await jobs.drainDeliveries({ timeoutMs: 1000 })).toBe(true);
			if (cancelParent) {
				jobs.registerDeliverySink("Cut", jobId => {
					received.push(jobId);
				});
				expect(await jobs.drainDeliveries({ timeoutMs: 1000 })).toBe(true);
			}
			expect(jobs.getJob("Cut")?.status).toBe(cancelParent ? "cancelled" : "completed");
			expect(followUp.mock.calls.map(([opts]) => opts.id)).toEqual(["Kid", "Cut", "Later"]);
			expect(received).toEqual(cancelParent ? [] : ["Kid"]);
		} finally {
			letChildFinish.resolve();
			letParentSubscribe.resolve();
			await active.close();
		}
	});

	it("resizes the revival queue live without losing pending or resurrecting killed jobs", async () => {
		tempDir = TempDir.createSync("pi-restore-pending-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile()!;
		setSystemTime(new Date("2026-10-12T00:00:00Z"));
		recordSessionActivation(main);
		setSystemTime(new Date("2026-10-12T00:01:00Z"));
		const children = ["Cut", "Later", "Kid", "Fresh", "Done"];
		for (const id of children) await writeSubagent(mainFile, cwd, id, cutOff, undefined, `call_${id}`);
		await main.ensureOnDisk();
		await main.close();
		setSystemTime();

		const active = await SessionManager.open(mainFile);
		const jobs = new AsyncJobManager({ maxRunningJobs: 2 });
		manager = jobs;
		let limit = 1;
		jobs.getTaskConcurrencyOverride = () => limit;
		const letFirstFinish = Promise.withResolvers<void>();
		const letRunningFinish = Promise.withResolvers<void>();
		const firstTwo = Promise.withResolvers<void>();
		const started: string[] = [];
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async ({ id }) => {
			started.push(id);
			if (started.length === 2) firstTwo.resolve();
			await (started.length === 1 ? letFirstFinish.promise : letRunningFinish.promise);
			return taskResult(id, id);
		});
		const session = restoreFixture(active, jobs, async () => true);

		let killed: string;
		try {
			await restoreSession(session);
			const parked = jobs.getRunningJobs().filter(job => job.queued);
			expect(parked).toHaveLength(4);
			const [discarded, replaced, waiting, postponed] = parked;
			const other = SessionManager.create(cwd, path.join(cwd, "sessions"));
			const otherFile = other.getSessionFile()!;
			recordSessionActivation(other);
			const replacement = await writeSubagent(otherFile, cwd, replaced!.id, cutOff);
			await other.ensureOnDisk();
			await other.close();
			const registry = AgentRegistry.global();
			await ensurePersistedRoster(registry, otherFile);
			expect(registry.get(replaced!.id)?.sessionFile).toBe(replacement);
			killed = discarded!.id;
			expect(jobs.cancel(killed)).toBe(true);
			await discarded!.promise;
			expect(
				await Bun.file(getAgentTombstonePath(path.join(mainFile.slice(0, -6), `${killed}.jsonl`))).exists(),
			).toBe(true);
			limit = 2;
			jobs.notifyTaskConcurrencyChanged();
			await firstTwo.promise;
			expect(started[1]).not.toBe(replaced!.id);
			await replaced!.promise;
			expect(replaced!.status).toBe("failed");
			expect(replaced!.errorText).toContain("session changed");
			expect(registry.get(replaced!.id)?.sessionFile).toBe(replacement);
			expect(started[1]).toBe(waiting!.id);
			expect(jobs.getJob(started[0]!)?.status).toBe("running");
			expect(postponed?.queued).toBe(true);

			limit = 1;
			jobs.notifyTaskConcurrencyChanged();
			letFirstFinish.resolve();
			await jobs.getJob(started[0]!)!.promise;
			expect(waiting?.status).toBe("running");
			expect(postponed?.queued).toBe(true);
			expect(started).toHaveLength(2);
		} finally {
			// Shutdown leaves the still-queued task eligible for the next restore.
			const disposal = jobs.dispose();
			letFirstFinish.resolve();
			letRunningFinish.resolve();
			await disposal;
			await active.close();
		}
		const restarted = await createRoot(await SessionManager.open(mainFile));
		try {
			const result = await restoreSession(restarted);
			expect(result.subagents.sort()).toEqual(children.filter(id => id !== killed).sort());
			const restartedJobs = restarted.asyncJobManager;
			if (!restartedJobs) throw new Error("Expected the restarted session to own a job manager");
			await restartedJobs.waitForAll();
		} finally {
			await restarted.dispose();
		}
	});

	it("keeps the full revival set if recovery stops between child registrations", async () => {
		tempDir = TempDir.createSync("pi-restore-revival-crash-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const original = SessionManager.create(cwd, path.join(cwd, "sessions"));
		original.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		recordSessionActivation(original);
		await original.ensureOnDisk();
		const mainFile = original.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		setSystemTime(new Date("2026-10-09T00:01:00Z"));
		const cut = await writeSubagent(mainFile, cwd, "Cut", cutOff);
		await writeSubagent(cut, cwd, "Later", cutOff);
		await original.close();

		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		const first = await SessionManager.open(mainFile);
		const result = taskResult("Later", "Later", { agentSource: "user", task: "Later task", output: "done" });
		const pending = Promise.withResolvers<typeof result>();
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementationOnce(() => pending.promise)
			.mockResolvedValue(result);
		manager = new AsyncJobManager({});
		const register = manager.register.bind(manager);
		vi.spyOn(manager, "register").mockImplementation((type, label, run, options) => {
			if (label === "Cut") {
				expect(followUp).toHaveBeenCalledTimes(1);
				throw new Error("Interrupted before second registration");
			}
			return register(type, label, run, options);
		});
		const firstRun = restoreFixture(first, manager);
		try {
			await expect(restoreSession(firstRun)).rejects.toThrow("Interrupted before second registration");
			expect(followUp).toHaveBeenCalledTimes(1);
			expect(followUp.mock.calls[0]![0].id).toBe("Later");
			await manager.dispose({ timeoutMs: 0 });
			await first.close();

			setSystemTime(new Date("2026-10-23T00:00:00Z"));
			const second = await SessionManager.open(mainFile);
			try {
				manager = new AsyncJobManager({});
				const secondRun = restoreFixture(second, manager);
				expect((await restoreSession(secondRun)).subagents).toEqual(["Cut", "Later"]);
				await Promise.all([manager.getJob("Cut")!.promise, manager.getJob("Later")!.promise]);
				expect(followUp).toHaveBeenCalledTimes(3);
			} finally {
				await second.close();
			}
		} finally {
			pending.resolve(result);
			await first.close();
		}
	});

	it("restores a cut-off subagent from a session created with /new in this process", async () => {
		tempDir = TempDir.createSync("pi-restore-new-session-");
		const cwd = tempDir.path();
		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(current);
		const active = await createRoot(current);
		expect(await active.newSession()).toBe(true);
		const newFile = current.getSessionFile();
		if (!newFile) throw new Error("Expected a persisted new session");

		setSystemTime(new Date(Date.now() + 60_000));
		await writeSubagent(newFile, cwd, "Fresh", cutOff);

		expect(await recoverSubagents()).toEqual(["Fresh"]);
	});

	it("restores only work started after switching back to a previously abandoned session", async () => {
		tempDir = TempDir.createSync("pi-restore-switch-session-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const target = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(target);
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("Expected a persisted target session");
		setSystemTime(new Date("2026-10-10T00:00:00Z"));
		await writeSubagent(targetFile, cwd, "Cut", cutOff);
		await target.close();

		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(current);
		const active = await createRoot(current);
		setSystemTime(new Date("2026-10-11T00:00:00Z"));
		expect(await active.switchSession(targetFile)).toBe(true);
		setSystemTime(new Date("2026-10-11T00:01:00Z"));
		await writeSubagent(targetFile, cwd, "Fresh", cutOff);

		expect(await recoverSubagents()).toEqual(["Fresh"]);
	});

	it("does not guess which legacy subagents were running without a recorded process boundary", async () => {
		tempDir = TempDir.createSync("pi-restore-legacy-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		await main.ensureOnDisk();
		await main.close();
		const reopened = await SessionManager.open(mainFile);

		manager = new AsyncJobManager({});
		const session = {
			sessionManager: reopened,
			asyncJobManager: manager,
			restoreInterruptedTurn: async () => true,
		} as unknown as AgentSession;

		try {
			expect(await restoreSession(session)).toEqual({ turn: true, subagents: [] });
		} finally {
			await reopened.close();
		}
	});
});
