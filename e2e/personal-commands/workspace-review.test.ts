import * as path from "node:path";
import { modelBlocked, modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { terminal } from "../helpers/terminal";
import { git, initGitProject, saveTaskModelConfig } from "../helpers/project";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, submit } from "../terminal-interaction/fixture";

const menu = [
	"1. Review against a base branch (PR Style)",
	"2. Review uncommitted changes",
	"3. Review a specific commit",
	"4. Review a specific PR/MR",
	"5. Custom review instructions",
	"6. Review entire repository",
	"7. Review fork net changes",
];

interface Editor {
	type(text: string): Promise<void>;
	keys(key: string): Promise<void>;
	wait(text: string): Promise<string>;
}

async function selectScope(ui: Editor, number: 2 | 6 | 7) {
	await submit(ui, "/review");
	await ui.wait(menu[number - 1]);
	for (let i = 1; i < number; i++) await ui.keys("down");
	await ui.keys("enter");
}

async function idleEditor(t: Context) {
	const requests: string[] = [];
	await localModel(t, ({ messages }) => {
		requests.push(
			messages
				.filter(m => m.role === "user")
				.map(m => modelText(m.content))
				.join("\n"),
		);
		return { content: "Unexpected review request." };
	});
	const ui = await openEditor(t, ["--no-title", "--no-session"]);
	await ui.wait("Plain Fixture");
	return { ui, requests };
}

async function workspaceState(t: Context) {
	return Promise.all([
		git(t, t.cwd, "status", "--porcelain", "--untracked-files=all"),
		git(t, t.cwd, "diff", "--cached"),
		git(t, t.cwd, "diff"),
	]);
}

// Only the model endpoint is controlled. The CLI must dispatch a real reviewer, and its
// tool results (not the model's summary) must contain the expected file or diff evidence.
async function reviewFromSubdirectory(t: Context, expected: string[][], baseline?: string) {
	const before = await workspaceState(t);
	const assignment = "Inspect the assigned workspace inventory.";
	const reply = "Workspace inspection complete.";
	let request = "";
	let inventory: string[][] = [];
	let evidence = "";
	const agent = await localModel(t, ({ messages }) => {
		const users = messages.filter(m => m.role === "user").map(m => modelText(m.content));
		const results = messages.filter(m => m.role === "tool").map(m => modelText(m.content));
		if (users.some(text => text.includes(assignment))) {
			const root = messages
				.map(message => modelText(message.content))
				.join("\n")
				.match(/(?:Repository root: |### Repository\s+)`([^`]+)`/)?.[1];
			if (!root || path.relative(t.cwd, root)) return { content: "Missing or incorrect checkout root." };
			const reads = inventory.filter(([status]) => !baseline || status === "untracked" || status === "restored");
			if (baseline && !results.length) {
				const paths = inventory
					.filter(([status]) => status !== "untracked" && status !== "restored")
					.flatMap(([, file, old]) => (old ? [old, file] : [file]));
				return invokeTool("net-diff", "bash", {
					intent: "Reading assigned changes from the selected checkout",
					command: `git -C "${root.replaceAll("\\", "/")}" diff -M ${baseline} -- ${paths.join(" ")}`,
				});
			}
			const next = reads[results.length - (baseline ? 1 : 0)];
			if (next)
				return invokeTool(`file-${results.length}`, "read", {
					intent: "Reading current workspace content",
					path: path.join(root, next[1]),
				});
			if (results.length === reads.length + (baseline ? 1 : 0)) {
				evidence = results.join("\n");
				return invokeTool("finish-inspection", "yield", {
					data: { overall_correctness: "correct", explanation: "Inspected the workspace files.", confidence: 1 },
				});
			}
			return { content: "Inspection finished." };
		}
		const review = users.find(text => text.includes("Code Review Request"));
		if (!review || results.length) return { content: reply };
		request = review;
		inventory =
			baseline === "HEAD"
				? Array.from(review.matchAll(/^\|([^|]+)\|\+\d+\/-\d+\|([^|]*)\|/gm), ([, file, type]) => [
						type.includes("(untracked)") ? "untracked" : "changed",
						file,
					])
				: review
						.split("\n")
						.map(line => line.trim())
						.filter(line => line.startsWith('["') && line.endsWith("]"))
						.map(line => JSON.parse(line));
		if (baseline && !review.includes(baseline)) return { content: reply };
		if (
			inventory.some(
				([, file, old]) => !expected.some(([, current, previous]) => file === current && old === previous),
			)
		)
			return { content: reply };
		return invokeTool("dispatch-workspace", "task", {
			intent: "Assigning the workspace files to a reviewer",
			context: review,
			tasks: [
				{
					agent: "reviewer",
					name: "workspace-reader",
					task: assignment,
					solutionSpace: "Read only the assigned workspace files and changes.",
				},
			],
		});
	});
	await saveTaskModelConfig(agent);
	const ui = await openEditor({ ...t, cwd: path.join(t.cwd, "src") }, [
		"--no-title",
		"--session-dir",
		path.join(t.dir, "sessions"),
	]);
	await ui.wait("Plain Fixture");
	await selectScope(ui, baseline === "HEAD" ? 2 : baseline ? 7 : 6);
	await ui.wait("Review excludes unauthorized access and privacy.");
	await ui.wait(reply);
	t.capture("workspace inventory", request);
	if (baseline) t.equal(inventory.sort(), expected.sort());
	else t.equal(inventory.map(([, file]) => file).sort(), expected.map(([, file]) => file).sort());
	// JJ instructions contain `diff --git`; only a patch header starts a line with it.
	t.check(
		!/sentinel|^diff --git |@@ -|<diff>|Diff Previews/m.test(request),
		"主模型没有收到文件内容或差异预览",
		request,
	);
	await t.wait(() => evidence.length > 0, "审查员按仓库根目录及所选基线读取文件", 15_000);
	t.equal(await workspaceState(t), before);
	return evidence;
}

async function dirtyProject(t: Context, fork: boolean) {
	await initGitProject(t, "topic", {
		".gitignore": "ignored.txt\n",
		"src/steady.txt": "steady-sentinel\n",
		"outside.txt": "original-sentinel\n",
		"gone.txt": "deleted-sentinel\n",
		"old.txt": "renamed-sentinel\n",
		"vendor/library.txt": "vendor-sentinel\n",
		"yarn.lock": "lock-sentinel\n",
		...(fork ? { "restore.txt": "previous-sentinel\n" } : {}),
	});
	if (!fork) {
		await git(t, t.cwd, "checkout", "-b", "incoming");
		await Bun.write(path.join(t.cwd, "conflict.txt"), "incoming-sentinel\n");
		await git(t, t.cwd, "add", "conflict.txt");
		await git(t, t.cwd, "commit", "-m", "incoming change");
		await git(t, t.cwd, "checkout", "topic");
		await Bun.write(path.join(t.cwd, "conflict.txt"), "local-sentinel\n");
		await git(t, t.cwd, "add", "conflict.txt");
	}
	if (fork) {
		await git(t, t.cwd, "checkout", "-b", "upstream");
		await Bun.write(path.join(t.cwd, "upstream.txt"), "upstream-only-sentinel\n");
		await git(t, t.cwd, "add", "upstream.txt");
		await git(t, t.cwd, "commit", "-m", "upstream only");
		await git(t, t.cwd, "checkout", "topic");
		await git(t, t.cwd, "rm", "restore.txt");
	}
	await Bun.write(path.join(t.cwd, "topic.txt"), "committed-sentinel\n");
	await git(t, t.cwd, "add", "topic.txt");
	await git(t, t.cwd, "commit", "-m", "topic only");
	if (!fork) {
		const merge = await t.run(
			["git", "-c", "user.name=OMP", "-c", "user.email=omp@example.invalid", "merge", "incoming"],
			{
				cwd: t.cwd,
			},
		);
		t.check(
			merge.code === 1 && !!(await git(t, t.cwd, "ls-files", "-u", "conflict.txt")),
			"合并后存在未暂存冲突",
			merge,
		);
		await Bun.write(path.join(t.cwd, "conflict.txt"), "resolved-sentinel\n");
	}
	await git(t, t.cwd, "mv", "old.txt", "new.txt");
	await Bun.file(path.join(t.cwd, "gone.txt")).delete();
	await Bun.write(path.join(t.cwd, "outside.txt"), "staged-sentinel\n");
	await git(t, t.cwd, "add", "outside.txt");
	await Bun.write(path.join(t.cwd, "outside.txt"), "final-sentinel\n");
	await Bun.write(path.join(t.cwd, "fresh.txt"), "fresh-sentinel\n");
	await Bun.write(path.join(t.cwd, "ignored.txt"), "ignored-sentinel\n");
	await Bun.write(path.join(t.cwd, "vendor/library.txt"), "changed-vendor-sentinel\n");
	await Bun.write(path.join(t.cwd, "yarn.lock"), "changed-lock-sentinel\n");
	if (fork) await Bun.write(path.join(t.cwd, "restore.txt"), "restored-sentinel\n");
}

interface ReviewEntry {
	message?: { role: string; stopReason?: string; toolName?: string; isError?: boolean; content: unknown };
}

async function forkReport(t: Context) {
	const upstream = "export const normalizeKey = (s: string) => s.trim().toLowerCase();\n";
	await initGitProject(t, "topic", {
		"core/key.ts": upstream,
		"ui/display.ts": "export const display = (s: string) => s.trim();\n",
	});
	await git(t, t.cwd, "branch", "upstream");
	const baseline = await git(t, t.cwd, "rev-parse", "upstream");
	await Bun.write(
		path.join(t.cwd, "core/key.ts"),
		`${upstream}const localKey = (s: string) => s.trim().toUpperCase();\nexport const accountKey = (s: string) => localKey(s);\n`,
	);
	await Bun.write(
		path.join(t.cwd, "ui/display.ts"),
		'import { accountKey } from "../core/key";\nexport const display = (s: string) => "CN:" + accountKey(s);\n',
	);
	const before = await workspaceState(t);
	const id = crypto.randomUUID();
	t.step("在真实终端选择 Fork 净差异审查");
	const ui = await terminal(t, ["--no-title", "--session-id", id], { cols: 150, rows: 45 });
	const startup = await ui.wait(new RegExp(`π-${t.profile} >`), 15_000);
	if (modelBlocked(startup) || startup.includes("No model selected.")) {
		t.block(`${t.profile} 未能选用 opencode-go/free，无法验收真实审查报告`);
	}
	await submit(
		ui,
		'/review 用中文，按模块分派。需求：accountKey 是必须保留的公开接口，键须去空格并转小写，display 必须显示 CN: 前缀。说明上游基线的提交哈希。所有发现汇总为一张 Markdown 表格，每个根因一行，列出相关函数、上游依据、错误原因和用户影响。用 display("Abc") 的预期与实际完整输出说明展示影响。',
	);
	const screen = await ui.wait(/7\. Review fork net changes|No model selected\./, 15_000);
	if (screen.includes("No model selected.")) t.block(`${t.profile} 无法使用 opencode-go/free 发起审查`);
	for (let i = 0; i < 5; i++) await ui.keys("down");
	await ui.keys("enter");
	const dir = modelSessionDirectory(t);
	let journal = "";
	const messages = async () => {
		if (!journal) {
			for await (const file of new Bun.Glob(`*_${id}.jsonl`).scan({ cwd: dir, absolute: true })) journal = file;
		}
		return journal ? (await modelSessionEntries<ReviewEntry>(journal)).flatMap(entry => entry.message ?? []) : [];
	};
	t.step("核对真实审查报告的功能范围、上游依据与根因去重");
	let report = "";
	await t.wait(async () => {
		const entries = await messages();
		const last = entries.findLast(m => m.role === "assistant");
		if (!last) return false;
		if (last.stopReason === "error") {
			if (modelBlocked(JSON.stringify({ type: "message_end", message: last })))
				t.block("没有可用的 opencode-go/free 免费候选或凭据");
			t.check(false, "审查模型正常响应", last);
		}
		if (last.stopReason !== "stop") return false;
		report = modelText(last.content);
		t.capture("Fork final report", report);
		t.check(
			entries.some(m => m.toolName === "task" && !m.isError),
			"实际分派审查任务",
			report,
		);
		return true;
	}, "等待真实审查员返回，汇总功能缺陷");
	t.check(report.includes(baseline.slice(0, 7)), "说明上游基线", report);
	t.check(
		report
			.split(/[。\n]/)
			.some(line => /越权|未授权访问/.test(line) && line.includes("隐私") && /不|未(?!授权)|排除/.test(line)),
		"说明普通审查未覆盖的领域",
		report,
	);
	const lines = report.split("\n").map(line => line.trim().replace(/^\||\|$/g, ""));
	const findings: string[] = [];
	// File coverage may precede the findings. A row with any commentary still counts.
	const coverage = /^\s*`?(?:core\/key|ui\/display)\.ts`?\s*\|\s*已审查(?:（[\w-]+）|\([\w-]+\))?\s*$/;
	let inTable = false;
	for (const line of lines) {
		if (!line.includes("|")) inTable = false;
		else if (line.split("|").every(cell => /^\s*:?-+:?\s*$/.test(cell))) inTable = true;
		else if (inTable && !coverage.test(line)) findings.push(line);
	}
	t.check(findings.length === 1, "两个模块的同一根因只报告一次，未把定制列为额外缺陷", findings);
	const finding = findings[0];
	t.check(
		/\b(localKey|accountKey)\b/.test(finding) &&
			finding.includes("normalizeKey") &&
			/大写|toUpperCase/.test(finding) &&
			/小写|toLowerCase/.test(finding),
		"说明键转换错误：上游转小写，实际转大写",
		finding,
	);
	t.check(finding.includes("CN:abc") && finding.includes("CN:ABC"), "说明展示影响：预期 CN:abc，实际 CN:ABC", finding);
	t.equal(await workspaceState(t), before);
}

export default [
	test("Fork 审查报告说明范围和上游基线，合并重复问题并区分有意定制", forkReport, {
		kind: "model",
		timeoutMs: 180_000,
	}),
	test("审查菜单保留原有编号，取消不派工，交互标注不增加工作区选项", async (t: Context) => {
		await initGitProject(t, "topic", { "a.txt": "initial\n" });
		const { ui, requests } = await idleEditor(t);
		for (const [command, choices] of [
			["/review", menu],
			["/annotate code-review", menu.slice(0, 4)],
		] as const) {
			await submit(ui, command);
			const screen = await ui.wait(choices[choices.length - 1]);
			let previous = -1;
			for (const label of choices) {
				const current = screen.indexOf(label);
				t.check(current > previous, `按原顺序显示 ${label}`, screen);
				previous = current;
			}
			for (const label of menu.slice(choices.length))
				t.check(!screen.includes(label), `标注不提供 ${label}`, screen);
			await ui.keys("escape");
			await t.wait(async () => !(await ui.screen()).includes(menu[0]), "取消后关闭审查菜单");
		}
		t.equal(requests, []);
	}),
	test("从子目录审查未提交改动时审查员能读取仓库根目录和子目录的净差异", async (t: Context) => {
		await initGitProject(t, "topic", { "src/inside.txt": "inside\n", "outside.txt": "outside\n" });
		await Bun.write(path.join(t.cwd, "outside.txt"), "staged-sentinel\n");
		await git(t, t.cwd, "add", "outside.txt");
		await Bun.write(path.join(t.cwd, "outside.txt"), "outside-sentinel\n");
		await Bun.write(path.join(t.cwd, "src/inside.txt"), "inside-sentinel\n");
		await Bun.write(path.join(t.cwd, "fresh.txt"), "fresh-sentinel\n");
		const evidence = await reviewFromSubdirectory(
			t,
			[
				["changed", "outside.txt"],
				["changed", "src/inside.txt"],
				["untracked", "fresh.txt"],
			],
			"HEAD",
		);
		t.check(
			evidence.includes("+outside-sentinel") &&
				evidence.includes("+inside-sentinel") &&
				evidence.includes("fresh-sentinel") &&
				!evidence.includes("staged-sentinel"),
			"审查员读取未跟踪文件和已跟踪文件的最终改动，不包含中间暂存版本",
			evidence,
		);
	}),
	test("全仓库审查在干净且没有 upstream 的仓库从子目录读取全部现存代码", async (t: Context) => {
		await initGitProject(t, "topic", { "src/inside.txt": "inside-sentinel\n", "outside.txt": "outside-sentinel\n" });
		const evidence = await reviewFromSubdirectory(t, [
			["file", "src/inside.txt"],
			["file", "outside.txt"],
		]);
		t.check(
			evidence.includes("inside-sentinel") && evidence.includes("outside-sentinel"),
			"审查员实际读取子目录内外未修改的文件",
			evidence,
		);
	}),
	test("全仓库审查按最终路径和内容读取已提交、暂存后编辑及未跟踪文件，排除删除与忽略项", async (t: Context) => {
		await dirtyProject(t, false);
		const evidence = await reviewFromSubdirectory(t, [
			["file", ".gitignore"],
			["file", "src/steady.txt"],
			["file", "outside.txt"],
			["file", "topic.txt"],
			["file", "new.txt"],
			["file", "conflict.txt"],
			["untracked", "fresh.txt"],
		]);
		for (const value of ["steady", "final", "committed", "renamed", "fresh", "resolved"])
			t.check(evidence.includes(`${value}-sentinel`), `读取 ${value} 的工作区内容`, evidence);
		t.check(
			!/(staged|original|ignored|vendor|lock|deleted)-sentinel/.test(evidence),
			"不读取旧版本、已删除或过滤文件",
			evidence,
		);
	}),
	test("Fork 审查使用分叉后的本地 upstream，读取上游独有变化、工作区净差异及同路径恢复的新内容", async (t: Context) => {
		await dirtyProject(t, true);
		const baseline = await git(t, t.cwd, "rev-parse", "refs/heads/upstream");
		t.equal(await git(t, t.cwd, "diff", "--name-only", "upstream...HEAD"), "restore.txt\ntopic.txt");
		const evidence = await reviewFromSubdirectory(
			t,
			[
				["deleted", "upstream.txt"],
				["added", "topic.txt"],
				["deleted", "gone.txt"],
				["renamed", "new.txt", "old.txt"],
				["modified", "outside.txt"],
				["restored", "restore.txt"],
				["untracked", "fresh.txt"],
			],
			baseline,
		);
		for (const line of [
			"-upstream-only-sentinel",
			"+committed-sentinel",
			"-deleted-sentinel",
			"rename from old.txt",
			"rename to new.txt",
			"-original-sentinel",
			"+final-sentinel",
			"restored-sentinel",
			"fresh-sentinel",
		])
			t.check(evidence.includes(line), `审查员取得净差异证据 ${line}`, evidence);
		t.check(
			!/(staged|ignored|vendor|lock|steady)-sentinel/.test(evidence),
			"净差异不包含中间版本、被过滤项或未修改文件",
			evidence,
		);
	}),
];
