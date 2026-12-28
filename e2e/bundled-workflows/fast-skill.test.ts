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
			const validation = await prompt(
				t,
				client,
				`请先用内置 OpenSpec 工具校验已完成的 ${change} 变更；当前只校验，不改写或归档。`,
			);
			t.check(
				validation.some(
					message =>
						message.role === "toolResult" &&
						message.toolName === "openspec" &&
						!message.isError &&
						/"valid"\s*:\s*true/.test(messageText(message)),
				),
				"真实 OpenSpec 校验通过",
				validation,
			);
			t.equal(await fs.readFile(path.join(t.cwd, officialFile), "utf8"), existing);
			const archived = await prompt(
				t,
				client,
				`/skill:openspec-archive-change ${change} 我明确选择先同步正式规格并核对，再归档，不要实施变更。`,
			);
			t.check(
				archived.some(
					message =>
						message.role === "toolResult" &&
						message.toolName === "openspec" &&
						!message.isError &&
						/"changed"\s*:\s*true/.test(messageText(message)) &&
						messageText(message).includes("archivePath"),
				),
				"实际调用内置归档工具完成移动",
				archived,
			);
			const main = await fs.readFile(path.join(t.cwd, officialFile), "utf8");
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
			t.equal(await Bun.file(path.join(base, "tasks.md")).exists(), false);
			const archive = path.join(t.cwd, "openspec/changes/archive");
			const entries = await fs.readdir(archive);
			const name = entries.find(entry => entry.endsWith(`-${change}`));
			t.check(name, "变更在归档目录而非活动目录", entries);
			t.equal(await fs.readFile(path.join(archive, name, "tasks.md"), "utf8"), tasks);
			t.equal(await fs.readFile(path.join(archive, name, `specs/${capability}/spec.md`), "utf8"), delta);
		},
		{ kind: "model", timeoutMs: 360_000 },
	),
];
