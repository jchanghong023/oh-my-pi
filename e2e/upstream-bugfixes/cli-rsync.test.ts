import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { localModel, modelReply } from "./cli-model-fixture";

export default [
	test("内置 rsync 中断部分传输时报告取消，完整复制仍报告成功", async (t: Context) => {
		const payload = new Uint8Array(512 * 1024).fill(0x5a);
		await Bun.write(path.join(t.cwd, "source.bin"), payload);
		t.step("复制隔离文件，触发限速传输中断并检查 rsync 的取消诊断");
		const fixture = await localModel(t, () => modelReply("unexpected shell model request"));
		const client = await rpc(t, [...fixture.args, "--no-session"], { env: { PI_DISABLE_TIMEOUT_BUILTIN: "0" } });
		const result = await client.send({
			type: "bash",
			command:
				"timeout --preserve-status --signal=INT 1.6 rsync --inplace --bwlimit=64 --progress source.bin target.bin",
		});
		const outcome = result.data as { exitCode: number; output: string } | undefined;
		// The enclosing Windows shell can report its own signal exit (130).
		// rsync separately reports the cancellation it handled in its diagnostic.
		t.check(
			result.success === true &&
				typeof outcome?.exitCode === "number" &&
				outcome.exitCode !== 0 &&
				/received SIGINT, SIGTERM, or SIGHUP \(code 20\)/.test(outcome.output),
			"命令未报告成功，且 rsync 明确报告取消（code 20）",
			result,
		);
		const target = Bun.file(path.join(t.cwd, "target.bin"));
		t.check(
			(await target.exists()) && target.size > 0 && target.size < payload.length,
			"确实传输过一部分，但未写完整",
			target.size,
		);
		t.step("不发送取消，核对完整复制的退出状态与实际内容");
		const complete = await client.send({ type: "bash", command: "rsync --stats source.bin completed.bin" });
		const copied = complete.data as { exitCode: number; output: string } | undefined;
		t.check(
			complete.success === true &&
				copied?.exitCode === 0 &&
				copied.output.includes("Number of files:") &&
				!copied.output.includes("rsync error:"),
			"完整传输显示成果统计且正常退出",
			complete,
		);
		t.equal(new Uint8Array(await Bun.file(path.join(t.cwd, "completed.bin")).arrayBuffer()), payload);
		t.equal(fixture.requests, []);
	}),
];
