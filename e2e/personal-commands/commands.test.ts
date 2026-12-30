import * as path from "node:path";
import { git, initGitProject } from "../helpers/project";
import { type Context, test } from "../helpers/suite";
import { localModel, modelText, openEditor, saveModels, submit } from "../terminal-interaction/fixture";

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
		const ui = await openEditor(t, ["--config", config], { OMP_WORKTREE_DIR: "~\\managed-worktrees" });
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
	test("并发上限只改当前会话，可恢复配置值且不影响新会话", async t => {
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
		await report("16", 16);
		await report("reset", 8);
		await report("4", 4);
		await submit(ui, "/new");
		await t.wait(async () => !(await ui.screen()).includes("Max concurrent tasks: 4"), "旧会话状态已清除");
		await report("", 8);
		await ui.close();
		const settings = Bun.YAML.parse(await Bun.file(config).text()) as { task?: { maxConcurrency?: number } };
		t.equal(settings.task?.maxConcurrency, 8);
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
];
