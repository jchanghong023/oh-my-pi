import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as nameGenerator from "@oh-my-pi/pi-coding-agent/task/name-generator";
import type { VibeCli } from "@oh-my-pi/pi-coding-agent/tools/details/vibe";
import { createVibeTools, VibeSpawnTool } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { persistedVibeChildIds, VIBE_LIFECYCLE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { WorkModeId } from "@oh-my-pi/pi-coding-agent/work-modes/definitions";
import { TempDir } from "@oh-my-pi/pi-utils";

import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

/** Spawn one worker and capture the ExecutorOptions the vibe path hands the executor. */
async function spawnAndCaptureOptions(cli: VibeCli, settings: Settings, name?: string): Promise<ExecutorOptions> {
	const captured = Promise.withResolvers<ExecutorOptions>();
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		captured.resolve(options);
		return finishedVibeRun(options);
	});

	const registry = VibeSessionRegistry.global();
	await registry.spawn(vibeParent(new AsyncJobManager({ onJobComplete: () => {} }), { settings }), {
		cli,
		name,
		prompt: "work",
	});
	return captured.promise;
}

async function writeWorkerTranscript(parentFile: string, cwd: string, id: string, agent: string) {
	const timestamp = new Date().toISOString();
	const records = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id, cwd, timestamp, parentSession: parentFile },
		{
			type: "session_init",
			id: "init",
			parentId: null,
			timestamp,
			systemPrompt: [],
			task: "Inspect the project",
			tools: ["read"],
			agent,
		},
	];
	await Bun.write(
		path.join(parentFile.slice(0, -6), `${id}.jsonl`),
		`${records.map(entry => JSON.stringify(entry)).join("\n")}\n`,
	);
}

describe("vibe worker spawn options", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it.each([
		["good", "task", "anthropic/sonnet", undefined],
		["fast", "smol", "fast/hy3", undefined],
		["good", "task", "anthropic/sonnet", "openai-codex/sol"],
	] as const)(
		"preserves the %s worker's routing role unless a concrete override replaces it (%s)",
		async (cli, role, model, override) => {
			const options = await spawnAndCaptureOptions(
				cli,
				Settings.isolated({
					modelRoles: { default: "anthropic/opus", [role]: model },
					...(override && { "task.agentModelOverrides": { task: override } }),
				}),
			);
			expect(options.modelOverride).toEqual([override ?? model]);
			expect(options.modelRole).toBe(override ? undefined : role);
		},
	);

	it("restricts the first spawn to the worker agent's account pool, as revival does", async () => {
		// Without it a worker runs unrestricted until it is parked and revived.
		const options = await spawnAndCaptureOptions(
			"good",
			Settings.isolated({
				modelRoles: { default: "anthropic/opus", task: "anthropic/sonnet" },
				"task.agentAccountPools": {
					task: { anthropic: ["email:a@example.com|org:org-a"] },
					sonic: { anthropic: [] },
				},
			}),
		);

		expect(options.oauthAccountPools).toEqual({ anthropic: ["email:a@example.com|org:org-a"] });
	});

	it("stores, restores, and retains workers using the parent journal's storage", async () => {
		using dir = TempDir.createSync("omp-vibe-storage-");
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const jobs = new AsyncJobManager({ onJobComplete: () => {} });
			const parent = vibeParent(jobs, {
				cwd: dir.path(),
				getSessionId: () => manager.getSessionId(),
				getSessionFile: () => manager.getSessionFile() ?? null,
				sessionManager: manager,
			});
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				const childFile = path.resolve(options.artifactsDir!, `${options.id}.jsonl`);
				await options.sessionStorage?.writeText(
					childFile,
					`${JSON.stringify({ type: "session", id: options.id, cwd: dir.path() })}\n` +
						`${JSON.stringify({ type: "session_init", id: "init", systemPrompt: ["worker"] })}\n`,
				);
				AgentRegistry.global().register({
					id: options.id,
					displayName: options.id,
					kind: "sub",
					parentId: options.parentAgentId,
					session: null,
					sessionFile: childFile,
					sessionStorage: options.sessionStorage,
					status: "parked",
				});
				return finishedVibeRun(options);
			});

			const { id } = await VibeSessionRegistry.global().spawn(parent, {
				cli: "good",
				name: "Worker",
				prompt: "work",
			});
			await jobs.waitForAll();

			VibeSessionRegistry.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			const restored = VibeSessionRegistry.global();
			expect(await restored.rehydrate(parent)).toBe(1);
			expect(AgentRegistry.global().get(id)?.status).toBe("parked");

			// Without a live ref, kill can retain the transcript only by finding its persisted init.
			AgentRegistry.resetGlobalForTests();
			await restored.kill(parent, id);
			expect(AgentRegistry.global().get(id)?.status).toBe("aborted");

			VibeSessionRegistry.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			expect(await VibeSessionRegistry.global().rehydrate(parent)).toBe(0);
			expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
		} finally {
			await manager.close();
		}
	});

	it.each([
		["../My Worker!", "MyWorker"],
		["!!!", "GeneratedWorker"],
	])("sanitizes a custom worker name (%s), falling back when empty", async (name, id) => {
		vi.spyOn(nameGenerator, "generateTaskName").mockReturnValue("GeneratedWorker");
		expect((await spawnAndCaptureOptions("good", Settings.isolated(), name)).id).toBe(id);
	});

	it.each<{ mode: WorkModeId | undefined; workers: Partial<Record<VibeCli, string>> }>([
		{ mode: undefined, workers: { fast: "sonic", good: "task" } },
		{ mode: "requirements", workers: { scan: "scan" } },
		{ mode: "solution", workers: { scout: "scout", reviewer: "reviewer" } },
		{
			mode: "team",
			workers: { fast: "sonic", good: "task", scout: "scout", reviewer: "reviewer", tester: "tester" },
		},
	])("advertises and dispatches only the $mode worker profiles", async ({ mode, workers }) => {
		const jobs = new AsyncJobManager({ onJobComplete: () => {} });
		try {
			const parent = vibeParent(jobs, {
				getVibeModeState: () => ({ enabled: true, workModeId: mode }),
				settings: Settings.isolated({ modelRoles: { default: "anthropic/opus", task: "anthropic/sonnet" } }),
				enableLsp: true,
			});
			const tool = createVibeTools(parent, mode).find(tool => tool instanceof VibeSpawnTool);
			if (!tool) throw new Error("Missing Vibe spawn tool");
			const run = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				return finishedVibeRun(options);
			});

			for (const cli of ["fast", "good", "scan", "scout", "reviewer", "tester"] as const) {
				const args = { cli, name: `${cli}Worker`, prompt: "Inspect this project." };
				const profile = workers[cli];
				if (!profile) {
					await expect(tool.execute(`spawn-${cli}`, args)).rejects.toThrow("cli");
					continue;
				}
				tool.parameters.assert(args);
				const { details } = await tool.execute(`spawn-${cli}`, args);
				const worker = details?.spawned;
				if (!worker) throw new Error(`The ${cli} worker did not start`);
				await jobs.getJob(worker.jobId)!.promise;
				expect(run).toHaveBeenLastCalledWith(
					expect.objectContaining({ agent: expect.objectContaining({ name: profile }), task: args.prompt }),
				);
				const options = run.mock.lastCall?.[0];
				const documentResearch =
					(mode === "requirements" && cli === "scan") || (mode === "solution" && cli === "scout");
				if (documentResearch) {
					expect(options).toMatchObject({ restrictToolNames: true, allowReadOnlyMCP: true, enableLsp: false });
				} else if (mode === "solution" && cli === "reviewer") {
					expect(options).toMatchObject({
						restrictToolNames: true,
						enableMCP: false,
						enableLsp: false,
						agent: { tools: ["read", "find", "grep", "glob", "web_search", "ast_grep"], spawns: undefined },
					});
				} else {
					expect(options?.restrictToolNames).toBeUndefined();
					expect(options?.allowReadOnlyMCP).toBeUndefined();
					expect(options?.enableLsp).toBe(true);
					if (cli === "reviewer") expect(options?.agent.tools).toContain("bash");
					if (cli === "tester") {
						expect(options?.modelRole).toBe("task");
						expect(options?.modelOverride).toEqual(["anthropic/sonnet"]);
					}
				}
			}
			expect(run).toHaveBeenCalledTimes(Object.keys(workers).length);
		} finally {
			await jobs.dispose({ timeoutMs: 100 });
		}
	});

	it("resumes a disk-restored Vibe worker only for the parent instance that claimed it", async () => {
		using temp = TempDir.createSync("@omp-vibe-restored-worker-");
		const jobs = new AsyncJobManager({ onJobComplete: () => {} });
		const manager = SessionManager.create(temp.path(), temp.path());
		try {
			await manager.ensureOnDisk();
			const parentFile = manager.getSessionFile()!;
			const artifacts = parentFile.slice(0, -6);
			await fs.mkdir(artifacts, { recursive: true });
			const id = "RestoredWorker";
			const childSessionFile = `${id}.jsonl`;
			await writeWorkerTranscript(parentFile, temp.path(), id, "task");
			const base = { version: 1, ownerId: MAIN_AGENT_ID, parentSessionId: manager.getSessionId() };
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
				...base,
				action: "spawn",
				id,
				cli: "good",
				agent: "task",
				childSessionFile,
				createdAt: Date.now(),
			});
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base, action: "turn-settled", id, turn: 1 });

			// A disk scan rebuilds the worker's ref from its transcript, without the
			// live spawner identity a preceding process had.
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: path.join(artifacts, childSessionFile),
				status: "parked",
			});
			const restartedParent = {
				...vibeParent(jobs, {
					sessionManager: manager,
					getSessionId: () => manager.getSessionId(),
					getSessionFile: () => parentFile,
				}),
				parentSessionKey: "restarted-parent:1",
			};

			const lifecycle = AgentLifecycleManager.global();
			lifecycle.setPersistedSubagentReviverFactory(
				async ref => {
					expect(ref.parentSessionKey).toBe(restartedParent.parentSessionKey);
					return { refused: "the host workspace is unavailable" };
				},
				() => 0,
			);
			expect(await VibeSessionRegistry.global().rehydrate(restartedParent)).toBe(1);
			await expect(lifecycle.ensureLive(id)).rejects.toThrow("cannot be resumed: the host workspace is unavailable");

			vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options =>
				finishedVibeRun({
					index: options.index ?? 0,
					id: options.id,
					agent: options.agent,
					task: options.message,
				}),
			);
			const outcome = await VibeSessionRegistry.global().send(restartedParent, { session: id, message: "continue" });
			expect(outcome).toMatchObject({ id, mode: "turn" });
			await jobs.waitForAll();

			// Only a ref without runtime identity is rebound; one already bound to
			// another parent session still collides.
			VibeSessionRegistry.resetGlobalForTests();
			const otherParent = { ...restartedParent, parentSessionKey: "other-parent:1" };
			await VibeSessionRegistry.global().rehydrate(otherParent);
			await expect(
				VibeSessionRegistry.global().send(otherParent, { session: id, message: "continue" }),
			).rejects.toThrow("no longer resolves to this parent session");
		} finally {
			AgentLifecycleManager.resetGlobalForTests();
			await jobs.dispose({ timeoutMs: 100 });
			await manager.close();
		}
	});

	it("rehydrates persisted Vibe workers from old and new profiles", async () => {
		using temp = TempDir.createSync("@omp-vibe-rehydrate-");
		const jobs = new AsyncJobManager({ onJobComplete: () => {} });
		const manager = SessionManager.create(temp.path(), temp.path());
		try {
			await manager.ensureOnDisk();
			const parentFile = manager.getSessionFile()!;
			await fs.mkdir(parentFile.slice(0, -6), { recursive: true });
			const base = { version: 1, ownerId: MAIN_AGENT_ID, parentSessionId: manager.getSessionId() };
			const fixtures = [
				{ id: "TeamReviewer", cli: "reviewer", agent: "reviewer" },
				{ id: "TeamTester", cli: "tester", agent: "tester" },
				{ id: "LegacyFast", cli: "fast", agent: "sonic" },
				{ id: "RequirementsScan", cli: "scan", agent: "scan" },
				{ id: "LegacyRequirementsScout", cli: "scout", agent: "scout" },
			] as const;
			for (const fixture of fixtures) {
				const childSessionFile = `${fixture.id}.jsonl`;
				manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
					...base,
					action: "spawn",
					id: fixture.id,
					cli: fixture.cli,
					agent: fixture.agent,
					childSessionFile,
					createdAt: Date.now(),
				});
				manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
					...base,
					action: "turn-settled",
					id: fixture.id,
					turn: 1,
				});
				await writeWorkerTranscript(parentFile, temp.path(), fixture.id, fixture.agent);
			}
			const parent = vibeParent(jobs, {
				sessionManager: manager,
				getSessionId: () => manager.getSessionId(),
				getSessionFile: () => parentFile,
			});
			const registry = VibeSessionRegistry.global();
			expect(await registry.rehydrate(parent)).toBe(fixtures.length);
			expect(registry.screens(parent).map(({ id, cli }) => ({ id, cli }))).toEqual(
				expect.arrayContaining(fixtures.map(({ id, cli }) => ({ id, cli }))),
			);
			expect(persistedVibeChildIds(manager.getEntries())).toEqual(new Set(fixtures.map(fixture => fixture.id)));
		} finally {
			await jobs.dispose({ timeoutMs: 100 });
			await manager.close();
		}
	});
});
