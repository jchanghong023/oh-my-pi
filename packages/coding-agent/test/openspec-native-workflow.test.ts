import { expect, it, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BUNDLED_WORKFLOW_PROVIDER } from "@oh-my-pi/pi-coding-agent/discovery/bundled-workflows";
import { getSkillSlashCommandName } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { submitCliPrompt } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { initializeRunnerForTest } from "./helpers/sdk-bare-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

type ScriptedCall = [id: string, name: string, args: Record<string, unknown>];

function openSpec(id: string, args: Record<string, unknown>): ScriptedCall {
	return [id, "openspec", args];
}

async function withoutChildProcesses(run: () => Promise<void>): Promise<void> {
	const attempts: string[] = [];
	const restore: (() => void)[] = [];
	function rejectSpawn(api: string): () => never {
		return () => {
			attempts.push(api);
			throw new Error(`OpenSpec workflow attempted to launch a child process via ${api}`);
		};
	}
	try {
		for (const method of ["spawn", "spawnSync"] as const) {
			const guard = spyOn(Bun, method).mockImplementation(rejectSpawn(`Bun.${method}`));
			restore.push(() => guard.mockRestore());
		}
		for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
			const guard = spyOn(childProcess, method).mockImplementation(rejectSpawn(`child_process.${method}`));
			restore.push(() => guard.mockRestore());
		}
		await run();
	} finally {
		for (const undo of restore.reverse()) undo();
		// A tool can catch the guard's exception and attempt to continue. That still fails the test.
		expect(attempts).toEqual([]);
	}
}

it("runs the bundled OpenSpec workflow in a normal Bash-disabled agent session without spawning", async () => {
	await using kit = new LeanSessionKit("@pi-openspec-native-", { keys: ["openai"] });
	await fs.mkdir(kit.dir.join("project"));
	const cwd = await fs.realpath(kit.dir.join("project"));
	const approvalRequests: string[] = [];
	const session = await kit.start({
		cwd,
		skills: undefined, // Use SDK discovery instead of LeanSessionKit's empty skill list.
		rules: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		settings: Settings.isolated({
			// Keep local installs from shadowing the bundled workflow.
			disabledProviders: skillCapability.providers
				.filter(provider => provider.id !== BUNDLED_WORKFLOW_PROVIDER)
				.map(provider => provider.id),
			"bash.enabled": false,
			"edit.mode": "replace",
			"compaction.enabled": false,
			"tools.approvalMode": "always-ask",
			"tools.approval": { write: "allow", edit: "allow" },
		}),
		extensions: [
			pi => {
				pi.on("tool_approval_requested", event => {
					approvalRequests.push(event.toolName);
				});
			},
		],
	});
	initializeRunnerForTest(session.extensionRunner);
	expect(session.agent.state.systemPrompt.join("\n")).not.toMatch(/^-\s+openspec(?:-[\w-]+)?:/m);
	const skillCommands = new Map(session.skills.map(skill => [getSkillSlashCommandName(skill), skill]));
	const change = "add-export";
	const openspecDir = path.join(cwd, "openspec");
	const changeRoot = path.join(openspecDir, "changes", change);
	const proposalPath = path.join(changeRoot, "proposal.md");
	const tasksPath = path.join(changeRoot, "tasks.md");
	const specPath = path.join("specs", "report-export", "spec.md");
	const proposal = `# Proposal

## Why

用户需要在离线环境中保存报告，并在不依赖原应用的情况下重新查看报告。当前报告只能在线阅读，导出功能可以满足长期保存、共享和复查的需求。

## What Changes

- 增加纯文本报告导出功能。

## Capabilities

### New Capabilities

- \`report-export\`：纯文本报告导出。

## Impact

- 报告页面与下载入口。
`;
	const delta = `# Spec Delta

## Purpose

用户可以在报告页面下载纯文本报告，并在不连接网络或重新打开应用的情况下查看内容。导出的文件应保留报告正文，便于长期归档和团队共享。

## ADDED Requirements

### Requirement: 下载报告

系统 SHALL 提供纯文本报告下载。

#### Scenario: 成功导出

- **WHEN** 用户选择导出报告
- **THEN** 系统下载包含报告正文的纯文本文件
`;
	const task = "1.1 实现并验证纯文本报告导出";
	const tasks = `# Tasks\n\n## 1. 报告导出\n\n- [ ] ${task}\n`;
	const completedTasks = tasks.replace("[ ]", "[x]");

	async function turn(prompt: string, calls: ScriptedCall[]) {
		const model = createMockModel({
			responses: [
				...calls.map(([id, name, args]) => ({
					content: [{ type: "toolCall" as const, id, name, arguments: args }],
				})),
				{ content: ["Done."] },
			],
		});
		session.agent.streamFn = model.stream;
		await submitCliPrompt({ session, skillCommands }, prompt);
		await session.waitForIdle();
	}

	function result(id: string): ToolResultMessage {
		const message = session.messages.find(
			(entry): entry is ToolResultMessage => entry.role === "toolResult" && entry.toolCallId === id,
		);
		if (!message) throw new Error(`Missing dispatched tool result: ${id}`);
		return message;
	}

	function json(id: string, isError = false): Record<string, unknown> {
		const message = result(id);
		expect(message.isError).toBe(isError);
		const body = message.content.find(block => block.type === "text");
		if (!body || body.type !== "text") throw new Error(`Missing JSON tool output: ${id}`);
		return JSON.parse(body.text);
	}

	expect(session.getActiveToolNames()).not.toContain("bash");
	await withoutChildProcesses(async () => {
		await turn("Check this project before doing anything.", [
			openSpec("unknown-action", { action: "run", command: "openspec init" }),
			openSpec("raw-command", { action: "init", command: "openspec init" }),
			openSpec("raw-argv", { action: "init", argv: ["init"] }),
		]);
		expect(result("unknown-action").isError).toBe(true);
		expect(result("raw-command").isError).toBe(true);
		expect(result("raw-argv").isError).toBe(true);
		await expect(fs.stat(openspecDir)).rejects.toMatchObject({ code: "ENOENT" });

		await turn(`/skill:openspec-new-change Initialize OpenSpec and scaffold ${change}.`, [
			openSpec("before-init", { action: "context" }),
			openSpec("init", { action: "init" }),
			openSpec("context", { action: "context" }),
			openSpec("create-instructions", { action: "instructions", artifact: "create" }),
			openSpec("new", { action: "new_change", change }),
			openSpec("status", { action: "status", change }),
			openSpec("proposal-instructions", { action: "instructions", change, artifact: "proposal" }),
		]);
		expect(session.messages).toContainEqual(
			expect.objectContaining({
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				attribution: "user",
				details: expect.objectContaining({ name: "openspec-new-change" }),
			}),
		);
		expect(json("before-init", true)).toMatchObject({ error: { code: "no_openspec_root" } });
		expect(json("init")).toMatchObject({ root: { path: cwd }, changed: true });
		expect(await fs.readFile(path.join(openspecDir, "config.yaml"), "utf8")).toContain("Simplified Chinese");
		json("create-instructions");
		json("new");
		expect(json("context")).toMatchObject({ root: { path: cwd } });
		expect(json("status")).toMatchObject({
			schemaName: "spec-driven",
			artifacts: expect.arrayContaining([expect.objectContaining({ id: "proposal", status: "ready" })]),
		});
		expect(json("proposal-instructions")).toMatchObject({
			outputPath: "proposal.md",
			template: expect.stringContaining("## Why"),
		});
		expect(await fs.readFile(path.join(changeRoot, ".openspec.yaml"), "utf8")).toContain("schema: spec-driven");
		await expect(fs.stat(proposalPath)).rejects.toMatchObject({ code: "ENOENT" });

		await turn("Write the planning artifacts, complete the task, then inspect and validate the change.", [
			["write-proposal", "write", { path: proposalPath, content: proposal }],
			["write-spec", "write", { path: path.join(changeRoot, specPath), content: delta }],
			[
				"write-design",
				"write",
				{ path: path.join(changeRoot, "design.md"), content: "# Design\n\n使用纯文本下载。\n" },
			],
			["write-tasks", "write", { path: tasksPath, content: tasks }],
			["read-tasks", "read", { path: tasksPath }],
			["edit-tasks", "edit", { path: tasksPath, old_string: `- [ ] ${task}`, new_string: `- [x] ${task}` }],
			openSpec("apply-instructions", { action: "instructions", change, artifact: "apply" }),
			openSpec("list", { action: "list", kind: "changes" }),
			openSpec("show", { action: "show", kind: "change", id: change }),
			openSpec("validate", { action: "validate", kind: "change", id: change }),
			openSpec("null-preview", { action: "archive", change, preview: null }),
			openSpec("preview", { action: "archive", change, preview: true }),
		]);
		expect(await fs.readFile(proposalPath, "utf8")).toBe(proposal);
		expect(await fs.readFile(path.join(changeRoot, specPath), "utf8")).toBe(delta);
		expect(await fs.readFile(tasksPath, "utf8")).toBe(completedTasks);
		expect(json("apply-instructions")).toMatchObject({ state: "all_done", progress: { total: 1, complete: 1 } });
		expect(json("list")).toMatchObject({ changes: [{ name: change, totalTasks: 1, completedTasks: 1 }] });
		expect(json("show")).toMatchObject({ id: change, deltaCount: 1 });
		expect(json("validate")).toMatchObject({ items: [{ id: change, valid: true }] });
		expect(result("null-preview").isError).toBe(true);
		const preview = json("preview");
		const previewPath = preview.archivePath;
		if (typeof previewPath !== "string") throw new Error("Archive preview did not return an archive path");
		expect(preview).toMatchObject({ changed: false });
		await expect(fs.stat(previewPath)).rejects.toMatchObject({ code: "ENOENT" });

		await turn(`Move ${change} to the archive without changing main specs.`, [
			openSpec("archive", { action: "archive", change }),
			openSpec("after-archive", { action: "list", kind: "changes" }),
		]);
		const archive = json("archive");
		const archivePath = archive.archivePath;
		if (typeof archivePath !== "string") throw new Error("Archive did not return an archive path");
		expect(archive).toMatchObject({ changed: true });
		expect(path.dirname(archivePath)).toBe(path.join(openspecDir, "changes", "archive"));
		expect(path.basename(archivePath)).toMatch(/^\d{4}-\d{2}-\d{2}-add-export$/);
		expect(json("after-archive")).toMatchObject({ changes: [] });
		await expect(fs.stat(changeRoot)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.stat(path.join(openspecDir, specPath))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await fs.readFile(path.join(archivePath, "proposal.md"), "utf8")).toBe(proposal);
		expect(await fs.readFile(path.join(archivePath, specPath), "utf8")).toBe(delta);
		expect(await fs.readFile(path.join(archivePath, "tasks.md"), "utf8")).toBe(completedTasks);
	});
	expect(approvalRequests).toEqual([]);
});
