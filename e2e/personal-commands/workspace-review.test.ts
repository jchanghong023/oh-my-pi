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
				? Array.from(review.matchAll(/^\|([^|]+)\|\+\d+\/-\d+\|/gm), ([, file]) => ["changed", file])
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
	await ui.wait("Standard code review excludes security and privacy checks.");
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

// Cross the inline limit with two modules. Hold the first child at the model
// boundary to observe actual task admission rather than timing two completions.
async function batchedReview(t: Context, scope: 6 | 7) {
	const paths = ["alpha", "beta"].flatMap(dir =>
		Array.from({ length: 32 }, (_, i) => `${dir}/part-${String(i).padStart(2, "0")}.ts`),
	);
	await initGitProject(t, "topic", { "yarn.lock": "initial\n" });
	if (scope === 7) await git(t, t.cwd, "branch", "upstream");
	for (const file of paths) await Bun.write(path.join(t.cwd, file), "export const version = 1;\n");
	await git(t, t.cwd, "add", "alpha");
	await Bun.write(path.join(t.cwd, paths[0]), "export const version = 2;\n");
	const before = await workspaceState(t);
	const release = Promise.withResolvers<void>();
	t.defer(() => release.resolve());
	const started = new Set<string>();
	const covered = new Set<string>();
	let manifest = "";
	const agent = await localModel(t, async ({ messages }) => {
		const input = messages
			.filter(m => m.role === "user")
			.map(m => modelText(m.content))
			.join("\n");
		const results = messages.filter(m => m.role === "tool").map(m => modelText(m.content));
		const range = input.match(/Assigned batch (\d+-\d+)/)?.[1];
		if (range) {
			started.add(range);
			if (!results.length) {
				await release.promise;
				return invokeTool("read-batch", "read", {
					intent: "Reading assigned paths",
					path: `${manifest}:${range}:raw`,
				});
			}
			if (results.length === 1) {
				t.capture(range, results[0]);
				for (const file of paths) if (results[0].includes(file)) covered.add(file);
				return invokeTool("review-batch", "yield", {
					data: { overall_correctness: "correct", explanation: `Read batch ${range}.`, confidence: 1 },
				});
			}
		}
		if (results.length || !input.includes("Code Review Request")) return { content: "Tasks accepted." };
		manifest = input.match(/local:\/\/\d+\.log/)?.[0] ?? "";
		if (!manifest) return { content: "Missing manifest." };
		return invokeTool("review-batches", "task", {
			intent: "Dispatching both modules",
			context: `Read the assigned portion of ${manifest}.`,
			tasks: ["1-32", "33-64"].map((slice, i) => ({
				agent: "reviewer",
				name: `batch-${i + 1}`,
				task: `Assigned batch ${slice}`,
				solutionSpace: "Read only.",
			})),
		});
	});
	await saveTaskModelConfig(agent);
	const ui = await openEditor(t, ["--no-title", "--session-dir", path.join(t.dir, "sessions")]);
	await ui.wait("Plain Fixture");
	await submit(ui, "/maxconcurrency 1");
	await ui.wait("Max concurrent tasks: 1");
	await selectScope(ui, scope);
	await ui.wait("#batch-2");
	await t.wait(() => started.size > 0, "首个审查任务启动");
	t.equal(started.size, 1);
	await submit(ui, "/maxconcurrency 2");
	await t.wait(() => started.size === 2, "提高并发限制后两个模块同时审查");
	release.resolve();
	await t.wait(() => covered.size === paths.length, "两组审查员能按范围读取整个审查清单");
	t.equal([...covered].sort(), paths);
	t.equal(await workspaceState(t), before);
	t.equal(await Bun.file(path.join(t.cwd, paths[0])).text(), "export const version = 2;\n");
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
		`${upstream}const localKey = (s: string) => s.trim().toLowerCase();\nexport const accountKey = (s: string) => localKey(s);\n`,
	);
	await Bun.write(
		path.join(t.cwd, "ui/display.ts"),
		'import { accountKey } from "../core/key";\nexport const display = (s: string) => "CN:" + accountKey(s);\n',
	);
	const missing = Bun.file(path.join(t.cwd, "reports/pending.ts"));
	await Bun.write(missing, "export const pending = true;\n");
	const id = crypto.randomUUID();
	t.step("在真实终端选择 Fork 净差异审查");
	const ui = await terminal(t, ["--no-title", "--session-id", id], { cols: 150, rows: 45 });
	const startup = await ui.wait(new RegExp(`π-${t.profile} >`), 15_000);
	if (modelBlocked(startup) || startup.includes("No model selected.")) {
		t.block(`${t.profile} 未能选用 opencode-go/free，无法验收真实审查报告`);
	}
	await submit(
		ui,
		"/review 用中文，按模块分派。需求：accountKey 是必须保留的公开接口，键须去空格并转小写，display 必须显示 CN: 前缀。说明基线与未审范围。所有发现汇总为一张 Markdown 表格，每个根因一行，第一列仅写根因符号名，其余列写分类、上游依据、可精简范围、保留理由和同步风险。",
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
	await t.wait(
		async () =>
			(await messages()).some(m => m.role === "user" && modelText(m.content).includes("reports/pending.ts")),
		"文件已纳入审查范围",
	);
	// Simulate a concurrent deletion after selection, before reviewers can read the file.
	await missing.delete();
	const before = await workspaceState(t);
	t.step("核对真实审查报告的上游依据、保留范围与根因去重");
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
		report = modelText(last.content);
		t.capture("Fork final report", report);
		return (
			last.stopReason === "stop" &&
			entries.some(m => m.toolName === "task" && !m.isError) &&
			report.includes("normalizeKey") &&
			report.includes("pending.ts")
		);
	}, "等待真实审查员返回，汇总可复用能力和未能审查的文件");
	t.check(
		report.includes(baseline.slice(0, 7)) && /复用|替代|重复/.test(report),
		"列明基线和可复用的上游实现",
		report,
	);
	t.check(
		/保留|不可删除|不能删/.test(report) && report.includes("accountKey") && report.includes("CN:"),
		"保留公开接口及上游没有的前缀",
		report,
	);
	t.check(
		/同步|冲突|合并|漂移|分叉/.test(report) && /无法|未能|未审|缺失|不存在|删除/.test(report),
		"说明同步风险和部分审查失败",
		report,
	);
	// References in another finding's evidence or sync risk are not duplicate root causes.
	const findings = report.split("\n").filter(line => /^\s*\|?[^|]*\blocalKey\b[^|]*\|/.test(line));
	t.equal(findings.length, 1);
	t.check(
		findings[0].includes("normalizeKey") && /重复|精简|冗余|移除|复用|替代|删除|委托/.test(findings[0]),
		"同一根因指出可用上游 normalizeKey 替代 localKey",
		findings[0],
	);
	t.equal(await workspaceState(t), before);
}

export default [
	...([6, 7] as const).map(scope =>
		test(`${scope === 6 ? "全仓库" : "Fork"}审查跨模块分批读取遵守并发上限并保留工作区`, t =>
			batchedReview(t, scope)),
	),
	test("Fork 审查报告区分重复定制与必要行为，合并重复问题并说明未审范围", forkReport, {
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
		const evidence = await reviewFromSubdirectory(
			t,
			[
				["changed", "outside.txt"],
				["changed", "src/inside.txt"],
			],
			"HEAD",
		);
		t.check(
			evidence.includes("+outside-sentinel") &&
				evidence.includes("+inside-sentinel") &&
				!evidence.includes("staged-sentinel"),
			"审查员按所传根目录读取两个文件的最终改动，不包含中间暂存版本",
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
			["untracked", "fresh.txt"],
		]);
		for (const value of ["steady", "final", "committed", "renamed", "fresh"])
			t.check(evidence.includes(`${value}-sentinel`), `读取 ${value} 的工作区内容`, evidence);
		t.check(
			!/(staged|original|ignored|vendor|lock|deleted)-sentinel/.test(evidence),
			"不读取旧版本、已删除或过滤文件",
			evidence,
		);
	}),
	test("Fork 审查保留新增及更新的子模块提交指针", async (t: Context) => {
		await initGitProject(t, "topic", { "src/steady.txt": "unchanged\n" });
		const old = await git(t, t.cwd, "rev-parse", "HEAD");
		await git(t, t.cwd, "update-index", "--add", "--cacheinfo", `160000,${old},existing`);
		await git(t, t.cwd, "commit", "-m", "track module");
		await git(t, t.cwd, "branch", "upstream");
		const baseline = await git(t, t.cwd, "rev-parse", "upstream");
		for (const file of ["existing", "added"]) {
			await git(t, t.cwd, "update-index", "--add", "--cacheinfo", `160000,${baseline},${file}`);
		}
		await git(t, t.cwd, "checkout-index", "--all");
		const evidence = await reviewFromSubdirectory(
			t,
			[
				["modified", "existing"],
				["added", "added"],
			],
			baseline,
		);
		t.check(evidence.includes(`-Subproject commit ${old}`), "审查员取得原指针", evidence);
		t.check(evidence.includes(`+Subproject commit ${baseline}`), "审查员取得新指针", evidence);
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
	...["无候选", "同名标签", "远端跟踪分支"].map(candidate =>
		test(`Fork 审查缺少本地 upstream 时停止，不自动获取或切换基线（${candidate}）`, async (t: Context) => {
			await initGitProject(t, "topic", { "a.txt": "original\n" });
			if (candidate === "同名标签") await git(t, t.cwd, "tag", "upstream");
			if (candidate === "远端跟踪分支") {
				const remote = path.join(t.dir, "local-upstream.git");
				await git(t, t.cwd, "clone", "--bare", ".", remote);
				await git(t, t.cwd, "remote", "add", "upstream", remote);
				await git(t, t.cwd, "update-ref", "refs/remotes/upstream/main", "HEAD");
			}
			await Bun.write(path.join(t.cwd, "a.txt"), "changed\n");
			const refs = await git(t, t.cwd, "show-ref");
			const { ui, requests } = await idleEditor(t);
			await selectScope(ui, 7);
			await ui.wait("Missing local upstream branch");
			t.equal(requests, []);
			t.equal(await git(t, t.cwd, "show-ref"), refs);
			t.equal(await Bun.file(path.join(t.cwd, ".git", "FETCH_HEAD")).exists(), false);
		}),
	),
	test("Fork 审查忽略已抵消的提交和暂存改动、以原内容重新出现的未跟踪文件", async (t: Context) => {
		await initGitProject(t, "topic", {
			"committed.txt": "initial\n",
			"staged.txt": "initial\n",
			"restored.txt": "initial\n",
		});
		await git(t, t.cwd, "branch", "upstream");
		await git(t, t.cwd, "rm", "restored.txt");
		await Bun.write(path.join(t.cwd, "committed.txt"), "intermediate\n");
		await git(t, t.cwd, "commit", "-am", "intermediate");
		await Bun.write(path.join(t.cwd, "staged.txt"), "intermediate\n");
		await git(t, t.cwd, "add", "staged.txt");
		for (const file of ["committed.txt", "staged.txt", "restored.txt"])
			await Bun.write(path.join(t.cwd, file), "initial\n");
		const before = await workspaceState(t);
		const { ui, requests } = await idleEditor(t);
		await selectScope(ui, 7);
		await ui.wait("No net changes against upstream");
		t.equal(requests, []);
		t.equal(await workspaceState(t), before);
	}),
	...([6, 7] as const).map(number =>
		test(`${number === 6 ? "全仓库" : "Fork"}审查过滤后为空时提示没有可审查文件且不派工`, async (t: Context) => {
			await initGitProject(t, "topic", { "yarn.lock": "initial\n" });
			if (number === 7) await git(t, t.cwd, "branch", "upstream");
			await Bun.write(path.join(t.cwd, "yarn.lock"), "changed\n");
			await Bun.write(path.join(t.cwd, "vendor/third.txt"), "new\n");
			const { ui, requests } = await idleEditor(t);
			await selectScope(ui, number);
			await ui.wait("No reviewable files");
			t.equal(requests, []);
		}),
	),
];
