import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { rpc } from "../helpers/rpc";
import { test, type Context } from "../helpers/suite";
import { localModel, tool } from "./model-fixture";

interface WorkflowMessage {
	role: string;
	content: unknown;
	isError?: boolean;
	toolName?: string;
	stopReason?: string;
	customType?: string;
}
interface WorkflowClient {
	readonly events: Record<string, unknown>[];
	send(command: Record<string, unknown>): Promise<Record<string, unknown>>;
}
export async function prompt(t: Context, client: WorkflowClient, message: string): Promise<WorkflowMessage[]> {
	const before = await client.send({ type: "get_messages" });
	t.equal(before.success, true);
	const beforeMessages = before.data as { messages: WorkflowMessage[] };
	const count = beforeMessages.messages.length;
	const start = client.events.length;
	const accepted = await client.send({ type: "prompt", message });
	t.check(accepted.success, "RPC 接受用户提示", accepted);
	await t.wait(() => client.events.slice(start).some(event => event.type === "session_settled"), "等待 RPC 会话完成");
	const after = await client.send({ type: "get_messages" });
	t.equal(after.success, true);
	const afterMessages = after.data as { messages: WorkflowMessage[] };
	const messages = afterMessages.messages.slice(count);
	const final = messages.findLast(entry => entry.role === "assistant");
	t.check(final?.stopReason === "stop", "当前轮正常结束", final);
	return messages;
}
export function messageText(message: WorkflowMessage | undefined): string {
	if (typeof message?.content === "string") return message.content;
	return Array.isArray(message?.content)
		? (message.content as { text?: string }[]).map(block => block.text ?? "").join("\n")
		: "";
}
function result(t: Context, messages: WorkflowMessage[], index: number, name: string) {
	const entry = messages.filter(message => message.role === "toolResult")[index];
	t.check(entry && entry.toolName === name && !entry.isError, `${name} 返回成功结果`, entry);
	return JSON.parse(messageText(entry));
}
const os = (action: string, args: Record<string, unknown> = {}) => tool("openspec", { action, ...args });
const write = (path: string, content: string) => tool("write", { path, content });
const task = "1.1 实现文本下载";
const tasks = `# Tasks\n\n## 1. 导出\n\n- [ ] ${task}\n`;
const delta =
	"# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: 纯文本下载\n\n系统 SHALL 下载纯文本报告。\n\n#### Scenario: 下载报告\n- **WHEN** 用户下载报告\n- **THEN** 文件包含报告正文\n";

export default [
	test(
		"Bash 禁用时用内置工具初始化、创建默认工作流、校验、更新任务和归档",
		async (t: Context) => {
			const model = await localModel(t, { edit: { mode: "replace" } });
			const client = await rpc(t, [...model.args, "--tools", "openspec,read,write,edit"], { env: model.env });
			const change = "add-text-export";
			const base = `openspec/changes/${change}`;
			const specPath = `${base}/specs/text-export/spec.md`;
			model.script(
				os("context"),
				os("init"),
				os("new_change", { change }),
				os("status", { change }),
				os("instructions", { change, artifact: "proposal" }),
				"计划工件指引已取得",
			);
			const setup = await prompt(t, client, "/skill:openspec-new-change 初始化项目，创建文本导出变更。");
			const noRoot = setup.find(message => message.role === "toolResult");
			t.check(
				noRoot?.isError && messageText(noRoot).includes("no_openspec_root"),
				"初始化前返回结构化缺根诊断",
				noRoot,
			);
			t.equal(result(t, setup, 1, "openspec").changed, true);
			t.equal(result(t, setup, 3, "openspec").schemaName, "spec-driven");
			t.equal(result(t, setup, 4, "openspec").outputPath, "proposal.md");
			t.check(
				!model.requests.some(request => request.tools?.some(candidate => candidate.function.name === "bash")),
				"模型未获得 Bash",
				model.requests[0]?.tools,
			);
			t.check(
				model.requests[0]?.messages.some(message =>
					JSON.stringify(message.content).includes("openspec-new-change"),
				),
				"用户调用了随包技能",
				model.requests[0]?.messages.map(message => message.role),
			);
			t.check(
				/schema:\s*spec-driven/.test(await fs.readFile(nodePath.join(t.cwd, base, ".openspec.yaml"), "utf8")),
				"默认流程保存在变更元数据",
				base,
			);
			const proposal =
				"# Proposal\n\n## Why\n便于离线阅读。\n\n## What Changes\n下载报告。\n\n## Capabilities\n\n### New Capabilities\n- `text-export`：文本导出\n\n## Impact\n报告页。\n";
			model.script(
				write(`${base}/proposal.md`, proposal),
				write(`${base}/design.md`, "# Design\n\n以纯文本传输报告。\n"),
				write(specPath, delta),
				write(`${base}/tasks.md`, tasks),
				tool("edit", { path: `${base}/tasks.md`, old_string: `- [ ] ${task}`, new_string: `- [x] ${task}` }),
				os("list", { kind: "changes" }),
				os("show", { kind: "change", id: change }),
				os("validate", { kind: "change", id: change }),
				os("archive", { change, preview: true }),
				"校验及预览结束",
			);
			const review = await prompt(t, client, "写入中文规划稿，完成任务清单，校验后只预览归档。");
			t.equal(await fs.readFile(nodePath.join(t.cwd, base, "tasks.md"), "utf8"), tasks.replace("[ ]", "[x]"));
			const listing = result(t, review, 5, "openspec").changes;
			t.equal(
				listing.map((entry: { name: string; completedTasks: number }) => [entry.name, entry.completedTasks]),
				[[change, 1]],
			);
			t.equal(result(t, review, 6, "openspec").deltaCount, 1);
			t.equal(
				result(t, review, 7, "openspec").items.map((item: { id: string; valid: boolean }) => [item.id, item.valid]),
				[[change, true]],
			);
			const preview = result(t, review, 8, "openspec");
			t.equal(preview.changed, false);
			t.equal(await Bun.file(nodePath.join(preview.archivePath, "tasks.md")).exists(), false);
			t.equal(await fs.readFile(nodePath.join(t.cwd, specPath), "utf8"), delta);
			model.script(os("archive", { change }), os("list", { kind: "changes" }), "归档完成");
			const archived = await prompt(t, client, "确认移动此变更，不同步正式规格。");
			const archive = result(t, archived, 0, "openspec");
			t.equal(archive.changed, true);
			t.equal(result(t, archived, 1, "openspec").changes, []);
			t.equal(await Bun.file(nodePath.join(t.cwd, specPath)).exists(), false);
			t.equal(await fs.readFile(nodePath.join(archive.archivePath, "specs/text-export/spec.md"), "utf8"), delta);
			t.equal(
				await fs.readFile(nodePath.join(archive.archivePath, "tasks.md"), "utf8"),
				tasks.replace("[ ]", "[x]"),
			);
			t.equal(await Bun.file(nodePath.join(t.cwd, "openspec/specs/text-export/spec.md")).exists(), false);
			model.settled();
		},
		{ timeoutMs: 60_000 },
	),
	test("OpenSpec 拒绝任意命令或 CLI 参数；omp 不提供 openspec 子命令", async (t: Context) => {
		const model = await localModel(t);
		const client = await rpc(t, [...model.args, "--tools", "openspec"], { env: model.env });
		model.script(
			os("run", { command: "openspec init" }),
			os("init", { command: "openspec init" }),
			os("init", { argv: ["init"] }),
			"非法请求已返回",
		);
		const messages = await prompt(t, client, "向内置工具提交非法调用，检查返回。");
		const errors = messages.filter(message => message.role === "toolResult");
		t.equal(errors.length, 3);
		for (const invalid of errors)
			t.check(
				invalid.isError && /invalid|argument|action|command|argv/i.test(messageText(invalid)),
				"工具拒绝未知动作或额外字段",
				invalid,
			);
		t.check(!(await fs.readdir(t.cwd)).includes("openspec"), "非法动作没有初始化项目", await fs.readdir(t.cwd));
		const beforeCli = model.requests.length;
		model.script("POSITIONAL-OPENSPEC", "POSITIONAL-INIT");
		const cli = await t.cli(["openspec", "init", ...model.args, "--print"], { env: model.env });
		t.equal(cli.code, 0);
		t.equal(
			[model.result(beforeCli), model.result(beforeCli + 1)].map(message => message.trimEnd().split("\n").at(-1)),
			["openspec", "init"],
		);
		t.check(cli.stdout.includes("POSITIONAL-INIT"), "CLI 显示普通模型提示的结果，不执行遗留子命令", cli);
		t.check(!(await fs.readdir(t.cwd)).includes("openspec"), "omp openspec init 没有创建项目", cli);
		model.settled();
	}),
	test("内置 fast 即使已有 tasks 也在规格缺失时阻止实施，补齐后才可进入", async (t: Context) => {
		const model = await localModel(t);
		const client = await rpc(t, [...model.args, "--tools", "openspec,write,read"], { env: model.env });
		const change = "fast-report";
		const base = `openspec/changes/${change}`;
		model.script(
			os("init"),
			os("new_change", { change, schema: "fast" }),
			os("status", { change }),
			"已选择快速流程",
		);
		const setup = await prompt(t, client, "初始化 OpenSpec 并明确选择 fast 流程创建报告变更。");
		const initial = result(t, setup, 2, "openspec");
		t.equal(initial.schemaName, "fast");
		t.equal(
			initial.artifacts.map((item: { id: string; status: string }) => [item.id, item.status]),
			[
				["specs", "ready"],
				["tasks", "blocked"],
			],
		);
		model.script(
			write(`${base}/tasks.md`, tasks),
			os("instructions", { change, artifact: "apply" }),
			"规格差异缺失，暂停实施",
		);
		const blocked = await prompt(
			t,
			client,
			`/skill:openspec-apply-change ${change} 先验证只有 tasks 时不会开始实施。`,
		);
		t.equal(result(t, blocked, 1, "openspec").state, "blocked");
		t.check(result(t, blocked, 1, "openspec").missingArtifacts?.includes("specs"), "阻断来自规格缺失", blocked);
		model.script(
			write(`${base}/specs/text-export/spec.md`, delta),
			os("instructions", { change, artifact: "apply" }),
			"规格与任务均就绪",
		);
		const ready = await prompt(t, client, "补齐规格差异后检查是否有可实施的任务。");
		t.equal(result(t, ready, 1, "openspec").state, "ready");
		t.equal(result(t, ready, 1, "openspec").progress, { total: 1, complete: 0, remaining: 1 });
		const artifacts = await fs.readdir(nodePath.join(t.cwd, base));
		t.equal(artifacts.sort(), [".openspec.yaml", "specs", "tasks.md"]);
		t.check(
			/schema:\s*fast/.test(await fs.readFile(nodePath.join(t.cwd, base, ".openspec.yaml"), "utf8")),
			"元数据记录实际 fast 流程",
			artifacts,
		);
		model.settled();
	}),
];
