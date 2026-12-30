import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { localModel, modelReply } from "./cli-model-fixture";

export default [
	test("内置 rsync 复制文件并显示传输统计", async (t: Context) => {
		const payload = new Uint8Array(4096).fill(0x5a);
		await Bun.write(path.join(t.cwd, "source.bin"), payload);
		const fixture = await localModel(t, () => modelReply("unexpected shell model request"));
		const client = await rpc(t, [...fixture.args, "--no-session"]);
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
