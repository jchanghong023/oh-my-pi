import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { companySettings, fence, reply, service } from "./fixtures";

export default [
	test("公司提交预演使用默认提交角色生成提交说明", async (t: Context) => {
		if (!Bun.which("git", { PATH: t.env.PATH })) t.block("提交预演夹具需要 git 可执行文件");
		const server = service(t, request => reply(request, "# feat: added report export"));
		const proxy = await fence(t, server.origin);
		const git = async (...args: string[]) => {
			const run = await t.run(["git", ...args], { cwd: t.cwd });
			t.check(run.code === 0, `git ${args[0]} 成功`, run);
		};
		await git("init", "-q");
		await Bun.write(path.join(t.cwd, "report.ts"), "export const report = 'report-837';\n");
		await git("add", "report.ts");
		const env = { ...proxy, ...(await companySettings(t, server.origin)) };
		const args = ["commit", "--dry-run", "--no-changelog"];
		const run = await t.cli([...args, "--legacy"], { env });
		t.check(run.code === 0 && run.stdout.includes("added report export"), "成功生成提交说明", run);
		t.equal(
			server.requests.map(request => [request.body.model, request.body.reasoning_effort]),
			[["Qwen3.6-35B-A3B", "low"]],
		);
	}),
];
