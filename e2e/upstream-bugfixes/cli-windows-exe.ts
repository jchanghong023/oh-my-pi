import * as path from "node:path";
import type { Context } from "../helpers/suite";

/** Build only the ephemeral Windows executable used in place of an external tool. */
export async function windowsExecutableFixture(t: Context, name: string, code: string): Promise<string> {
	const compiler = path.join(t.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
	if (!(await Bun.file(compiler).exists()))
		t.block(`需要 Windows .NET Framework 自带的 csc.exe 创建独立 ${name}.exe 夹具`);
	const bin = path.join(t.dir, "fixture-bin");
	const source = path.join(bin, `${name}.cs`);
	await Bun.write(source, code);
	const built = await t.run([compiler, "/nologo", `/out:${path.join(bin, `${name}.exe`)}`, source]);
	t.check(built.code === 0, `在临时目录创建受控的 ${name}.exe`, built);
	return bin;
}
