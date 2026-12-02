import { describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import { VibeListTool, VibeSendTool, VibeSpawnTool, VibeWaitTool } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";
import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

it("runs a queued Team message on the same worker after its current turn settles", async () => {
	const ownerId = "vibe-queued-parent";
	const manager = new AsyncJobManager({ onJobComplete: () => {} });
	const parent = vibeParent(manager, { getAgentId: () => ownerId });
	const release = Promise.withResolvers<void>();
	using _initial = vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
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
		const message = "Apply the revised requirement";
		const sent = await new VibeSendTool(parent).execute("send", { session: id, message });
		expect(sent.details?.send).toEqual({ id, mode: "queued" });
		expect((await new VibeListTool(parent).execute()).details?.screens).toMatchObject([{ id, queued: 1 }]);
		expect(followUp).not.toHaveBeenCalled();

		const wait = new VibeWaitTool(parent);
		const first = wait.execute("wait-first", { sessions: [id], timeout: 1 });
		release.resolve();
		expect((await first).details?.wait?.settled).toEqual([{ id, jobId, status: "completed" }]);
		const next = await wait.execute("wait-next", { sessions: [id], timeout: 1 });
		expect(next.details?.wait?.settled).toMatchObject([{ id, status: "completed" }]);
		expect(next.details?.wait?.settled[0]?.jobId).not.toBe(jobId);
		expect(followUp.mock.calls.map(([options]) => ({ id: options.id, message: options.message }))).toEqual([
			{ id, message },
		]);
	} finally {
		release.resolve();
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	}
});

describe("Vibe reviewer reports", () => {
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
});
