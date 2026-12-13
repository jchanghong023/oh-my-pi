/**
 * Stepped spawns: the executor sends each step prompt only after the previous
 * one was delivered (a terminal `yield` or an accepted final message),
 * returns the last step's result, reports each earlier step to the spawner, and
 * records progress `omp --restore` reads.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { readStepProgress } from "@oh-my-pi/pi-coding-agent/task/steps";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	toolEnd,
} from "../helpers/Ucodingagen10";

const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const PROMPTS = ["STEP-ONE", "STEP-TWO", "STEP-THREE"];

interface Child {
	yield(details: { status: "success"; data: unknown; type?: string[] } | { status: "aborted"; error: string }): void;
	say(text: string): void;
}

/** A mock child that answers each prompt through `answer`, recording prompts and step entries. */
function stepSession(answer: (prompt: string, child: Child) => void, tools: string[]) {
	const { emit, subscribe } = sessionEvents();
	const messages: AssistantMessage[] = [];
	const prompts: string[] = [];
	const entries: FileEntry[] = [];
	let calls = 0;
	const child: Child = {
		yield: details => {
			calls += 1;
			emit(toolEnd("yield", `yield-${calls}`, "Result submitted.", details));
		},
		say: text => {
			const message = assistantStop(text);
			messages.push(message);
			emit({ type: "message_end", message } as AgentSessionEvent);
		},
	};
	const session = {
		...childSessionDefaults(tools),
		state: { messages },
		sessionManager: {
			appendSessionInit: () => {},
			appendCustomEntry: (customType: string, data: unknown) => {
				entries.push({ type: "custom", customType, data } as FileEntry);
			},
		},
		subscribe,
		prompt: async (text: string) => {
			prompts.push(text);
			answer(text, child);
			return true;
		},
		getLastAssistantMessage: () => messages.at(-1),
		getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
	};
	mockCreateAgentSession(session as unknown as AgentSession);
	return { prompts, entries };
}

/** Records the step reports the spawner `Main` receives. */
function spawnerInbox() {
	const send = vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: "Main", outcome: "injected" });
	return () => send.mock.calls.map(([message]) => message);
}

function runSteps(id: string, options: Partial<ExecutorOptions>) {
	return runSubprocess(executorOptions(id, { agent, task: PROMPTS[0], steps: PROMPTS, ...options }));
}

describe("runSubprocess stepped spawns", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AsyncJobManager.resetForTests();
		IrcBus.resetGlobalForTests();
	});

	it("sends each step after the previous yield, reports it to the spawner, and returns the last step's result", async () => {
		const harness = stepSession(
			(prompt, child) => child.yield({ status: "success", data: { report: `done ${prompt}` } }),
			["read", "yield"],
		);
		const received = spawnerInbox();

		const result = await runSteps("steps-structured", {
			outputSchema: {},
			parentAgentId: "Main",
		});

		expect(harness.prompts).toEqual(PROMPTS);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("done STEP-THREE");
		expect(result.output).not.toContain("done STEP-ONE");
		// Steps one and two reach the spawner, each with only its own yield; step three is the result.
		const reports = received();
		expect(reports).toMatchObject([
			{ from: "steps-structured", to: "Main", progress: true },
			{ from: "steps-structured", to: "Main", progress: true },
		]);
		expect(reports[0].body).toContain("done STEP-ONE");
		expect(reports[1].body).toContain("done STEP-TWO");
		expect(reports[1].body).not.toContain("done STEP-ONE");
		// Restore reads every prompt as sent: nothing is left to resend.
		expect(readStepProgress(harness.entries)).toEqual({ prompts: PROMPTS, sent: PROMPTS.length });
	});

	it("advances after each valid JSON report and retains only that step's submitted findings", async () => {
		const finding = { [PROMPTS[1]]: "second-step defect", [PROMPTS[2]]: "last-step defect" };
		const harness = stepSession(
			(prompt, child) => {
				const item = finding[prompt];
				if (item) child.yield({ status: "success", type: ["findings"], data: item });
				child.say(JSON.stringify({ report: prompt }));
			},
			["read", "yield"],
		);
		const received = spawnerInbox();

		const result = await runSteps("steps-json", {
			outputSchema: {
				type: "object",
				properties: { report: { type: "string" }, findings: { type: "array", items: { type: "string" } } },
				required: ["report"],
				additionalProperties: false,
			},
			outputSchemaMode: "strict",
			parentAgentId: "Main",
		});

		expect(harness.prompts).toEqual(PROMPTS);
		expect(received().map(report => report.body)).toEqual([
			expect.stringContaining(PROMPTS[0]),
			expect.stringContaining(finding[PROMPTS[1]]),
		]);
		expect(result).toMatchObject({
			exitCode: 0,
			structuredOutput: { status: "valid", data: { report: PROMPTS[2], findings: [finding[PROMPTS[2]]] } },
		});
		expect(JSON.parse(result.output)).toEqual({ report: PROMPTS[2], findings: [finding[PROMPTS[2]]] });
	});

	it("ends the chain on a failed step yield", async () => {
		const harness = stepSession(
			(_prompt, child) => child.yield({ status: "aborted", error: "blocked: schema file missing" }),
			["read", "yield"],
		);

		const result = await runSteps("steps-failed-yield", {
			outputSchema: {},
		});

		expect(harness.prompts).toEqual([PROMPTS[0]]);
		expect(`${result.output}\n${result.stderr}\n${result.error ?? ""}`).toContain("blocked: schema file missing");
		expect(readStepProgress(harness.entries)?.sent).toBe(1);
	});

	it("without yield, sends the next step after each final message and reports it to the spawner", async () => {
		const harness = stepSession((prompt, child) => child.say(`report ${prompt}`), ["read"]);
		const received = spawnerInbox();

		const result = await runSteps("steps-unstructured", {
			parentAgentId: "Main",
		});

		expect(harness.prompts).toEqual(PROMPTS);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("report STEP-THREE");
		expect(received().map(report => report.body)).toEqual([
			expect.stringContaining("report STEP-ONE"),
			expect.stringContaining("report STEP-TWO"),
		]);
	});
});
