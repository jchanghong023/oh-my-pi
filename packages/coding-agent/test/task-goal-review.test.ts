import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { AuthStorage } from "../src/session/auth-storage";
import type { SessionEntry } from "../src/session/session-entries";
import type { SideRequestOptions } from "../src/session/side-request";
import type { TaskGoalState } from "../src/session/task-goal";
import { reviewTaskGoal } from "../src/session/task-goal-review";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const AT = "2026-01-01T00:00:00.000Z";

interface CapturedRequest {
	model: Model;
	context: Context;
}

let tempDir = "";
let authStorage: AuthStorage;
let settings: Settings;
let modelRegistry: ModelRegistry;

type SettingsPatch = NonNullable<Parameters<typeof Settings.isolated>[0]>;

function configure(patch: SettingsPatch = {}): void {
	settings = Settings.isolated({
		modelRoles: { smol: "anthropic/claude-opus-4-5" },
		...patch,
	});
	modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { settings });
}

function sideRequestOptions(): SideRequestOptions {
	return { settings, modelRegistry, sessionId: () => "session-under-test" };
}

function messageEntry(id: string, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId: null, timestamp: AT, message };
}

function goalEntry(id: string): SessionEntry {
	return { type: "custom", id, parentId: null, timestamp: AT, customType: "task-goal", data: { op: "set" } };
}

function compactionEntry(id: string): SessionEntry {
	return {
		type: "compaction",
		id,
		parentId: null,
		timestamp: AT,
		summary: "SUMMARY_ONLY: the goal is done, all checks pass.",
		firstKeptEntryId: "assistant-final",
		tokensBefore: 120_000,
	};
}

function usageEntry(id: string, reply: string): SessionEntry {
	const { usage } = createAssistantMessage("");
	return {
		type: "model_usage",
		id,
		parentId: null,
		timestamp: AT,
		purpose: "task-goal-review",
		role: "smol",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage,
		stopReason: "stop",
		completion: { reply },
	};
}

function assistantToolCall(
	callId: string,
	name: string,
	args: Record<string, unknown>,
	intent: string,
): AssistantMessage {
	return {
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: callId, name, arguments: args, intent }],
	};
}

function toolResult(callId: string, toolName: string, text: string): AgentMessage {
	return {
		role: "toolResult" as const,
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	};
}

interface Fixture {
	branch: SessionEntry[];
	state: TaskGoalState;
	finalReply: string;
	objective: string;
}

function fixture(overrides?: { objective?: string; finalReply?: string }): Fixture {
	const objective =
		overrides?.objective ?? "Ship the migration report.\nAcceptance:\n1. report.md exists\n2. tests pass";
	const finalReply = overrides?.finalReply ?? `FINAL_REPLY: ${"all checks are green. ".repeat(400)}`;
	const branch: SessionEntry[] = [
		goalEntry("goal-v1"),
		messageEntry("goal-user", {
			role: "user",
			content: [{ type: "text", text: objective }],
			timestamp: Date.now(),
		}),
		messageEntry(
			"read-call",
			assistantToolCall("call-1", "read", { path: "src/migration.ts" }, "read the migration"),
		),
		messageEntry("read-result", toolResult("call-1", "read", "EVIDENCE_PRE_COMPACTION report body")),
		messageEntry("catalyst", {
			role: "user",
			content: [{ type: "text", text: "PRIOR_CATALYST: keep going" }],
			timestamp: Date.now(),
		}),
		compactionEntry("compaction-1"),
		messageEntry("write-call", assistantToolCall("call-2", "write", { path: "report.md" }, "write the report")),
		messageEntry("write-result", toolResult("call-2", "write", "EVIDENCE_POST_COMPACTION wrote report.md")),
		usageEntry("prior-review", 'PRIOR_VERDICT: {"kind":"pass"}'),
		messageEntry("assistant-final", { ...createAssistantMessage(finalReply), timestamp: Date.now() }),
	];
	const state: TaskGoalState = { version: "goal-v1", objective, phase: "checking" };
	return { branch, state, finalReply, objective };
}

function promptText(context: Context): string {
	const user = context.messages[0];
	if (!user) return "";
	if (typeof user.content === "string") return user.content;
	return user.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

function capture(reply: AssistantMessage): CapturedRequest[] {
	const captured: CapturedRequest[] = [];
	spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(async (model, context) => {
		captured.push({ model, context });
		return reply;
	});
	return captured;
}

beforeEach(async () => {
	tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-task-goal-review-"));
	authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	configure();
});

afterEach(async () => {
	vi.restoreAllMocks();
	authStorage.close();
	await fs.promises.rm(tempDir, { recursive: true, force: true });
});

describe("reviewTaskGoal", () => {
	it("sends one tool-less smol request with the full goal, final reply, and pre-compaction evidence", async () => {
		const { branch, state, finalReply, objective } = fixture();
		const captured = capture(createAssistantMessage('{"kind":"pass"}'));

		const verdict = await reviewTaskGoal(sideRequestOptions(), branch, state, new AbortController().signal);

		expect(verdict).toEqual({ kind: "pass" });
		expect(captured).toHaveLength(1);
		const request = captured[0]!;
		expect(request.model.provider).toBe("anthropic");
		expect(request.model.id).toContain("claude");
		expect(request.context.tools).toBeUndefined();
		expect(request.context.systemPrompt?.[0]).toContain("One JSON object only");
		const prompt = promptText(request.context);
		expect(prompt).toContain(objective);
		expect(prompt).toContain(finalReply);
		expect(prompt).toContain("EVIDENCE_PRE_COMPACTION");
		expect(prompt).toContain("EVIDENCE_POST_COMPACTION");
		expect(prompt).not.toContain("SUMMARY_ONLY");
		expect(prompt).not.toContain("PRIOR_CATALYST");
		expect(prompt).not.toContain("PRIOR_VERDICT");
	});

	it("keeps the objective and final reply byte-exact through markup and trailing whitespace", async () => {
		const objective = "Ship <report> & keep `code` raw.\n\nAcceptance:\n- trailing spaces  ";
		const finalReply = 'Result:\n\n**bold** <tag attr="x"> & `code`\n\n  trailing  \n\n';
		const { branch, state } = fixture({ objective, finalReply });
		const captured = capture(createAssistantMessage('{"kind":"pass"}'));

		await reviewTaskGoal(sideRequestOptions(), branch, state, new AbortController().signal);

		const prompt = promptText(captured[0]!.context);
		expect(prompt).toContain(`<objective>\n${objective}\n</objective>`);
		expect(prompt).toContain(`<final-reply>\n${finalReply}</final-reply>`);
	});

	it.each([
		["pass", '{"kind":"pass"}', { kind: "pass" }],
		["authorization", '{"kind":"authorization"}', { kind: "authorization" }],
		[
			"continue with a trimmed message",
			'{"kind":"continue","message":"  Add the missing tests.  "}',
			{ kind: "continue", message: "Add the missing tests." },
		],
		["a fenced answer", '```json\n{"kind":"pass"}\n```', undefined],
		["prose around the object", 'Here: {"kind":"pass"}', undefined],
		["an array", '[{"kind":"pass"}]', undefined],
		["an unknown kind", '{"kind":"done"}', undefined],
		["a blank continue message", '{"kind":"continue","message":"   "}', undefined],
		["a non-string continue message", '{"kind":"continue","message":1}', undefined],
	] as const)("parses %s strictly", async (_label, reply, expected) => {
		const { branch, state } = fixture();
		capture(createAssistantMessage(reply));
		const verdict = await reviewTaskGoal(sideRequestOptions(), branch, state, new AbortController().signal);
		expect(verdict).toEqual(expected);
	});

	it("returns no verdict when no model can answer", async () => {
		configure({
			modelRoles: { smol: "no-such-provider/no-such-model" },
			retry: { fallbackChains: { smol: [] } },
		});
		const { branch, state } = fixture();
		const captured = capture(createAssistantMessage('{"kind":"pass"}'));

		const verdict = await reviewTaskGoal(sideRequestOptions(), branch, state, new AbortController().signal);

		expect(verdict).toBeUndefined();
		expect(captured).toHaveLength(0);
	});

	it("returns no verdict when the model call throws", async () => {
		const { branch, state } = fixture();
		spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(async () => {
			throw new Error("connection reset");
		});

		const verdict = await reviewTaskGoal(sideRequestOptions(), branch, state, new AbortController().signal);

		expect(verdict).toBeUndefined();
	});

	it("tries one smol candidate even when that candidate replies with an error", async () => {
		configure({
			modelRoles: { smol: "anthropic/claude-opus-4-5" },
			retry: { fallbackChains: { smol: ["anthropic/claude-haiku-4-5"] } },
		});
		const { branch, state } = fixture();
		const captured = capture({
			...createAssistantMessage(""),
			stopReason: "error",
			errorMessage: "refused",
		});

		const verdict = await reviewTaskGoal(sideRequestOptions(), branch, state, new AbortController().signal);

		expect(verdict).toBeUndefined();
		expect(captured).toHaveLength(1);
	});

	it("returns no verdict when the caller aborts before dispatch", async () => {
		const { branch, state } = fixture();
		const captured = capture(createAssistantMessage('{"kind":"pass"}'));
		const controller = new AbortController();
		controller.abort();

		const verdict = await reviewTaskGoal(sideRequestOptions(), branch, state, controller.signal);

		expect(verdict).toBeUndefined();
		expect(captured).toHaveLength(0);
	});

	it("returns no verdict when the branch has no final assistant reply", async () => {
		const { branch, state } = fixture();
		const withoutReply = branch.filter(entry => entry.id !== "assistant-final");
		const captured = capture(createAssistantMessage('{"kind":"pass"}'));

		const verdict = await reviewTaskGoal(sideRequestOptions(), withoutReply, state, new AbortController().signal);

		expect(verdict).toBeUndefined();
		expect(captured).toHaveLength(0);
	});

	it("redacts credentials in the evidence before it is sent", async () => {
		const { branch, state } = fixture();
		const token = `ghp_${"Ab3xY9".repeat(6)}`;
		const result = branch.find(entry => entry.id === "read-result");
		if (result?.type !== "message") throw new Error("missing read result");
		result.message = toolResult("call-1", "read", `EVIDENCE_PRE_COMPACTION ${token}\n${"y".repeat(30_000)}`);
		const captured = capture(createAssistantMessage('{"kind":"pass"}'));

		await reviewTaskGoal(sideRequestOptions(), branch, state, new AbortController().signal);

		const prompt = promptText(captured[0]!.context);
		expect(prompt).not.toContain(token);
		expect(prompt).toContain("[Credential redacted]");
	});
});
