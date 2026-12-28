import { type Context, test } from "../helpers/suite";

export default [
	test("进程查询使用启动目录解析的相对 daemon 路径，不在后台工作目录重新解析", async (t: Context) => {
		const env = { OMP_DAEMON_DIR: "relative-run", OMP_DAEMON_IDLE_GRACE_MS: "500" };
		const unit = "fixture-no-such-unit";
		t.step("从独立项目查找一个不存在的本地后台进程，强制启动该项目专用 daemon");
		const result = await t.cli(["ps", "info", unit], { env });
		t.check(
			result.code === 1 && result.stderr.includes(`No unit named ${unit}.`),
			"已连接 daemon 并获得无此进程的业务诊断，而不是连接超时",
			result,
		);
	}),
];
