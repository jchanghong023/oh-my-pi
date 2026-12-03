import { describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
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
				cli: "minireviewer",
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

	it("fork regression: a delayed Vibe progress reminder starts a fresh interval without interrupting its tool", async () => {
		const director = "VibeProgressDirector";
		const evidence = "Local review evidence: all records were retained.";
		const readPath = "evidence.txt";
		await Bun.write(workspace.join("home", "work", readPath), evidence);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const read = ReadTool.prototype.execute;
		let readSignal: AbortSignal | undefined;
		using _hold = vi.spyOn(ReadTool.prototype, "execute").mockImplementation(async function (
			this: ReadTool,
			...args
		) {
			if (args[1].path === readPath) {
				readSignal = args[2];
				entered.resolve();
				await release.promise;
			}
			return read.apply(this, args);
		});
		const verdict = { overall_correctness: "correct", explanation: "Evidence checked", confidence: 0.9 };
		const finish = {
			content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: verdict } }],
		} as const;
		const minute = 60_000;
		let elapsed = 0;
		const realNow = performance.now.bind(performance);
		using _clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + elapsed);
		const readEvidence = (id: string) =>
			({
				content: [{ type: "toolCall", name: "read", id, arguments: { path: readPath } }],
			}) as const;
		const mock = createMockModel({
			responses: [
				readEvidence("read-evidence"),
				() => {
					elapsed += 2 * minute;
					return readEvidence("read-after-two-minutes");
				},
				() => {
					elapsed += 8 * minute;
					return readEvidence("read-after-ten-minutes");
				},
				finish,
			],
			// Unexpected requests are still counted, but must not start error recovery during teardown.
			handler: finish,
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
		using _model = vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock]);
		const parent = vibeParent(workspace.manager, {
			cwd: workspace.join("home", "work"),
			getAgentId: () => director,
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				modelRoles: { default: "mock/mock-model", slow: "mock/mock-model" },
				"task.workerThreads": 0,
				"tools.approvalMode": "yolo",
			}),
		});
		const registry = VibeSessionRegistry.global();
		let workerId: string | undefined;
		try {
			const result = await new VibeSpawnTool(parent, "team").execute("spawn", {
				name: "ProgressReview",
				cli: "minireviewer",
				prompt: "Read the local evidence and report the review verdict.",
			});
			const spawned = result.details?.spawned;
			if (!spawned) throw new Error("Team did not spawn the progress reviewer.");
			workerId = spawned.id;
			const job = workspace.manager.getJob(spawned.jobId);
			if (!job) throw new Error("The progress reviewer has no registered job.");
			await Promise.race([
				entered.promise,
				job.promise.then(() => {
					throw new Error(
						`Reviewer settled before reading evidence: ${job.errorText ?? job.resultText ?? job.status}`,
					);
				}),
			]);
			const remindersAt = (index: number) =>
				mock.calls[index]?.context.messages.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes(director),
				);
			expect(remindersAt(0)).toEqual([]);
			elapsed = 19 * minute;
			await Promise.resolve();
			expect(mock.calls).toHaveLength(1);
			expect(readSignal?.aborted).toBe(false);
			expect(workspace.manager.getJob(spawned.jobId)?.status).toBe("running");

			release.resolve();
			const settled = await registry.wait(parent, { sessions: [spawned.id] });
			expect(settled.settled[0]?.resultText).toContain(verdict.explanation);
			expect(mock.calls).toHaveLength(4);
			expect(remindersAt(1)).toHaveLength(1);
			expect(remindersAt(2)).toEqual([]);
			expect(remindersAt(3)).toHaveLength(1);
			expect(mock.calls[1]?.context.messages).toContainEqual(
				expect.objectContaining({
					role: "toolResult",
					toolCallId: "read-evidence",
					isError: false,
					content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(evidence) })]),
				}),
			);
		} finally {
			release.resolve();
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
