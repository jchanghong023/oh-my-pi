import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { localModel, modelReply } from "./cli-model-fixture";

export default [
	test("Windows 方案模式识别磁盘文档根和固定文件名的不同大小写", async (t: Context) => {
		const document = path.join(t.cwd, "Docs", "Areq", "IR-25", "SR-001", "proposal.md");
		const requirements = path.join(t.cwd, "Docs", "Areq", "IR-25", "requirements.md");
		const forbidden = path.join(t.cwd, "Docs", "Areq", "IR-25", "SR-001", "not-approved.md");
		const original = "# IR-25 existing requirements\n";
		const proposal = "# Accepted path with a different case\n";
		await Bun.write(requirements, original);
		const turns = [
			{ name: "read", args: { path: "docs/areq/IR-25/requirements.md" } },
			{ name: "write", args: { path: "docs/areq/IR-25/SR-001/PROPOSAL.MD", content: proposal } },
			{ name: "write", args: { path: "docs/areq/IR-25/SR-001/NOT-APPROVED.MD", content: "must not be written\n" } },
		];
		const fixture = await localModel(t, chat => {
			const index = chat.messages.filter(message => message.role === "tool").length;
			const turn = turns[index];
			return turn
				? modelReply("", { ...turn, id: `call_document_${index}` })
				: modelReply("DOCUMENT_CASE_FIXTURE_DONE");
		});
		const ui = await terminal(t, [...fixture.args, "--no-session"], { cols: 120, rows: 38 });
		await ui.wait(/fixture/i);
		t.step("从真实终端进入方案模式，读取现有 IR、保存大写固定文件，并尝试一个非固定文件名");
		await ui.type("/solution Use IR-25 and save the approved proposal for SR-001");
		await ui.keys("enter");
		await ui.wait("DOCUMENT_CASE_FIXTURE_DONE");
		t.equal(await Bun.file(document).text(), proposal);
		t.equal(await Bun.file(requirements).text(), original);
		t.equal(await Bun.file(forbidden).exists(), false);
		const finalTools = fixture.requests.at(-1)?.messages.filter(message => message.role === "tool");
		t.check(
			finalTools?.length === turns.length,
			"三个请求均实际走到工具并返回结果，不靠模型声称写入成功",
			finalTools,
		);
	}),
];
