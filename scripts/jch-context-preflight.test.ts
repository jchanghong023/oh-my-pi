import { expect, test } from "bun:test";
import * as path from "node:path";
import {
	type ContextRunInput,
	evaluatePreflight,
	normalizeContextInput,
	type PreflightSideObservation,
} from "./jch-context-preflight";

const model = "opencode-go/free";
const task = "Inspect the local fixture.";
const instruction = "Use the narrow path filter.";
const piTools = ["bash", "edit", "eval", "grep", "read", "task", "todo", "wait", "write"];
const parser = { ok: true, failures: [] };

function observation(label: PreflightSideObservation["label"], pi: boolean, bodies: Record<string, string> = {}) {
	const tools = pi ? [...piTools] : [...piTools, "ask"];
	const skills = pi ? "" : "\n\n<skills>\n- jch-fushu: Review task evidence.\n</skills>";
	const base = pi ? "You are a coding assistant in OMP." : "You are omp's trusted coding assistant.";
	return {
		label,
		projectRoot: path.resolve("context-fixture", label, "home", "project"),
		prompt: `${base}${skills}\n\n<project-context>\n<workstation>\n- Model: ${model}\n</workstation>\n</project-context>`,
		tools,
		toolsText: tools.map(tool => `# Tool: ${tool}\n\n${bodies[tool] ?? "Definition."}\n\n{}`).join("\n\n"),
	};
}

function toolVariant(): ContextRunInput {
	return {
		task,
		pi: true,
		mode: "variant",
		variable: {
			name: "grep hint",
			text: instruction,
			tool: "grep",
			related: [{ tool: "read", baseline: "original reference", candidate: "updated reference" }],
			baseline: { expect: { count: 0, atStart: false } },
			candidate: {
				source: { "jch-context-preflight.test.ts": instruction },
				expect: { count: 1, atStart: true },
			},
		},
	};
}

function toolObservations() {
	return [
		observation("baseline", true, { grep: "Search the project.", read: "See original reference." }),
		observation("candidate", true, {
			grep: `${instruction}\nSearch the project.`,
			read: "See updated reference.",
		}),
	] as const;
}

test("PI may apply to both sides, or only to the mode comparison candidate", async () => {
	const ordinary = await normalizeContextInput({ task }, import.meta.dir);
	expect([ordinary.mode, ordinary.baseline.pi, ordinary.candidate.pi]).toEqual(["version", false, false]);
	const pi = await normalizeContextInput({ task, pi: true }, import.meta.dir);
	expect([pi.mode, pi.baseline.pi, pi.candidate.pi]).toEqual(["version", true, true]);
	const mixed = await normalizeContextInput({ task, mode: "mode", files: { "seed.txt": "initial" } }, import.meta.dir);
	expect([mixed.mode, mixed.baseline.pi, mixed.candidate.pi]).toEqual(["mode", false, true]);
	expect(mixed.candidate.files).toEqual(mixed.baseline.files);
	await expect(normalizeContextInput({ task, mode: "mode", pi: true }, import.meta.dir)).rejects.toThrow(
		"普通模式对 PI",
	);
	await expect(normalizeContextInput({ ...toolVariant(), pi: false, mode: "mode" }, import.meta.dir)).rejects.toThrow(
		"不接受 variable",
	);
});

test("version PI checks each target tool without imposing equal definitions or accepting overlays", async () => {
	const input: ContextRunInput = {
		task,
		pi: true,
		files: { "seed.txt": "initial" },
		target: {
			tool: "grep",
			text: instruction,
			baseline: { count: 0, atStart: false },
			candidate: { count: 1, atStart: true },
		},
	};
	const normalized = await normalizeContextInput(input, import.meta.dir);
	expect(normalized.baseline.source).toEqual([]);
	expect(normalized.candidate.source).toEqual([]);
	expect(normalized.baseline.files).toEqual(normalized.candidate.files);
	const [baseline, candidate] = toolObservations();
	const pass = evaluatePreflight(normalized, baseline, candidate, parser);
	expect(pass.ok).toBe(true);
	expect(pass.comparison).toBeUndefined();
	expect(pass.baseline.instructionCount).toBe(0);
	expect(pass.candidate.instructionCount).toBe(1);
	expect(pass.candidate.instructionAtStart).toBe(true);
	for (const [toolsText, message] of [
		[candidate.toolsText.replace(instruction, ""), "出现 0 次"],
		[candidate.toolsText.replace(instruction, `${instruction}\n${instruction}`), "出现 2 次"],
		[
			candidate.toolsText.replace(`${instruction}\nSearch the project.`, `Search the project.\n${instruction}`),
			"不在工具 grep 的开头",
		],
		[
			candidate.toolsText.replace(instruction, "").replace("See updated", `${instruction} See updated`),
			"出现在指定工具 grep 之外",
		],
		[candidate.toolsText.replace("# Tool: grep", "# Tool: other"), "工具 grep 未启用或没有唯一"],
	] as const) {
		const fail = evaluatePreflight(normalized, baseline, { ...candidate, toolsText }, parser);
		expect(fail.ok).toBe(false);
		expect(fail.failures.join("\n")).toContain(message);
	}
	await expect(normalizeContextInput({ ...input, pi: false }, import.meta.dir)).rejects.toThrow("仅用于");
	await expect(normalizeContextInput({ ...input, variable: toolVariant().variable }, import.meta.dir)).rejects.toThrow(
		"不接受 variable",
	);
	const withFiles = { ...input, candidate: { files: { "seed.txt": "changed" } } };
	await expect(normalizeContextInput(withFiles, import.meta.dir)).rejects.toThrow("不接受源码或单侧项目覆盖");
	const withSource = {
		...input,
		target: { ...input.target!, candidate: { ...input.target!.candidate, source: { "grep.md": instruction } } },
	};
	await expect(normalizeContextInput(withSource, import.meta.dir)).rejects.toThrow("不接受覆盖");
});

test("mixed-mode preflight checks each rendered mode without requiring prompt or tool equality", async () => {
	const normalized = await normalizeContextInput({ task, mode: "mode" }, import.meta.dir);
	const baseline = observation("baseline", false);
	const candidate = observation("candidate", true);
	for (const side of [baseline, candidate])
		side.prompt = `<critical>\nShared user rule.\n</critical>\n\n${side.prompt}`;
	const pass = evaluatePreflight(normalized, baseline, candidate, parser);
	expect(pass.ok).toBe(true);
	expect(pass.comparison).toBeUndefined();
	expect(pass.baseline.skillsLoaded).toBe(true);
	expect(pass.candidate.skillsLoaded).toBe(false);
	expect(pass.candidate.model).toBe(model);

	const fail = evaluatePreflight(
		normalized,
		{ ...baseline, prompt: baseline.prompt.replace("- jch-fushu:", "- other:") },
		{
			...candidate,
			prompt: baseline.prompt.replace(`- Model: ${model}\n`, ""),
			tools: candidate.tools.filter(tool => tool !== "grep").concat("ask"),
		},
		parser,
	);
	expect(fail.ok).toBe(false);
	expect(fail.failures).toEqual([
		"baseline：技能目录未加载：缺少 jch-fushu",
		"candidate：渲染提示缺少模型标识",
		"candidate：PI 不应加载自动技能目录",
		"candidate：PI 九工具不符：缺少 grep；额外 ask",
		"candidate：PI的基础提示不符",
	]);
	const mismatched = evaluatePreflight(
		normalized,
		baseline,
		{ ...candidate, prompt: candidate.prompt.replace(model, "opencode-go/other") },
		parser,
	);
	expect(mismatched.failures[0]).toContain("两侧渲染模型不同");
});

test("target and one exact related change are allowed without ignoring either tool's remaining text", async () => {
	const normalized = await normalizeContextInput(toolVariant(), import.meta.dir);
	const [baseline, candidate] = toolObservations();
	const pass = evaluatePreflight(normalized, baseline, candidate, parser);
	expect(pass.ok).toBe(true);
	expect(pass.candidate.instructionCount).toBe(1);
	expect(pass.candidate.instructionAtStart).toBe(true);
	expect(pass.comparison?.toolDefinitionsEqual).toBe(true);

	for (const changed of [
		candidate.toolsText.replace("Search the project.", "Search all projects."),
		candidate.toolsText.replace("See updated reference.", "Prefer updated reference."),
		candidate.toolsText.replace("See updated reference.", "See updated reference.  "),
	]) {
		const fail = evaluatePreflight(normalized, baseline, { ...candidate, toolsText: changed }, parser);
		expect(fail.comparison?.toolDefinitionsEqual).toBe(false);
		expect(fail.failures.join("\n")).toContain("两侧工具定义仍不同");
	}
});

test("an instruction appended to a tool description preserves the schema separator and any original line ending", async () => {
	const input = toolVariant();
	input.variable!.candidate.expect = { count: 1, atStart: false };
	const normalized = await normalizeContextInput(input, import.meta.dir);
	for (const [original, appended] of [
		["Search the project.", `Search the project.\n${instruction}`],
		["Search the project.\n", `Search the project.\n${instruction}`],
		["Search the project.\n", `Search the project.\n${instruction}\n`],
	] as const) {
		const baseline = observation("baseline", true, { grep: original, read: "See original reference." });
		const candidate = observation("candidate", true, { grep: appended, read: "See updated reference." });
		expect(evaluatePreflight(normalized, baseline, candidate, parser).ok).toBe(true);
		for (const toolsText of [
			candidate.toolsText.replace("Search the", "Search all"),
			candidate.toolsText.replace(`${appended}\n\n{}`, `${appended}\n\n{"type":"object"}`),
		]) {
			const polluted = { ...candidate, toolsText };
			expect(evaluatePreflight(normalized, baseline, polluted, parser).comparison?.toolDefinitionsEqual).toBe(false);
		}
	}
});

test("variant comparisons reject different business fixtures even when the rendered prompts cannot expose them", async () => {
	const input = { ...toolVariant(), files: { "experiment.txt": "common" } };
	input.variable!.candidate.files = { "experiment.txt": "candidate" };
	await expect(normalizeContextInput(input, import.meta.dir)).rejects.toThrow(
		"两侧初始业务文件必须一致：experiment.txt",
	);
	input.variable!.candidate.files = { "experiment.txt": "common" };
	const normalized = await normalizeContextInput(input, import.meta.dir);
	expect(normalized.candidate.files).toEqual(normalized.baseline.files);
	const [baseline, candidate] = toolObservations();
	expect(evaluatePreflight(normalized, baseline, candidate, parser).ok).toBe(true);
	input.variable!.candidate.files = { "AGENTS.md": instruction };
	await expect(normalizeContextInput(input, import.meta.dir)).rejects.toThrow(
		"工具内变量不允许两侧项目规则不同：AGENTS.md",
	);
});

test("project-rule variables allow only the target and its line separator, not unrelated content or line-ending changes", async () => {
	const input: ContextRunInput = {
		task,
		mode: "variant",
		files: { "AGENTS.md": "Shared rule.\r\nOther rule.\r\n", "fixture.txt": "same" },
		variable: {
			name: "instruction placement",
			text: instruction,
			baseline: { expect: { count: 0 } },
			candidate: {
				files: { "AGENTS.md": `${instruction}\r\nShared rule.\r\nOther rule.\r\n` },
				expect: { count: 1, inFile: "AGENTS.md" },
			},
		},
	};
	expect((await normalizeContextInput(input, import.meta.dir)).variable?.changedProjectFiles).toEqual(["AGENTS.md"]);
	for (const changed of [
		`${instruction}\r\nChanged rule.\r\nOther rule.\r\n`,
		`${instruction}\nShared rule.\nOther rule.\n`,
	]) {
		input.variable!.candidate.files = { "AGENTS.md": changed };
		await expect(normalizeContextInput(input, import.meta.dir)).rejects.toThrow(
			"两侧项目规则只允许目标指令不同：AGENTS.md",
		);
	}
	input.variable!.candidate.files = { "fixture.txt": instruction };
	await expect(normalizeContextInput(input, import.meta.dir)).rejects.toThrow("两侧初始业务文件必须一致：fixture.txt");
});

test("tools reject duplicate, misplaced or missing targets and imprecise related declarations", async () => {
	const normalized = await normalizeContextInput(toolVariant(), import.meta.dir);
	const [baseline, candidate] = toolObservations();
	const check = (toolsText: string, message: string) => {
		const fail = evaluatePreflight(normalized, baseline, { ...candidate, toolsText }, parser);
		expect(fail.ok).toBe(false);
		expect(fail.failures.join("\n")).toContain(message);
	};
	check(candidate.toolsText.replace(instruction, `${instruction}\n${instruction}`), "出现 2 次");
	check(candidate.toolsText.replace(instruction, "").replace("See updated", `${instruction} See updated`), "之外");
	check(candidate.toolsText.replace("# Tool: grep", "# Tool: search"), "工具 grep 未启用或没有唯一");
	check(
		candidate.toolsText.replace(`${instruction}\nSearch the project.`, `Search the project.\n${instruction}`),
		"不在工具 grep 的开头",
	);
	check(candidate.toolsText.replace("updated reference", "unknown reference"), "实际出现 0 次");
	check(candidate.toolsText.replace("updated reference", "updated reference updated reference"), "实际出现 2 次");
	const duplicate = toolVariant();
	duplicate.variable!.related!.push({ ...duplicate.variable!.related![0]! });
	const overlap = await normalizeContextInput(duplicate, import.meta.dir);
	expect(evaluatePreflight(overlap, baseline, candidate, parser).failures.join("\n")).toContain("文本重叠");
});

test("system-to-project move tolerates only the target and isolated workspace locations", async () => {
	const normalized = await normalizeContextInput(
		{
			task,
			mode: "variant",
			variable: {
				name: "instruction placement",
				text: instruction,
				baseline: { files: { "AGENTS.md": "Shared rule." }, expect: { count: 1, atStart: true } },
				candidate: {
					files: { "AGENTS.md": `${instruction}\nShared rule.` },
					expect: { count: 1, atStart: false, inFile: "AGENTS.md" },
				},
			},
		},
		import.meta.dir,
	);
	const baseline = observation("baseline", false);
	const candidate = observation("candidate", false);
	baseline.prompt = `${instruction}\n\n${baseline.prompt}\n<file path="${path.join(baseline.projectRoot, "AGENTS.md")}">\nShared rule.\n</file>`;
	candidate.prompt += `\n<file path="${path.join(candidate.projectRoot, "AGENTS.md")}">\n${instruction}\nShared rule.\n</file>`;
	expect(evaluatePreflight(normalized, baseline, candidate, parser).ok).toBe(true);
	const fail = evaluatePreflight(
		normalized,
		baseline,
		{ ...candidate, toolsText: candidate.toolsText.replace("Definition.", `Definition. ${instruction}`) },
		parser,
	);
	expect(fail.comparison?.toolDefinitionsEqual).toBe(false);
	const whitespace = evaluatePreflight(
		normalized,
		baseline,
		{ ...candidate, prompt: candidate.prompt.replace("</workstation>", "\n</workstation>") },
		parser,
	);
	expect(whitespace.comparison?.canonicalPromptsEqual).toBe(false);
	const missingRule = evaluatePreflight(
		normalized,
		baseline,
		{ ...candidate, prompt: candidate.prompt.replace("AGENTS.md", "other.md") },
		parser,
	);
	expect(missingRule.failures.join("\n")).toContain("项目规则未加载：AGENTS.md");
});
