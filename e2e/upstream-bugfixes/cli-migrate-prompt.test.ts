import * as path from "node:path";
import { type Context, test } from "../helpers/suite";

export default ["@../index", "../@first"].map(metadata =>
	test(`迁移脚本拒绝外层循环元数据 ${metadata} 且不覆盖原文件`, async (t: Context) => {
		const file = path.join(t.cwd, "outer-metadata.md");
		const source = `标题\r\n{{#each groups}}{{#each items}}{{${metadata}}}{{/each}}{{/each}}\r\n`;
		await Bun.write(file, source);
		t.step("用 --write 迁移包含外层循环元数据的真实文件");
		const result = await t.run([process.execPath, path.join(t.root, "scripts/migrate-prompt.ts"), "--write", file]);
		t.check(
			result.code === 1 && result.stderr.includes(`cannot migrate outer loop metadata '${metadata}'`),
			"退出码 1 并指出不能迁移的外层引用",
			result,
		);
		t.check(result.stderr.includes(`${file}:2:`), "错误指出原文件的第 2 行", result.stderr);
		t.equal(await Bun.file(file).text(), source);
	}),
);
