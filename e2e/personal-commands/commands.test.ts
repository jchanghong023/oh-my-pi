import * as path from "node:path";
import { git, initGitProject, saveTaskModelConfig } from "../helpers/project";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, saveModels, submit } from "../terminal-interaction/fixture";

async function leaveLocalChanges(t: Context, cwd: string, label: string) {
	await Bun.write(path.join(cwd, "tracked.txt"), `${label} staged\n`);
	await git(t, cwd, "add", "tracked.txt");
	await Bun.write(path.join(cwd, "tracked.txt"), `${label} unstaged\n`);
	await Bun.write(path.join(cwd, "untracked.txt"), `${label} untracked\n`);
}

async function checkLocalChanges(t: Context, cwd: string, label: string) {
	t.equal(await git(t, cwd, "show", ":tracked.txt"), `${label} staged`);
	t.equal(await Bun.file(path.join(cwd, "tracked.txt")).text(), `${label} unstaged\n`);
	t.equal(await Bun.file(path.join(cwd, "untracked.txt")).text(), `${label} untracked\n`);
	t.equal(await git(t, cwd, "status", "--porcelain"), "MM tracked.txt\n?? untracked.txt");
}

export default [
	test("切换模型后会话详情仍标明上次请求的模型、传输和正文大小", async (t: Context) => {
		await localModel(t, () => ({ content: "Session transport recorded." }));
		const ui = await openEditor(t, ["--no-session", "--no-title"]);
		await ui.resize(150, 80);
		await ui.wait("Plain Fixture");
		await submit(ui, "Send a short reply.");
		await ui.wait("Session transport recorded.");
		await submit(ui, "/model acceptance/reason-fixture");
		await ui.wait("Reason Fixture");
		await submit(ui, "/session");
		const report = await ui.wait(/Uploaded body:\s+\d/);
		t.check(report.includes("Model: reason-fixture"), "当前选择为新模型", report);
		t.check(report.includes("Last request model: acceptance/plain-fixture"), "上次请求仍属于原模型", report);
		t.check(report.includes("Transport: sse"), "上次请求使用 SSE", report);
		t.check(report.includes("Compression: none"), "上次请求未压缩", report);
		t.check(/Original body:\s+\d/.test(report), "显示原始正文大小", report);
	}),
	test("工作树切换复用原目录，新分支从干净提交创建且不带走两端改动", async (t: Context) => {
		await saveModels(t);
		await initGitProject(t, "source-branch", { "tracked.txt": "committed\n" });
		const existing = path.join(t.dir, "existing-linked");
		const base = path.join(t.env.HOME, "managed-worktrees");
		const config = path.join(t.dir, "worktree.yml");
		await Bun.write(config, "isolation:\n  backend: rcopy\n");
		await git(t, t.cwd, "branch", "saved-tip");
		await git(t, t.cwd, "worktree", "add", "-b", "existing-branch", existing);
		await Bun.write(path.join(existing, "target-head.txt"), "Only in the target branch's commit.\n");
		await git(t, existing, "add", "target-head.txt");
		await git(t, existing, "commit", "-m", "target branch change");
		const initial = await git(t, existing, "rev-parse", "HEAD");
		await leaveLocalChanges(t, t.cwd, "source");
		await leaveLocalChanges(t, existing, "target");
		const ui = await openEditor(t, ["--config", config], { OMP_WORKTREE_DIR: "  ~\\managed-worktrees  " });
		await ui.wait("Plain Fixture");

		t.step("复用目标的工作树并切换会话目录");
		await submit(ui, "/wt existing-branch");
		await ui.wait(/Reused worktree.*existing-linked/);
		await submit(ui, "/dirs");
		const reused = await ui.wait(/Workspace Directories[\s\S]*existing-linked/);
		t.check(/Workspace Directories[\s\S]*existing-linked/.test(reused), "当前工作目录是既有目标", reused);
		await checkLocalChanges(t, t.cwd, "source");
		await checkLocalChanges(t, existing, "target");

		t.step("新分支使用显式工作树根，从目标树当前提交创建");
		await submit(ui, "/wt fresh-branch");
		await ui.wait(/Moved to worktree.*managed-worktrees/);
		const listing = await git(t, t.cwd, "worktree", "list", "--porcelain");
		const group = listing.split(/\r?\n\r?\n/).find(entry => entry.includes("branch refs/heads/fresh-branch"));
		const created = group?.match(/^worktree (.+)$/m)?.[1]?.trim();
		const relative = created ? path.relative(base, created) : "";
		t.check(
			created && relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..",
			"新树位于显式工作树根下",
			listing,
		);
		t.equal(await git(t, created, "rev-parse", "HEAD"), initial);
		t.equal(await git(t, created, "status", "--porcelain"), "");
		t.equal(await Bun.file(path.join(created, "tracked.txt")).text(), "committed\n");
		t.equal(await Bun.file(path.join(created, "target-head.txt")).text(), "Only in the target branch's commit.\n");
		await checkLocalChanges(t, t.cwd, "source");
		await checkLocalChanges(t, existing, "target");

		t.step("已有分支没有工作树时从该分支的提交签出，而不是重建分支");
		await submit(ui, "/wt saved-tip");
		await ui.wait(/Moved to worktree.*saved-tip[\s\S]*started from the branch tip/);
		const savedListing = await git(t, t.cwd, "worktree", "list", "--porcelain");
		const saved = savedListing
			.split(/\r?\n\r?\n/)
			.find(entry => entry.includes("branch refs/heads/saved-tip"))
			?.match(/^worktree (.+)$/m)?.[1]
			?.trim();
		t.check(saved, "已有分支已签出到独立工作树", savedListing);
		t.equal(await git(t, saved, "rev-parse", "HEAD"), await git(t, t.cwd, "rev-parse", "HEAD"));
		t.equal(await git(t, saved, "status", "--porcelain"), "");
	}),
	test("并发上限只改当前会话，拒绝越界并恢复配置值", async t => {
		const agent = await saveModels(t);
		const config = path.join(agent, "config.yml");
		await Bun.write(config, "task:\n  maxConcurrency: 8\n");
		const ui = await openEditor(t, ["--no-session"]);
		await ui.wait("Plain Fixture");
		const report = async (arg: string, expected: number) => {
			await submit(ui, `/maxconcurrency${arg ? ` ${arg}` : ""}`);
			const footer = await ui.wait(new RegExp(`Max concurrent tasks: ${expected}\\b`));
			t.equal(footer.match(/Max concurrent tasks: (\d+)/g)?.at(-1), `Max concurrent tasks: ${expected}`);
		};

		await report("", 8);
		await report("100", 100);
		await report("16", 16);
		for (const arg of ["0", "101", "1.5", "16 32"]) {
			const hint = "Usage: /maxconcurrency [1-100|reset]";
			const warnings = (await ui.screen()).split(hint).length;
			await submit(ui, `/maxconcurrency ${arg}`);
			await t.wait(async () => (await ui.screen()).split(hint).length > warnings, `拒绝非法参数 ${arg}`);
			await report("", 16);
		}
		await report("64", 64);
		await report("reset", 8);
		await report("reset", 8);
		await report("1", 1);
		await submit(ui, "/new");
		await t.wait(async () => !(await ui.screen()).includes("Max concurrent tasks: 1"), "旧会话状态已清除");
		await report("", 8);
		await ui.close();
		const settings = Bun.YAML.parse(await Bun.file(config).text()) as { task?: { maxConcurrency?: number } };
		t.equal(settings.task?.maxConcurrency, 8);
	}),
	test("无改动时的并发查询保留不限并发配置，临时设置后可以恢复", async t => {
		const agent = await saveModels(t);
		await Bun.write(path.join(agent, "config.yml"), "task:\n  maxConcurrency: 0\n");
		const ui = await openEditor(t, ["--no-session"]);
		await ui.wait("Plain Fixture");
		await submit(ui, "/maxconcurrency");
		await ui.wait("Max concurrent tasks: Unlimited");
		await submit(ui, "/maxconcurrency 2");
		await ui.wait("Max concurrent tasks: 2");
		await submit(ui, "/maxconcurrency reset");
		const result = await ui.wait("Max concurrent tasks: Unlimited");
		t.equal(result.match(/Max concurrent tasks: (?:Unlimited|\d+)/g)?.at(-1), "Max concurrent tasks: Unlimited");
	}),
	test("交互标注审查将真实差异与用户文件批注交给审查模型", async (t: Context) => {
		const note = "Check the annotated value boundary.";
		const oldLine = "annotate-original-value";
		const newLine = "annotate-replacement-value";
		const reply = "Received the annotated diff.";
		let prompt = "";
		await localModel(t, request => {
			const annotated = request.messages
				.filter(message => message.role === "user")
				.map(message => modelText(message.content))
				.find(text => text.includes(note));
			if (annotated === undefined) return { content: "No annotation received." };
			prompt = annotated;
			t.capture(
				"annotated wire user messages",
				JSON.stringify(request.messages.filter(message => message.role === "user")),
			);
			return { content: reply };
		});
		await initGitProject(t, "source-branch", { "annotated.txt": `${oldLine}\n` });
		await Bun.write(path.join(t.cwd, "annotated.txt"), `${newLine}\n`);
		const ui = await openEditor(t, ["--no-session", "--no-title"]);
		await ui.wait("Plain Fixture");
		await submit(ui, "/annotate code-review");
		await ui.wait("Review uncommitted changes");
		await ui.keys("down");
		await ui.keys("enter");
		const diff = await ui.wait(newLine);
		t.check(diff.includes(oldLine) && diff.includes("annotated.txt"), "标注窗口显示实际文件和修改前后内容", diff);
		await ui.keys("shift+a");
		await ui.type(note);
		await ui.wait(note);
		await ui.keys("enter");
		await ui.keys("shift+tab");
		await ui.keys("up");
		await ui.keys("enter");
		await ui.wait(reply);
		t.check(
			prompt.includes(note) &&
				prompt.includes("annotated.txt") &&
				prompt.includes(`-${oldLine}`) &&
				prompt.includes(`+${newLine}`),
			"继续交互标注审查时模型收到文件批注及原始差异，而不只是统计",
			prompt,
		);
	}),
	test("分支审查给出的 Git 范围可执行且不包含基准分支独有改动", async (t: Context) => {
		let range = "";
		await localModel(t, request => {
			const review = request.messages
				.filter(message => message.role === "user")
				.map(message => modelText(message.content))
				.join("\n");
			const refs = review.match(/Reviewing changes between `([^`]+)` and `([^`]+)`/);
			const template = review.match(/git diff -M (<base>\S+<head>) -- <paths>/);
			if (refs && template) range = template[1].replace("<base>", refs[1]).replace("<head>", refs[2]);
			return { content: "Branch review received." };
		});
		await initGitProject(t, "source-branch", { "a.txt": "original\n" });
		await git(t, t.cwd, "branch", "main");
		for (const branch of ["main", "source-branch"]) {
			await git(t, t.cwd, "checkout", branch);
			await Bun.write(path.join(t.cwd, "a.txt"), `${branch} change\n`);
			await git(t, t.cwd, "commit", "-am", branch);
		}
		const ui = await openEditor(t, ["--no-session", "--no-title"]);
		await ui.wait("Plain Fixture");
		await submit(ui, "/review");
		await ui.wait("Review against a base branch");
		await ui.keys("enter");
		await ui.wait("Select base branch to compare against");
		await ui.type("main");
		await ui.keys("enter");
		await ui.wait("Branch review received.");
		t.check(range, "获得分支审查命令的范围参数", range);
		const diff = await git(t, t.cwd, "diff", "-M", range, "--", "a.txt");
		t.check(
			diff.includes("-original") && diff.includes("+source-branch change") && !diff.includes("main change"),
			"审查命令只返回当前分支相对共同祖先的修改",
			diff,
		);
	}),
	test("审查未提交改动只让主模型分派文件，由审查员读取所分配的差异", async (t: Context) => {
		const assignment = "Review assigned file a.txt only.";
		let review = "";
		let reviewerDiff = "";
		const agent = await localModel(t, request => {
			const toolResults = request.messages.filter(message => message.role === "tool");
			const texts = request.messages.map(message => JSON.stringify(message.content) ?? "");
			if (texts.some(text => text.includes(assignment))) {
				const evidence = toolResults
					.map(message => JSON.stringify(message.content))
					.find(text => text?.includes("a-replaced-sentinel"));
				if (!toolResults.length) {
					return invokeTool("review-file-a", "bash", {
						intent: "Reading assigned file diff",
						command: "git diff -M HEAD -- a.txt",
					});
				}
				if (evidence && toolResults.length === 1) {
					reviewerDiff = evidence;
					return invokeTool("finish-review", "yield", {
						data: { overall_correctness: "correct", explanation: "Reviewed the assigned file.", confidence: 1 },
					});
				}
				return { content: "Reviewer completed." };
			}
			const prompt = request.messages.find(
				message => message.role === "user" && JSON.stringify(message.content)?.includes("Code Review Request"),
			);
			if (!prompt || toolResults.length) return { content: "Accepted local review request." };
			review = typeof prompt.content === "string" ? prompt.content : (JSON.stringify(prompt.content) ?? "");
			return invokeTool("dispatch-review", "task", {
				intent: "Assigning review of a.txt",
				context: "Read the assigned path from the review checkout.",
				tasks: [
					{
						agent: "reviewer",
						name: "review-file-a",
						task: assignment,
						solutionSpace: "Report without changing files.",
					},
				],
			});
		});
		await saveTaskModelConfig(agent);
		await initGitProject(t, "source-branch", { "a.txt": "a-original-sentinel\n", "b.txt": "b-kept\n" });
		await Bun.write(path.join(t.cwd, "a.txt"), "a-replaced-sentinel\n");
		await Bun.write(path.join(t.cwd, "b.txt"), "b-kept\nb-added-one-sentinel\nb-added-two-sentinel\n");
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "review-sessions")]);
		await ui.wait("Plain Fixture");
		await submit(ui, "/review");
		await ui.wait("Review uncommitted changes");
		await ui.keys("down");
		await ui.keys("enter");
		await ui.wait("Accepted local review request.");
		await t.wait(() => reviewerDiff.length > 0, "子代理调用真实 Git 并收到它自己的文件差异", 10_000);

		t.check(
			review.includes("Reviewing uncommitted changes") &&
				/a\.txt\s*\|\s*\+1\/-1/.test(review) &&
				/b\.txt\s*\|\s*\+2\/-0/.test(review) &&
				review.includes("+3/-1 lines"),
			"主模型收到真实变更范围和每个文件的增删统计",
			review,
		);
		t.check(
			review.includes('agent: "reviewer"') && review.includes("git diff -M HEAD -- <paths>"),
			"派工说明指向审查员读取被分配的文件",
			review,
		);
		t.check(
			!/original-sentinel|replaced-sentinel|added-\w+-sentinel|<diff>|Diff Previews/.test(review),
			"主模型未收到差异正文或预览",
			review,
		);
		t.check(
			reviewerDiff.includes("-a-original-sentinel") &&
				reviewerDiff.includes("+a-replaced-sentinel") &&
				!reviewerDiff.includes("b-added-"),
			"审查员看到所分配文件的真实增删，不读取另一个文件",
			reviewerDiff,
		);
	}),
];
