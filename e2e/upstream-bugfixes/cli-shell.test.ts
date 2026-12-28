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
			"export PATH='E:\\keep one;H:\\exact;H:exact;I:\\rm\\sub;K:\\double;\\\\srv\\share;F:\\drop;G:\\keep two' MANPATH='F:\\man'\n" +
				"PATH_add bin 'D:/tools/../tools/bin' '/d/msys tools' '/mnt/f/mnt tools'\n" +
				"PATH_rm 'F:*drop' 'H:\\exact' 'I:\\rm\\*' 'K:\\\\double' '\\\\srv\\share'\n" +
				"export EXTRA_PATH='D:\\old;G:\\drop;G:\\other'\n" +
				"path_add EXTRA_PATH 'E:\\new'\n" +
				"path_rm EXTRA_PATH '*drop'\n" +
				"MANPATH_add 'D:/man'\n",
		);
		await Bun.write(
			path.join(env.XDG_CONFIG_HOME, "direnv", "direnv.toml"),
			`[whitelist]\nexact = [${JSON.stringify(cwd)}]\n`,
		);
		const fixture = await localModel(t, () => modelReply("unexpected Bash model request"));
		const client = await rpc(t, [...fixture.args, "--no-session"], { env, cwd });
		t.step("在独立会话执行 Bash，读取由已批准 .envrc 提供给 Bash 的真实环境");
		const result = await client.send({ type: "bash", command: 'printf \'%s\\n\' "$PATH" "$EXTRA_PATH" "$MANPATH"' });
		const data = result.data as { exitCode?: number; output?: string } | undefined;
		t.check(
			result.success === true && data?.exitCode === 0 && typeof data.output === "string",
			"Bash 成功读到环境",
			result,
		);
		const changes = data.output.trimEnd().split(/\r?\n/);
		t.equal(changes[0]?.split(";"), [
			path.join(cwd, "bin"),
			"D:\\tools\\bin",
			"D:\\msys tools",
			"F:\\mnt tools",
			"E:\\keep one",
			"H:exact",
			"G:\\keep two",
		]);
		t.equal(changes[1]?.split(";"), ["E:\\new", "D:\\old", "G:\\other"]);
		t.equal(changes[2]?.split(";"), ["D:\\man", "F:\\man"]);
		t.equal(fixture.requests, []);
	}),
	test("Windows 内置 sed 报告目录操作数而不是拒绝访问", async (t: Context) => {
		await fs.mkdir(path.join(t.cwd, "operand-dir"));
		await Bun.write(path.join(t.cwd, "input.txt"), "value\n");
		t.step("先读取合法文件，再读取一个目录");
		const result = await t.cli(["bash", "-c", "sed -n p input.txt operand-dir"]);
		t.check(
			result.code === 4 && result.stderr.includes("sed: read error on operand-dir: Is a directory"),
			"退出码 4 并指出操作数是目录，而非权限错误",
			result,
		);
		t.equal(result.stdout.replaceAll("\r\n", "\n"), "value\n");
	}),
];
