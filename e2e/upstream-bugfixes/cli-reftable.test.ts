import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { type Context, test } from "../helpers/suite";

export default [
	test("Reftable 可重放补丁拒绝有损文本，独立重放仍保留二进制字节", async (t: Context) => {
		if (!Bun.which("git", { PATH: t.env.PATH })) t.block("Reftable 需要本机 Git 2.45 或更新版本");
		const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(t.dir, "unused.gitconfig") };
		const init = await t.run(["git", "init", "-q", "--initial-branch=main", "--ref-format=reftable"], { env });
		if (init.code !== 0 && /unknown option.*ref-format/i.test(init.stderr))
			t.block("当前 Git 不支持 --ref-format=reftable");
		t.check(init.code === 0, "在隔离项目初始化 Reftable 仓库", init);
		const target = path.join(t.dir, "replay");
		const initial = new Uint8Array([0, 254, 10]);
		const updated = new Uint8Array([0, 255, 10, 128]);
		await Bun.write(path.join(t.cwd, ".gitattributes"), "*.txt -text diff\n*.bin -text -diff\n");
		await Bun.write(path.join(t.cwd, "mixed.txt"), "base\n");
		await Bun.write(path.join(t.cwd, "blob.bin"), initial);
		for (const args of [
			["add", "--", ".gitattributes", "mixed.txt", "blob.bin"],
			["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "baseline"],
			["worktree", "add", "--detach", "-q", target],
		]) {
			const git = await t.run(["git", ...args], { env });
			t.check(git.code === 0, "通过本地 Git 准备基线和独立重放工作树", git);
		}
		await Bun.write(path.join(t.cwd, "mixed.txt"), Uint8Array.from([116, 120, 116, 32, 255, 10]));
		await Bun.write(path.join(t.cwd, "blob.bin"), updated);
		const sdk = pathToFileURL(path.join(t.root, "packages/natives/native/index.js")).href;
		const probe = path.join(t.dir, "replay.ts");
		await Bun.write(
			probe,
			`import { vcsGitDiscover } from ${JSON.stringify(sdk)};
const source = vcsGitDiscover(process.cwd());
const target = vcsGitDiscover(process.argv[2]);
if (!source?.info().isReftable || !target?.info().isReftable) throw new Error("Missing Reftable repo");
const display = await source.diffText({ files: ["mixed.txt"] });
let refused;
let capped;
try { await source.diffText({ binary: true }); } catch (error) { refused = String(error); }
try { await source.diffText({ binary: true, files: ["blob.bin"], maxBytes: 8 }); } catch (error) { capped = String(error); }
const binary = await source.diffText({ binary: true, files: ["blob.bin"] });
const exact = await source.diffText({ binary: true, files: ["blob.bin"], maxBytes: Buffer.byteLength(binary) });
await target.applyPatch(exact, {});
const clean = await target.diffText({ binary: true, files: ["mixed.txt"] });
console.log(JSON.stringify({ display, refused, capped, clean }));
`,
		);
		t.step("从公开 VCS SDK 获取可重放补丁并在独立工作树应用它");
		const result = await t.run([process.execPath, probe, target], { env });
		t.check(result.code === 0, "独立 SDK 进程成功应用合法二进制补丁", result);
		const details = JSON.parse(result.stdout);
		t.check(
			details.display.includes("+txt �") && /not valid UTF-8 and cannot be replayed/.test(details.refused),
			"展示仍可显示替代字符；有损补丁必须明确拒绝",
			details,
		);
		t.check(/exceed|too large|limit/i.test(details.capped), "过小的输出上限不能返回截断补丁", details);
		t.check(details.clean === "", "正常关闭且无差异时返回空补丁，不能误报读取失败", details);
		t.equal(new Uint8Array(await Bun.file(path.join(target, "blob.bin")).arrayBuffer()), updated);
		t.equal(await Bun.file(path.join(target, "mixed.txt")).text(), "base\n");
	}),
];
