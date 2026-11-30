/**
 * Contracts: speculative subagent launch for streamed batch `task` calls.
 *
 * 1. The scanner surfaces a `tasks[]` item only once its object closes —
 *    braces/quotes inside strings never close it early.
 * 2. Streamed items prepare early, but detached executors start only after
 *    dispatch admits them against the root session's background limit.
 * 3. An invalid or changed call discards prepared items without running them.
 * 4. The host only authorizes launches under auto-allow approval with no
 *    extension lifecycle handlers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolCall, SpeculativeOperationSink } from "@oh-my-pi/pi-agent-core";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSpeculativeToolExecutionConfig } from "@oh-my-pi/pi-coding-agent/speculation/host";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { BatchArgsScanner, type TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { mockDiscovery, taskResult, taskSession, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

const sink: SpeculativeOperationSink = {
	maxInFlight: 2,
	admit: async () => undefined,
	authorizeLaunch: async () => ({ allowed: true }),
	close: () => {},
};

/** Observable lifecycle of one mocked subagent run, keyed by agent id. */
interface SpawnEvents {
	started: PromiseWithResolvers<void>;
	release: PromiseWithResolvers<void>;
}

const args = {
	context: "ctx",
	tasks: [
		{ name: "Alpha", agent: "task", task: "Do A." },
		{ name: "Beta", agent: "task", task: "Do B." },
	],
};
const json = JSON.stringify(args);
/** Streamed through Alpha's closing brace, mid-way into Beta. */
const alphaClosed = json.slice(0, json.indexOf('{"name":"Beta"') + 10);
const toolCall: AgentToolCall = { type: "toolCall", id: "tc-spec", name: "task", arguments: {} };

describe("BatchArgsScanner", () => {
	it("surfaces items only once their object closes, ignoring braces inside strings", () => {
		const raw =
			'{"context":"shared }\\" ctx","tasks":[{"name":"A","task":"use {x} and \\"}\\""},{"name":"B","task":"b"}]}';
		const scanner = new BatchArgsScanner();
		const seen: number[] = [];
		for (let end = 1; end <= raw.length; end++) {
			scanner.feed(raw.slice(0, end));
			seen.push(scanner.items.length);
		}

		expect(scanner.context).toBe('shared }" ctx');
		expect(scanner.items).toEqual([
			{ name: "A", task: 'use {x} and "}"' },
			{ name: "B", task: "b" },
		]);
		// Each item appears exactly at the byte that closes it.
		expect(seen.indexOf(1)).toBe(raw.indexOf('"},{"name":"B"') + 1);
		expect(seen.indexOf(2)).toBe(raw.length - 3);
	});

	it("scans appended deltas exactly like the growing buffer they add up to", () => {
		const raw =
			'{"context":"shared }\\" ctx","tasks":[{"name":"A","task":"use {x} and \\"}\\""},{"name":"B","task":"b"}]}';
		for (const size of [1, 3, 7]) {
			const fed = new BatchArgsScanner();
			const appended = new BatchArgsScanner();
			for (let start = 0; start < raw.length; start += size) {
				fed.feed(raw.slice(0, start + size));
				appended.append(raw.slice(start, start + size));
				expect([appended.context, appended.items, appended.itemsOpened]).toEqual([
					fed.context,
					fed.items,
					fed.itemsOpened,
				]);
			}
		}
	});
});

describe("task speculative launch", () => {
	const spawns = new Map<string, SpawnEvents>();
	const startedIds = new Set<string>();
	const spawn = (id: string): SpawnEvents => {
		let events = spawns.get(id);
		if (!events) {
			events = {
				started: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
			};
			spawns.set(id, events);
		}
		return events;
	};

	async function openSession(): Promise<{ tool: TaskTool; manager: AsyncJobManager; session: TaskLaunchSession }> {
		const manager = createManager();
		const tool = await TaskTool.create(
			taskSession(
				{ "async.enabled": true, "task.batch": true },
				{
					asyncJobManager: manager,
					getAgentId: () => null,
				},
			),
		);
		const session = await tool.speculation.stream?.open({ coordinator: sink, parentToolCallId: toolCall.id });
		if (!session) throw new Error("expected a task launch session");
		return { tool, manager, session: session as TaskLaunchSession };
	}

	beforeEach(() => {
		mockDiscovery([testAgent()]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			const events = spawn(id);
			startedIds.add(id);
			options.signal?.addEventListener(
				"abort",
				() => {
					events.release.resolve();
				},
				{ once: true },
			);
			events.started.resolve();
			await events.release.promise;
			return taskResult(id);
		});
	});

	afterEach(() => {
		for (const events of spawns.values()) events.release.resolve();
		spawns.clear();
		startedIds.clear();
	});

	const createManager = useJobManagers();

	it("dispatch starts each prepared item once after background admission", async () => {
		const { tool, manager, session } = await openSession();
		// ID reservation marks preparation: each call is one item prepared ahead
		// of execution. Dispatch must adopt those runs instead of preparing again.
		const allocations: string[] = [];
		const alphaPrepared = Promise.withResolvers<void>();
		const betaPrepared = Promise.withResolvers<void>();
		const allocate = AgentOutputManager.prototype.allocate;
		vi.spyOn(AgentOutputManager.prototype, "allocate").mockImplementation(async function (
			this: AgentOutputManager,
			id: string,
		) {
			const allocated = await allocate.call(this, id);
			allocations.push(allocated);
			if (allocations.length === 1) alphaPrepared.resolve();
			else if (allocations.length === 2) betaPrepared.resolve();
			return allocated;
		});

		session.update(toolCall, alphaClosed);
		await alphaPrepared.promise;
		expect(allocations).toEqual(["Alpha"]);
		expect(executorModule.runSubprocess).not.toHaveBeenCalled();

		session.finalize({ toolCall, args });
		await betaPrepared.promise;
		expect(allocations).toEqual(["Alpha", "Beta"]);
		expect(executorModule.runSubprocess).not.toHaveBeenCalled();

		const result = await tool.execute(toolCall.id, args);
		await Promise.all([spawn("Alpha").started.promise, spawn("Beta").started.promise]);

		expect(executorModule.runSubprocess).toHaveBeenCalledTimes(2);
		// Both prepared runs were adopted: no third id was reserved.
		expect(allocations).toEqual(["Alpha", "Beta"]);
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		spawn("Alpha").release.resolve();
		spawn("Beta").release.resolve();
		await manager.getJob("Alpha")!.promise;
		await manager.getJob("Beta")!.promise;
		expect(manager.getJob("Alpha")!.status).toBe("completed");
		expect(manager.getJob("Beta")!.status).toBe("completed");
	});

	it("adopts an empty model placeholder without changing the submitted arguments", async () => {
		const { tool, manager, session } = await openSession();
		const submitted = {
			context: "ctx",
			tasks: [{ name: "Alpha", agent: "task", task: "Do A.", model: [] as string[] }],
		};
		const original = structuredClone(submitted);
		session.update(toolCall, JSON.stringify(submitted));
		session.finalize({ toolCall, args: submitted });
		const result = await tool.execute(toolCall.id, submitted);
		await spawn("Alpha").started.promise;
		expect(executorModule.runSubprocess).toHaveBeenCalledTimes(1);
		expect(submitted).toEqual(original);
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha"]);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")!.promise;
		expect(manager.getJob("Alpha")!.status).toBe("completed");
	});

	it.each([
		{
			label: "contains duplicate names",
			tasks: [
				{ name: "Alpha", task: "Do A." },
				{ name: "alpha", task: "dup" },
			],
		},
		{ label: "changes after launch", tasks: [{ ...args.tasks[0], task: "Do something else." }, args.tasks[1]] },
	])("discards prepared agents when the final call $label", async ({ label, tasks }) => {
		const { session } = await openSession();
		session.update(toolCall, alphaClosed);
		const finalArgs = { ...args, tasks };
		if (label === "changes after launch") expect(session.matchesFinalArgs(finalArgs)).toBe(false);
		session.finalize({ toolCall, args: finalArgs });

		// Adopt with the streamed Alpha's planned params: `finalize` must have
		// discarded the prepared run, or adoption hands it back instead of none.
		const adopted = await session.adopt([{ agent: "task", name: "Alpha", task: "Do A.", context: "ctx" }]);
		expect(adopted.size).toBe(0);
		expect(startedIds.size).toBe(0);
	});
});

describe("speculative launch authorization", () => {
	it("allows launches only under auto-allow approval without lifecycle handlers", async () => {
		const launch = { tool: { name: "task", approval: "exec" as const }, toolCall, args: { context: "ctx" } };
		const authorize = (approvalMode: string, handlers: boolean) => {
			const settings = Settings.isolated({ "tools.approvalMode": approvalMode });
			const session = {
				cwd: "/tmp",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
			};
			return createSpeculativeToolExecutionConfig(settings, session, {
				hasHandlers: event => handlers && event === "tool_call",
			}).host?.authorizeLaunch?.(launch);
		};

		expect(await authorize("yolo", false)).toMatchObject({ allowed: true });
		expect(await authorize("yolo", true)).toMatchObject({ allowed: false });
		expect(await authorize("always-ask", false)).toMatchObject({ allowed: false });
	});
});
