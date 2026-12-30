import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { messageText, prompt } from "./openspec.test";

const capability = "report-output";
const officialFile = `openspec/specs/${capability}/spec.md`;
const existing = `# 报告输出 Specification

## Purpose
让操作员能够读取并核对设备报告。既有的打印版式必须保留。

## Requirements

### Requirement: 打印页眉

系统 SHALL 在打印时显示设备编号。

#### Scenario: 打印报告
- **WHEN** 操作员打印报告
- **THEN** 页眉包含设备编号
`;
const delta = `# Spec Delta

## ADDED Requirements

### Requirement: 提示空报告

系统 SHALL 在没有记录时显示“没有报告记录”。

#### Scenario: 没有记录
- **WHEN** 操作员打开没有记录的报告
- **THEN** 页面显示“没有报告记录”
`;

export default [
	test(
		"使用内置探索技能明确选择 fast，只保存规格差异和任务",
		async (t: Context) => {
			await fs.mkdir(path.join(t.cwd, "openspec/changes"), { recursive: true });
			await Bun.write(path.join(t.cwd, "openspec/config.yaml"), "schema: spec-driven\n");
			await Bun.write(path.join(t.cwd, officialFile), existing);
			const client = await rpc(t, ["--tools", "openspec,read,write,edit"]);
			const change = "explain-empty-report";
			const output = path.join(t.cwd, "openspec/changes", change);
			const messages = await prompt(
				t,
				client,
				`/skill:openspec-explore 我已决定：工作流明确选择 fast，新建 ${change}。只编写 ${capability} 的规格差异和任务，不实施。报告没有任何记录时，操作员看到“没有报告记录”，有记录时保持原状。请把这两份规划稿实际保存到变更中。`,
			);
			t.check(
				messages.some(
					message =>
						message.role === "toolResult" &&
						message.toolName === "openspec" &&
						!message.isError &&
						messageText(message).includes("fast"),
				),
				"实际使用了内置 fast 流程",
				messages,
			);
			t.equal((await fs.readdir(output)).sort(), [".openspec.yaml", "specs", "tasks.md"]);
			t.check(
				/schema:\s*fast/.test(await fs.readFile(path.join(output, ".openspec.yaml"), "utf8")),
				"变更持久记录 fast",
				output,
			);
			const spec = await fs.readFile(path.join(output, `specs/${capability}/spec.md`), "utf8");
			t.check(
				/## ADDED Requirements/.test(spec) && /#### Scenario:/.test(spec) && spec.includes("没有报告记录"),
				"产出沿用现有格式的规格差异和真实业务条件",
				spec,
			);
			const tasks = await fs.readFile(path.join(output, "tasks.md"), "utf8");
			t.check(/^\s*- \[ \] /m.test(tasks) && !/\[x\]/i.test(tasks), "规划只生成尚未实施的复选框任务", tasks);
			t.equal(await fs.readFile(path.join(t.cwd, officialFile), "utf8"), existing);
			t.equal(await fs.readdir(t.cwd), ["openspec"]);
		},
		{ kind: "model", timeoutMs: 240_000 },
	),
	test(
		"已完成 fast 变更经校验且显式同步后归档，保留无关正式规范",
		async (t: Context) => {
			const change = "explain-empty-report";
			const base = path.join(t.cwd, "openspec/changes", change);
			const tasks = "# Tasks\n\n## 1. 报告提示\n\n- [x] 1.1 验证空报告提示\n";
			await Bun.write(path.join(t.cwd, "openspec/config.yaml"), "schema: spec-driven\n");
			await Bun.write(path.join(t.cwd, officialFile), existing);
			await Bun.write(path.join(base, ".openspec.yaml"), "schema: fast\ncreated: 2026-12-01\n");
			await Bun.write(path.join(base, `specs/${capability}/spec.md`), delta);
			await Bun.write(path.join(base, "tasks.md"), tasks);
			const client = await rpc(t, ["--tools", "openspec,read,write,edit"]);
			t.step("校验已完成的 fast 变更");
			const validation = await prompt(
				t,
				client,
				`请用内置 OpenSpec 工具校验变更 ${change} 的规格差异，报告是否通过。先不要修改文件或归档。`,
			);
			const evidence = (stage: string, messages: typeof validation) => {
				t.capture(`${stage}最终回复`, messageText(messages.findLast(message => message.role === "assistant")));
				const tools = messages.filter(message => message.role === "toolResult");
				for (const [index, tool] of tools.entries()) {
					t.capture(`${stage}-${index}-${tool.toolName}${tool.isError ? "-error" : ""}`, messageText(tool));
				}
				return tools;
			};
			const checks = evidence("校验", validation);
			t.check(
				checks.some(tool => {
					if (tool.toolName !== "openspec" || tool.isError) return false;
					const result = JSON.parse(messageText(tool)) as {
						items?: { type: string; id: string; valid: boolean }[];
					};
					return result.items?.some(item => item.type === "change" && item.id === change && item.valid === true);
				}),
				"内置 OpenSpec 校验通过指定变更",
				checks.filter(tool => tool.toolName === "openspec").map(messageText),
			);
			t.equal(await fs.readFile(path.join(t.cwd, officialFile), "utf8"), existing);
			t.equal(await fs.readFile(path.join(base, "tasks.md"), "utf8"), tasks);
			t.equal(await fs.readFile(path.join(base, `specs/${capability}/spec.md`), "utf8"), delta);

			t.step("同步并核对正式规格后归档");
			const archived = await prompt(
				t,
				client,
				`/skill:openspec-archive-change ${change} 的任务已完成。我选择同步 ${capability} 正式规格，请保留原有内容，写入后重新读取核对，确认同步成功再实际归档该变更。无需实施，简报结果即可。`,
			);
			const results = evidence("归档", archived);
			const archive = path.join(t.cwd, "openspec/changes/archive");
			const entries = existsSync(archive) ? await fs.readdir(archive) : [];
			const active = existsSync(base);
			const main = await fs.readFile(path.join(t.cwd, officialFile), "utf8");
			t.capture(officialFile, main);
			t.capture("变更目录", JSON.stringify({ active, entries }));
			const moved = results.findIndex(tool => {
				if (tool.toolName !== "openspec" || tool.isError) return false;
				const result = JSON.parse(messageText(tool)) as { changed?: boolean; archivePath?: string };
				return result.changed === true && !!result.archivePath?.endsWith(`-${change}`);
			});
			const trace = results.map(tool => `${tool.toolName}${tool.isError ? "失败" : ""}`);
			t.check(moved >= 0, "内置 OpenSpec 实际归档指定变更", { active, entries, trace });
			const written = results.findIndex(
				tool => !tool.isError && (tool.toolName === "write" || tool.toolName === "edit"),
			);
			const readback = results
				.slice(written + 1, moved)
				.filter(tool => tool.toolName === "read" && !tool.isError)
				.map(messageText)
				.join("\n");
			t.check(
				written >= 0 && readback.includes("提示空报告") && readback.includes("没有报告记录"),
				"移动前读回并核对同步的空报告要求",
				{ written, moved, trace },
			);
			t.step("检查正式规格与归档文件");
			t.check(
				existing
					.trim()
					.split("\n\n## Requirements\n\n")
					.every(section => main.includes(section)) &&
					main.includes("### Requirement: 提示空报告") &&
					main.includes("没有报告记录") &&
					!main.includes("## ADDED Requirements"),
				"同步新增规范正文，保留原目的和打印行为",
				main,
			);
			t.equal(active, false);
			const name = entries.find(entry => entry.endsWith(`-${change}`));
			t.check(name, "变更在归档目录而非活动目录", entries);
			t.equal(await fs.readFile(path.join(archive, name, "tasks.md"), "utf8"), tasks);
			t.equal(await fs.readFile(path.join(archive, name, `specs/${capability}/spec.md`), "utf8"), delta);
		},
		{ kind: "model", timeoutMs: 240_000 },
	),
];
