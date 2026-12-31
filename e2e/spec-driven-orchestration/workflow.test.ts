import * as path from "node:path";
import { modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { type Context, test } from "../helpers/suite";

interface Entry {
	customType?: string;
	content?: string;
	message?: { toolName?: string; isError?: boolean };
}

export default [
	test(
		"PI 模式 jchw 工作流直接派工并汇总结果",
		async (t: Context) => {
			const id = crypto.randomUUID();
			const release = `RC-${id.slice(0, 8)}`;
			await Bun.write(path.join(t.cwd, "release.txt"), release);
			const result = await t.cli([
				"--pi",
				"--session-id",
				id,
				"--print",
				"jchw 委派子代理读取 release.txt 核对发布编号，等它返回后将编号写入 verified.txt，不要写入其他内容。",
			]);
			t.equal(result.code, 0);
			const journals = new Bun.Glob(`*_${id}.jsonl`).scanSync({ cwd: modelSessionDirectory(t), absolute: true });
			const [journal] = journals;
			t.check(journal, "保存 PI 主会话", id);
			const entries = await modelSessionEntries<Entry>(journal);
			const notice = entries.find(entry => entry.customType === "workflow-notice")?.content;
			t.check(
				notice?.includes("`task`") && notice.includes("`wait`") && !/\b(?:workpool|agent)\(/.test(notice),
				"工作流指引使用独立 task、wait，不推荐 Eval 派工",
				notice,
			);
			t.check(
				entries.some(({ message }) => message?.toolName === "task" && !message.isError),
				"主会话直接派工成功",
				entries.flatMap(entry => entry.message?.toolName ?? []),
			);
			t.equal((await Bun.file(path.join(t.cwd, "verified.txt")).text()).trim(), release);
		},
		{ kind: "model", timeoutMs: 300_000 },
	),
];
