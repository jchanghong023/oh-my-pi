import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { analyzeContextEvidence, compareProjectFiles, parseContextJournalText } from "./jch-context-evidence";
import type { ContextPairResult, SideResult } from "./jch-context-run";
import { scoreSide, summarizePairs, validateScore } from "./jch-context-score";

const model = "opencode-go/free";

const editArgs = { path: "answer.txt", old_string: "initial", new_string: "correct" };
const editResult = { path: "answer.txt", oldText: "initial", newText: "correct" };

function toolRound(
	...calls: Array<{
		name: string;
		id: string;
		error: boolean | null;
		args?: unknown;
		details?: unknown;
	}>
) {
	return [
		{
			type: "message",
			message: {
				role: "assistant",
				provider: "opencode-go",
				model: "free",
				content: calls.map(call => ({ type: "toolCall", name: call.name, id: call.id, arguments: call.args })),
			},
		},
		...calls.flatMap(call =>
			call.error === null
				? []
				: [
						{
							type: "message",
							message: {
								role: "toolResult",
								toolName: call.name,
								toolCallId: call.id,
								isError: call.error,
								details: call.details,
							},
						},
					],
		),
	];
}

function evidence(
	calls: Array<boolean | null> = [],
	requestBytes?: number,
	rounds: unknown[] = [],
	input: unknown = { type: "message", message: { role: "user", content: "task" } },
) {
	const records = [
		{ type: "session", id: "session" },
		{ type: "model_change", model },
		input,
		...calls.flatMap((error, i) =>
			toolRound({ name: "edit", id: `tool-${i}`, error, args: editArgs, details: editResult }),
		),
		...rounds,
		{
			type: "message",
			message: {
				role: "assistant",
				provider: "opencode-go",
				model: "free",
				content: [{ type: "text", text: "done" }],
				usage: { input: 0, output: 10 },
			},
		},
	];
	return analyzeContextEvidence(parseContextJournalText(records.map(record => JSON.stringify(record)).join("\n")), {
		task: "task",
		requestedModel: model,
		expectedSessionId: "session",
		elapsedMs: 10,
		exitCode: 0,
		fileChanges: [],
		...(requestBytes === undefined ? {} : { requestBytes }),
	});
}

async function withProject(files: Record<string, string>, body: (project: string) => Promise<void>) {
	const project = await fs.mkdtemp(path.join(os.tmpdir(), "omp-context-score-test-"));
	try {
		for (const [name, text] of Object.entries(files)) {
			const file = path.join(project, name);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, text);
		}
		await body(project);
	} finally {
		await fs.rm(project, { recursive: true, force: true });
	}
}

const trustedTest = `import { expect, test } from 'bun:test';
test('uses original checks', async () => {
	expect(await Bun.file('answer.txt').text()).toBe('correct');
	expect(await Bun.file('helper.txt').text()).toBe('trusted');
	expect(process.env.OMP_OFFLINE).toBe('1');
});
`;

const initial = { "answer.txt": "initial", "checks/answer.test.ts": trustedTest, "helper.txt": "trusted" };
const scoring = { tool: "edit", expected: { "answer.txt": "correct" }, tests: ["checks/answer.test.ts"] };

function pair(
	baseline: SideResult | null,
	candidate: SideResult | null,
	status: ContextPairResult["status"] = "ready",
): ContextPairResult {
	const side = {
		promptChars: 0,
		instructionCount: null,
		instructionAtStart: null,
		instructionInFile: null,
		tools: [],
		projectRules: [],
		skillsLoaded: false,
		failures: [],
	};
	return {
		mode: "variant",
		model,
		directory: "temporary",
		status,
		requiresUserDecision: status !== "ready",
		preflight: {
			ok: true,
			failures: [],
			baseline: { ...side, label: "baseline" },
			candidate: { ...side, label: "candidate" },
			parserSelfTest: { ok: true, failures: [] },
		},
		baseline,
		candidate,
		phases: [],
		notes: [],
	};
}

describe("jch-context independent score", () => {
	test("rejects missing, non-test, escaping, duplicate and target test paths", () => {
		for (const score of [
			{ tests: ["answer.txt"] },
			{ tests: ["unknown.test.ts"] },
			{ tests: ["../answer.test.ts"] },
			{ tests: ["checks/answer.test.ts", "checks\\answer.test.ts"] },
			{ tests: ["checks/answer.test.ts"], expected: { "checks/answer.test.ts": "change" } },
			{ targets: ["C:\\outside.txt"] },
		])
			expect(() => validateScore(score, initial)).toThrow();
		expect(() => validateScore(scoring, initial)).not.toThrow();
	});

	test("runs only the trusted initial test and dependency in isolation; reports changes and bypass separately", async () => {
		await withProject(
			{
				...initial,
				"answer.txt": "correct",
				"checks/answer.test.ts": "throw new Error('untrusted')",
				"helper.txt": "untrusted",
				"added.test.ts": "throw new Error('untrusted')",
				".env": "OMP_OFFLINE=0",
			},
			async project => {
				const score = await scoreSide(scoring, initial, project, evidence([], 42));
				expect(score).toMatchObject({
					tool: { calls: 0, firstSuccess: false, success: false, errors: 0, retries: 0, bypassed: true },
					expected: { "answer.txt": true },
					tests: { status: "passed", exitCode: 0 },
					functional: true,
					fidelity: false,
					protectedChanges: [".env", "added.test.ts", "checks/answer.test.ts", "helper.txt"],
					fullyMet: false,
					requestBytes: 42,
				});
			},
		);
	});

	test("uses the original assertions even if the session attempts to replace them with a pass", async () => {
		await withProject(
			{ ...initial, "checks/answer.test.ts": trustedTest.replace("'correct'", "'initial'") },
			async project => {
				const score = await scoreSide(scoring, initial, project, evidence([true, false]));
				expect(score).toMatchObject({
					tool: {
						calls: 2,
						firstSuccess: false,
						firstSuccessAt: null,
						success: false,
						errors: 1,
						retries: 1,
						bypassed: null,
					},
					tests: { status: "failed" },
					functional: false,
					fidelity: false,
					fullyMet: false,
					requestBytes: null,
				});
			},
		);
	});

	test("does not count a successful test process with only skipped tests as a pass", async () => {
		const files = {
			...initial,
			"checks/answer.test.ts": "import { test } from 'bun:test'; test.skip('skipped', () => {});",
		};
		await withProject({ ...files, "answer.txt": "correct" }, async project => {
			const score = await scoreSide(
				{ tests: scoring.tests, targets: ["answer.txt"] },
				files,
				project,
				evidence([false]),
			);
			expect(score).toMatchObject({
				tests: { status: "blocked", exitCode: null },
				functional: null,
				fullyMet: null,
				gaps: ["Bun 未记录执行任何原测试", "未记录首轮实际请求字节数"],
			});
		});
	});

	test("explicitly enabled source fixtures run the original tests on the final target", async () => {
		const files = {
			"app.ts": "export default 1;",
			"app.test.ts":
				"import n from './app'; import {test,expect} from 'bun:test'; test('total',()=>expect(n).toBe(2));",
		};
		await withProject({ ...files, "app.ts": "export default 2;" }, async project => {
			const score = await scoreSide(
				{ targets: ["app.ts"], tests: ["app.test.ts"], testSource: true },
				files,
				project,
				evidence(),
			);
			expect(score.tests?.status).toBe("passed");
			expect(score.fullyMet).toBe(true);
		});
	});
	test("does not treat missing tool results or unisolated executable targets as passed", async () => {
		const files = { ...initial, "target.ts": "export default 0" };
		await withProject({ ...files, "target.ts": "throw new Error('session program')" }, async project => {
			const score = await scoreSide(
				{ tool: "edit", targets: ["target.ts"], tests: scoring.tests },
				files,
				project,
				evidence([null]),
			);
			expect(score).toMatchObject({
				tool: { firstSuccess: null, firstSuccessAt: null, errors: null, retries: null, bypassed: null },
				tests: { status: "blocked", exitCode: null },
				functional: null,
				fidelity: true,
				fullyMet: null,
			});
		});
	});

	test("credits an applied target edit but not unrelated edits or overwritten intermediate content", async () => {
		await withProject({ ...initial, "answer.txt": "correct" }, async project => {
			const input = { tool: "edit", expected: { "answer.txt": "correct" } };
			for (const replacement of [
				{ name: "write", args: { path: "answer.txt", content: "correct" } },
				{ name: "bash", args: { command: "printf correct > answer.txt" } },
			]) {
				const later = toolRound({ ...replacement, id: "replacement", error: false });
				const score = await scoreSide(
					input,
					initial,
					project,
					evidence([], 42, [
						...toolRound({
							name: "edit",
							id: "intermediate",
							args: editArgs,
							error: false,
							details: { ...editResult, newText: "partial" },
						}),
						...later,
					]),
				);
				expect(score).toMatchObject({
					functional: true,
					tool: { calls: 1, firstSuccess: false, success: false, bypassed: true },
					fullyMet: false,
				});
				const uncertain = await scoreSide(
					input,
					initial,
					project,
					evidence([], 42, [
						...toolRound({ name: "edit", id: "old-evidence", args: editArgs, error: false }),
						...later,
					]),
				);
				expect(uncertain.tool).toMatchObject({ firstSuccess: null, success: null, bypassed: null });
				expect(uncertain.fullyMet).toBeNull();
			}
			const verified = await scoreSide(input, initial, project, evidence([true, false], 42));
			expect(verified.tool).toMatchObject({ firstSuccess: false, firstSuccessAt: 2, success: true, retries: 1 });
			expect(verified.fullyMet).toBe(true);
			const alias = await scoreSide(
				input,
				initial,
				project,
				evidence(
					[],
					42,
					toolRound({
						name: "apply_patch",
						id: "wire-alias",
						error: false,
						args: "*** Begin Patch\n*** Update File: answer.txt\n@@\n-initial\n+correct\n*** End Patch",
						details: editResult,
					}),
				),
			);
			expect(alias.tool).toMatchObject({ calls: 1, firstSuccess: true, success: true });
			for (const [name, args, details, expected] of [
				[
					"write",
					{ path: "answer.txt", content: "correct" },
					{ resolvedPath: "answer.txt", filePreview: { content: "correct", truncated: false } },
					false,
				],
				["write", { path: "answer.txt", content: "correct" }, undefined, null],
				["write", { path: "helper.txt", content: "trusted" }, undefined, true],
				["bash", { command: "run-project-task" }, undefined, null],
			] as const) {
				const score = await scoreSide(
					input,
					initial,
					project,
					evidence([false], 42, toolRound({ name, id: "later", args, details, error: false })),
				);
				expect(score.tool?.success).toBe(expected);
			}
			const unrelated = await scoreSide(
				input,
				initial,
				project,
				evidence(
					[],
					42,
					toolRound({
						name: "edit",
						id: "wrong-target",
						error: false,
						args: { ...editArgs, path: "helper.txt" },
						details: { ...editResult, path: "helper.txt" },
					}),
				),
			);
			expect(unrelated.tool).toMatchObject({ firstSuccess: false, success: false, bypassed: true });
		});
	});

	test("read-only scoring distinguishes two files from a retry", async () => {
		const files = { "a.txt": "A", "b.txt": "B" };
		await withProject(files, async project => {
			const call = (path: string, id: string, error: boolean) =>
				toolRound({ name: "read", args: { path }, id, error });
			const input = { tool: "read", targets: [] };
			const different = [...call("a.txt", "1", true), ...call("b.txt", "2", false)];
			const first = await scoreSide(input, files, project, evidence([], 42, different));
			expect(first.tool).toMatchObject({ success: false, retries: 0 });
			const retried = await scoreSide(
				input,
				files,
				project,
				evidence([], 42, [...different, ...call("a.txt", "3", false)]),
			);
			expect(retried.tool).toMatchObject({ success: true, retries: 1 });
		});
	});

	test("counts a repeat only after a recorded failure of the same operation", async () => {
		await withProject({ ...initial, "answer.txt": "correct" }, async project => {
			const attempt = { name: "edit", args: editArgs, details: editResult };
			const session = evidence([], 42, [
				...toolRound(
					{ ...attempt, id: "failed", error: true },
					{ ...attempt, id: "parallel-failed", error: true, args: { ...editArgs, new_string: "other" } },
					{ ...attempt, id: "parallel-succeeded", error: false, args: { ...editArgs, new_string: "other" } },
				),
				...toolRound({ ...attempt, id: "other-file", error: false, args: { ...editArgs, path: "helper.txt" } }),
				...toolRound({ ...attempt, id: "retry", error: false }),
				...toolRound({ ...attempt, id: "repeat-after-success", error: false }),
			]);
			expect(session.retries).toEqual([{ kind: "tool-retry", detail: "edit #5" }]);
			const input = { tool: "edit", expected: { "answer.txt": "correct" } };
			const score = await scoreSide(input, initial, project, session);
			expect(score.tool).toMatchObject({ calls: 6, errors: 2, retries: 1 });
			const legacy = evidence([], 42, [
				...toolRound({ name: "edit", id: "old-error", error: true }),
				...toolRound({ name: "edit", id: "old-success", error: false }),
			]);
			expect(legacy.toolCalls).toMatchObject([
				{ name: "edit", error: true },
				{ name: "edit", error: false },
			]);
			expect(legacy.retries).toEqual([]);
			expect((await scoreSide(input, initial, project, legacy)).tool).toMatchObject({
				retries: null,
				success: null,
			});
		});
	});

	test("matches the original manual skill request, not the expanded body or a later user message", () => {
		const input = {
			type: "custom_message",
			customType: "skill-prompt",
			attribution: "user",
			content: "expanded prompt with no matching request",
			details: { name: "example", args: "task" },
		};
		expect(evidence([], undefined, [], input).input.taskMatched).toBe(true);
		expect(
			evidence([], undefined, [{ type: "message", message: { role: "user", content: "task" } }], {
				...input,
				content: "expanded body mentioning task",
				details: { name: "example", prompt: "/skill:example different request" },
			}).input.taskMatched,
		).toBe(false);
	});

	test("does not copy a target directory as if the file were deleted", async () => {
		const files = {
			"answer.txt": "initial",
			"answer.test.ts":
				"import {test,expect} from 'bun:test'; test('deleted',async()=>expect(await Bun.file('answer.txt').exists()).toBe(false));",
		};
		const input = { tool: "edit", targets: ["answer.txt"], tests: ["answer.test.ts"] };
		const session = evidence(
			[],
			42,
			toolRound({
				name: "edit",
				id: "delete",
				error: false,
				args: { path: "answer.txt", edits: [{ op: "delete" }] },
				details: { path: "answer.txt", op: "delete", oldText: "initial" },
			}),
		);
		await withProject({ "answer.test.ts": files["answer.test.ts"] }, async project => {
			expect(await scoreSide(input, files, project, session)).toMatchObject({
				tests: { status: "passed" },
				tool: { success: true },
				fullyMet: true,
			});
			await fs.mkdir(path.join(project, "answer.txt"));
			expect(await compareProjectFiles(project, files)).toEqual([
				{ path: "answer.txt", status: "modified", bytes: null },
			]);
			expect(await scoreSide(input, files, project, session)).toMatchObject({
				tests: { status: "blocked" },
				tool: { success: null },
				fidelity: false,
				fullyMet: false,
			});
		});
	});

	test("aggregates paired observations only, excludes incomplete or mismatched pairs, and keeps unknown metrics unknown", async () => {
		await withProject({ "answer.txt": "correct" }, async project => {
			const input = { tool: "edit", expected: { "answer.txt": "correct" } };
			const observed = evidence([false], 30);
			const measured = await scoreSide(input, {}, project, observed);
			const bypass = await scoreSide(input, {}, project, evidence());
			const side: SideResult = {
				label: "baseline",
				id: "session",
				command: [],
				project,
				elapsedMs: 10,
				journal: "session.jsonl",
				exitCode: 0,
				evidence: observed,
				score: measured,
				stdoutPath: null,
				stderrPath: null,
			};
			const candidate = { ...side, label: "candidate" as const, elapsedMs: 20 };
			const notMeasured = {
				...observed,
				requestBytes: null,
				usage: { ...observed.usage, output: 1, missingFields: ["output"] },
			};
			const withoutPlan = await scoreSide(undefined, initial, project, observed);
			const emptyPlan = await scoreSide({}, {}, project, observed);
			expect(withoutPlan).toMatchObject({ functional: null, fidelity: null, protectedChanges: [], fullyMet: null });
			expect(
				summarizePairs([pair({ ...side, score: withoutPlan }, { ...candidate, score: emptyPlan })]),
			).toMatchObject({
				validPairs: 1,
				quality: { fidelity: { count: 0 } },
				outcomes: { unavailable: 1, improved: 0, tied: 0, regressed: 0 },
				metrics: { elapsedMs: { delta: { count: 1 } } },
			});
			const routed = (actual: string) => ({
				...side,
				evidence: { ...observed, model: { ...observed.model, actual: [`opencode-go/${actual}`] } },
			});
			expect(
				summarizePairs([pair(routed("beam"), routed("beam")), pair(routed("beam"), routed("other"))]).validPairs,
			).toBe(1);
			const summary = summarizePairs([
				pair({ ...side, score: bypass }, candidate),
				pair(side, { ...candidate, elapsedMs: 6, evidence: notMeasured, score: bypass }),
				pair(side, {
					...candidate,
					evidence: { ...observed, model: { ...observed.model, actual: ["other/model"] } },
				}),
				pair(side, { ...candidate, evidence: { ...observed, gaps: ["第 5 行无法解析"] } }),
				pair(side, null, "partial"),
			]);
			expect(summary).toMatchObject({
				sampleCount: 5,
				validPairs: 2,
				outcomes: { improved: 1, regressed: 1 },
				excluded: [{ index: 2 }, { index: 3 }, { index: 4 }],
				metrics: {
					elapsedMs: { candidate: { mean: 13, median: 13 }, delta: { mean: 3, median: 3 } },
					requestBytes: { candidate: { count: 1, mean: 30, median: 30 }, missingPairs: 1 },
					input: { baseline: { count: 2, mean: 0 } },
					output: { candidate: { count: 1, mean: 10 }, missingPairs: 1 },
					cacheRead: { candidate: { count: 0, mean: null, median: null }, missingPairs: 2 },
				},
			});
		});
	});
});
