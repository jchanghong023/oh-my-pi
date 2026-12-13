import { describe, expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { AgentRegistry, MAIN_AGENT_ID } from "../src/registry/agent-registry";
import type { AsyncJobSnapshotItem } from "../src/session/agent-session-types";
import { loadSessionFile } from "../src/session/session-loader";
import { compactCapture } from "./helpers/compact-capture";
import { replayCompact } from "./helpers/compact-replay";
import { transcriptText } from "./helpers/mode-terminal";
import { interactiveFixture } from "./helpers/ucodingagen25";

const root = `${import.meta.dir}/fixtures/tui-replay/tool-coverage`;

describe("recorded compact agents", () => {
	const main = interactiveFixture("compact-main-", { columns: 160, rows: 60 });

	it("keeps the agents' concurrent history separate and prioritizes only awaited jobs", async () => {
		const { mode, session, term } = main;
		const capture = compactCapture(term, "agents");
		const registry = AgentRegistry.global();
		const { entries } = await loadSessionFile(`${root}/session.jsonl`);
		const result = entries.find(entry => entry.type === "custom" && entry.customType === "job_result");
		if (!result) throw new Error("Missing recorded task completion");
		const done = Date.parse(result.timestamp);
		const agents = await Promise.all(
			[0, 1].map(async i => {
				const id = i === 0 ? "ToolcovAgentA" : "ToolcovAgentB";
				const { entries } = await loadSessionFile(`${root}/session/${id}.jsonl`);
				const child = new AgentSession({
					agent: new Agent({ initialState: { model: session.model, messages: [], tools: [] } }),
					sessionManager: SessionManager.inMemory(main.dir.path()),
					settings: session.settings,
					modelRegistry: session.modelRegistry,
				});
				return { id, session: child, entries, index: 0 };
			}),
		);
		const running: AsyncJobSnapshotItem[] = [];
		const recent: AsyncJobSnapshotItem[] = [];
		const jobs = spyOn(session, "getAsyncJobSnapshot").mockImplementation(() => ({
			running,
			recent,
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		}));
		const status = () => {
			const rows = term.screen();
			return rows
				.slice(
					rows.length - (mode.shell.rowsBelow("widgetsAbove") ?? 0),
					rows.length - (mode.shell.rowsBelow("compact") ?? 0),
				)
				.join("\n");
		};
		const refresh = async (label: string, time: number) => {
			await mode.eventController.dispatchSessionEvent({
				type: "queue_update",
				steering: [],
				followUp: [],
				liveSteered: 0,
			});
			await mode.shell.nextFrame();
			capture.frame(label, time);
		};
		let concurrent = false;
		try {
			await replayCompact(main, "session.jsonl", async frame => {
				if (frame.phase === "result" && frame.name === "task") {
					for (const { id, session: child } of agents) {
						registry.register({
							id,
							displayName: id,
							kind: "sub",
							parentId: MAIN_AGENT_ID,
							session: child,
							status: "running",
						});
						running.push({ id, type: "task", status: "running", label: id, startTime: frame.time });
					}
					await refresh("dispatch", frame.time);
				}
				for (const agent of agents) {
					while (agent.index < agent.entries.length) {
						const entry = agent.entries[agent.index]!;
						if (Date.parse(entry.timestamp) > frame.time) break;
						agent.index++;
						if (entry.type !== "message") continue;
						if (
							entry.message.role !== "assistant" &&
							entry.message.role !== "user" &&
							entry.message.role !== "toolResult"
						)
							continue;
						agent.session.agent.appendMessage(entry.message);
						agent.session.sessionManager.appendMessage(entry.message);
					}
				}
				if (running.length && frame.time >= done) {
					for (const job of running.splice(0)) recent.push({ ...job, status: "completed", endTime: Date.now() });
					await refresh("recorded completion", done);
					expect(status()).not.toMatch(/\b(?:bg|wait)\s+#ToolcovAgent/);
					for (const { id } of agents) expect(status()).toContain(`#${id}`);
				}
				if (
					!concurrent &&
					frame.phase === "result" &&
					frame.name === "edit" &&
					running.length === 2 &&
					agents.every(a => a.session.agent.state.messages.some(m => m.role === "toolResult"))
				) {
					concurrent = true;
					capture.frame("concurrent edits", frame.time);
					expect(status()).not.toContain("#ToolcovAgent");
					expect(status()).toContain("a.txt");
					// The recording contains no live wait snapshot. Inject a wait update and five shell jobs at this checkpoint.
					for (let i = 0; i < 5; i++)
						running.push({
							id: `shell${i}`,
							type: "bash",
							status: "running",
							label: `Shell ${i}`,
							startTime: frame.time,
						});
					const call = { toolCallId: "simulated-wait", toolName: "wait", args: {} };
					const dispatch = mode.eventController.dispatchSessionEvent.bind(mode.eventController);
					await dispatch({ type: "tool_execution_start", ...call });
					await dispatch({
						type: "tool_execution_update",
						...call,
						partialResult: { content: [], details: { op: "wait", jobs: [{ ...running[0], durationMs: 1 }] } },
					});
					await refresh("simulated wait and overflow", frame.time);
					expect(status()).toMatch(/wait\s+#ToolcovAgentA[\s\S]*bg\s+#shell/);
					expect(status()).toContain("+2 (/jobs)");
					expect(status()).not.toContain("#ToolcovAgentB");
					running.splice(2);
					await dispatch({ type: "tool_execution_end", ...call, result: { content: [] }, isError: false });
				}
				if (frame.phase !== "idle") return;
				for (const { id } of agents) {
					await mode.focusAgentSession(id);
					await mode.shell.nextFrame();
					capture.frame(id, frame.time);
					expect(status().split("\n")[0]).toContain(`子代理 ${id}`);
					const view = transcriptText(mode.shell, 160);
					expect(view).toContain(id.endsWith("A") ? "agent-a" : "agent-b");
					expect(view).not.toContain("实际执行完毕。三个代理");
					expect(status()).not.toContain("#ToolcovAgent");
				}
				await mode.focusAgentSession(MAIN_AGENT_ID);
				await mode.shell.nextFrame();
				capture.frame("main", frame.time);
				expect(status().split("\n")[0]).not.toContain("子代理");
				expect(transcriptText(mode.shell, 160)).toContain("实际执行完毕。三个代理");
			});
			expect(concurrent).toBe(true);
			expect(recent).toHaveLength(2);
		} finally {
			jobs.mockRestore();
			for (const agent of agents) {
				registry.unregister(agent.id, agent.session);
				await agent.session.dispose();
			}
			await capture.save();
		}
	}, 30_000);
});
