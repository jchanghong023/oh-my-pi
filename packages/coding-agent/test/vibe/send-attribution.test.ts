import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";

import { fakeSession } from "../helpers/ucodingagen9";
import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

const ATTRIBUTION_OWNER = "vibe-parent";

describe("vibe_send attribution", () => {
	let manager: AsyncJobManager;
	let parent: ToolSession;

	beforeEach(() => {
		manager = new AsyncJobManager({ onJobComplete: () => {} });
		parent = vibeParent(manager, { getAgentId: () => ATTRIBUTION_OWNER });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("stops a stalled scan follow-up at the configured runtime limit", async () => {
		const settings = Settings.isolated({ "task.maxRuntimeMs": 50, "task.completionProbe": false });
		settings.maxContext = 30_000;
		parent.settings = settings;
		const stalled = Promise.withResolvers<void>();
		const fake = fakeSession({
			onPrompt: () => stalled.promise,
			onAbort: () => stalled.resolve(),
			extra: { settings, setWorkPoolYieldItems: async () => {} },
		});
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: ATTRIBUTION_OWNER,
				session: fake.session,
				status: "idle",
			});
			return finishedVibeRun(options);
		});

		const registry = VibeSessionRegistry.global();
		const spawned = await registry.spawn(parent, { cli: "scan", prompt: "initial work" });
		await manager.getJob(spawned.jobId)?.promise;
		const outcome = await registry.send(parent, { session: spawned.id, message: "continue checking" });
		if (outcome.mode !== "turn" || !outcome.jobId) throw new Error("Expected a new worker turn");
		await manager.waitForAll();

		expect(fake.prompts).toHaveLength(1);
		expect(manager.getJob(outcome.jobId)).toMatchObject({
			status: "failed",
			errorText: expect.stringContaining("Subagent runtime limit exceeded (task.maxRuntimeMs=50)"),
		});
	}, 1_000);

	it.each(["idle", "streaming", "backlog"])("delivers agent-authored messages in order: %s", async state => {
		const isStreaming = state !== "idle";
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			await release.promise;
			return finishedVibeRun(options);
		});
		const registry = VibeSessionRegistry.global();
		const spawned = await registry.spawn(parent, { cli: "fast", prompt: "initial work" });
		if (state === "backlog") {
			const early = await registry.send(parent, { session: spawned.id, message: "initial constraint" });
			expect(early.mode).toBe("queued");
		}
		const steer = vi.fn(async () => {});
		const worker = { isStreaming, steer };
		AgentRegistry.global().register({
			id: spawned.id,
			displayName: spawned.id,
			kind: "sub",
			parentId: ATTRIBUTION_OWNER,
			session: worker as unknown as AgentSession,
			status: isStreaming ? "running" : "idle",
		});
		const first = manager.getJob(spawned.jobId)?.promise;
		const followUp = Promise.withResolvers<Parameters<typeof executorModule.runSubagentFollowUpTurn>[0]>();
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			followUp.resolve(options);
			return finishedVibeRun({ ...options, index: options.index ?? 0, task: options.message });
		});
		try {
			if (!isStreaming) {
				release.resolve();
				await first;
			}
			const outcome = await registry.send(parent, { session: spawned.id, message: "new constraint" });
			if (state === "backlog") {
				expect(outcome.mode).toBe("queued");
				expect(steer).not.toHaveBeenCalled();
			} else if (isStreaming) {
				expect(outcome).toEqual({ id: spawned.id, mode: "steered" });
				expect(steer).toHaveBeenCalledWith("new constraint", undefined, { attribution: "agent" });
			} else {
				expect(outcome.mode).toBe("turn");
				expect((await followUp.promise).message).toBe("new constraint");
				expect(steer).not.toHaveBeenCalled();
			}
		} finally {
			if (worker.isStreaming) {
				worker.isStreaming = false;
				AgentRegistry.global().setStatus(spawned.id, "idle");
			}
			release.resolve();
			await first;
		}
		if (state === "backlog") {
			expect((await followUp.promise).message).toBe("initial constraint\n\nnew constraint");
		}
	});
});
