import { describe, expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import { mockDiscovery, taskResult, taskSession, testAgent, useJobManagers } from "./helpers/Ucodingagen10";

describe("long-log task delegation", () => {
	const createManager = useJobManagers();

	it("waits for the Scout report without changing ordinary task dispatch", async () => {
		const scout = testAgent("scout");
		mockDiscovery([scout]);
		const manager = createManager();
		const tool = TaskTool.withAgents(
			taskSession(
				{ "async.enabled": true, "task.batch": false, "task.structured": false },
				{ asyncJobManager: manager },
			),
			[scout],
		);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const report = "Line 402: disk quota exceeded; line 1200: service stopped.";
		vi.spyOn(executor, "runSubprocess").mockImplementation(async ({ id, agent }) => {
			if (id === "LogScout") {
				started.resolve();
				await release.promise;
				return taskResult(id, agent.name, { output: report });
			}
			return taskResult(id!, agent.name);
		});

		const inline = tool.execute(
			"internal-log-task",
			{ name: "LogScout", agent: "scout", task: "Summarize the synthetic log." },
			undefined,
			undefined,
			{ longLogReadScope: { path: "/tmp/build.log" } } as AgentToolContext,
		);
		try {
			const first = await Promise.race([
				started.promise.then(() => "child started"),
				inline.then(() => "task returned"),
			]);
			expect(first).toBe("child started");
			expect(manager.getAllJobs()).toHaveLength(0);
		} finally {
			release.resolve();
			await inline;
		}
		const result = await inline;
		expect(result.details?.async).toBeUndefined();
		expect(result.details?.results).toMatchObject([{ agent: "scout", exitCode: 0, output: report }]);

		const ordinary = await tool.execute("ordinary-task", {
			name: "OrdinaryScout",
			agent: "scout",
			task: "Investigate a synthetic build failure.",
		});
		expect(ordinary.details?.results).toEqual([]);
		expect(ordinary.details?.async?.jobId).toBe("OrdinaryScout");
		const job = manager.getJob("OrdinaryScout");
		await job?.promise;
		expect(job?.status).toBe("completed");
	});
});
