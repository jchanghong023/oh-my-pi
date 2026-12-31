import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { executeBash, sessionShellEnv } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { buildSystemPrompt, loadProjectContextFiles } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { TempDir } from "@oh-my-pi/pi-utils";

const script = path.resolve(import.meta.dir, "../src/prompts/skills/jch-context-review/extract.sh");

async function review(cwd: string, data: object) {
	const file = path.join(cwd, "session.jsonl");
	const entries = [
		{ type: "session", id: "current", cwd },
		{ type: "custom", customType: "committed-head", data },
		{ type: "message", message: { role: "user", content: "not reviewed" } },
	];
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\ninvalid after first turn`);
	const result = await executeBash('source "$EXTRACT_SCRIPT" > "$PI_SESSION_FILE.review"', {
		cwd: path.dirname(cwd),
		env: { ...sessionShellEnv({ id: "current", file }), EXTRACT_SCRIPT: script },
	});
	expect(result.exitCode, result.output).toBe(0);
	return (await Bun.file(`${file}.review`).json()) as { systemPrompt: string[] | null; tools: unknown; gaps: string[] };
}

describe("first-turn context review", () => {
	it("removes only the recorded project occurrences, even after the files change", async () => {
		await using root = await TempDir.create();
		const cwd = root.join("packages");
		await Bun.write(path.join(cwd, "index.ts"), "");
		await Bun.write(root.join("AGENTS.md"), "project instructions");
		const rules = root.join(".omp", "RULES.md");
		await Bun.write(rules, "shared rule");
		const { systemPrompt, sources } = await buildSystemPrompt({
			cwd,
			customPrompt: "Base",
			contextFiles: [
				{ path: root.join("user", "AGENTS.md"), content: "user instructions 𠀀" },
				...(await loadProjectContextFiles({ cwd })).filter(file => file.path === root.join("AGENTS.md")),
			],
			alwaysApplyRules: [
				{ name: "RULES", path: root.join("user", "RULES.md"), content: "shared rule" },
				{ name: "RULES@project", path: rules, content: "shared rule" },
			],
			skills: [],
			toolNames: [],
		});
		expect(systemPrompt.join("\n")).toContain("project instructions");
		expect(systemPrompt.join("\n").match(/shared rule/g)).toHaveLength(2);
		await Bun.write(rules, "changed after startup");
		const result = await review(cwd, { systemPrompt, projectRuleRanges: sources?.projectRuleRanges, wire: { tools: [] } });
		const text = result.systemPrompt?.join("\n");
		expect(text).toContain("user instructions 𠀀");
		expect(text).not.toContain("project instructions");
		expect(text?.match(/shared rule/g)).toHaveLength(1);
		expect(result.gaps).toEqual([]);
	});

	it("keeps user rules in legacy snapshots and resolves the project above the session cwd", async () => {
		await using root = await TempDir.create();
		const cwd = root.join("packages", "app");
		const files = `<repo-rules>\n<file path="${root.join("AGENTS.md")}">\nproject instructions\n</file>\n</repo-rules>`;
		const user = "<generic-rules>\nuser rule\n</generic-rules>";
		const first = await review(cwd, { systemPrompt: [files, user] });
		expect(first.systemPrompt?.join("\n")).not.toContain("project instructions");
		expect(first.systemPrompt).toContain(user);
		expect(first.gaps.join(" ")).toContain("工具定义");
		await Bun.write(root.join(".omp", "RULES.md"), "project rule");
		const second = await review(cwd, { systemPrompt: ["<generic-rules>\nuser rule\nproject rule\n</generic-rules>"] });
		expect(second.systemPrompt).toEqual([user]);
	});

	it("reviews the available tools when the prompt is missing", async () => {
		await using root = await TempDir.create();
		const tools = [{ name: "read", description: "Read a file" }];
		const result = await review(root.join("app"), { wire: { tools } });
		expect(result.tools).toEqual(tools);
		expect(result.gaps.join(" ")).toContain("系统提示");
	});
});
