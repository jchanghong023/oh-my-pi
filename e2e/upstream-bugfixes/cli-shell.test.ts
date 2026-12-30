import * as fs from "node:fs/promises";
import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { localModel, modelReply } from "./cli-model-fixture";

export default [
	test("Windows direnv 添加和移除路径时保留盘符、分隔符与顺序", async (t: Context) => {
		const cwd = await fs.realpath(t.cwd);
		const env = {
			XDG_CONFIG_HOME: path.join(t.dir, "direnv-config"),
			XDG_DATA_HOME: path.join(t.dir, "direnv-data"),
			XDG_CACHE_HOME: path.join(t.dir, "direnv-cache"),
		};
		await Bun.write(
			path.join(cwd, ".envrc"),
			"export PATH='C:\\tools;D:\\old;E:\\shared bin'\nPATH_add bin\nPATH_rm 'D:\\old'\n",
		);
		await Bun.write(
			path.join(env.XDG_CONFIG_HOME, "direnv", "direnv.toml"),
			`[whitelist]\nexact = [${JSON.stringify(cwd)}]\n`,
		);
		const fixture = await localModel(t, () => modelReply("unexpected Bash model request"));
		const client = await rpc(t, [...fixture.args, "--no-session"], { env, cwd });
		t.step("在独立会话执行 Bash，读取由已批准 .envrc 提供给 Bash 的真实环境");
		const result = await client.send({ type: "bash", command: 'echo "$PATH"' });
		const data = result.data as { exitCode?: number; output?: string } | undefined;
		t.check(
			result.success === true && data?.exitCode === 0 && typeof data.output === "string",
			"Bash 成功读到环境",
			result,
		);
		t.equal(data.output.trimEnd().split(";"), [path.join(cwd, "bin"), "C:\\tools", "E:\\shared bin"]);
		t.equal(fixture.requests, []);
	}),
];
