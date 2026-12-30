import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { localModel, openEditor, submit } from "./fixture";

export default [
	test("内网默认不查询终端状态，手动命名仍更新终端标题", async (t: Context) => {
		const reply = "Intranet terminal status reply.";
		await localModel(t, () => ({ content: reply }));
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "sessions")], { OMP_OFFLINE: "1" });
		await ui.wait("Plain Fixture");
		await submit(ui, "Outline the migration plan.");
		await ui.wait(reply);
		const name = "Acceptance Intranet Terminal Title";
		await submit(ui, `/rename ${name}`);
		await ui.wait(`Session renamed to "${name}".`);
		const title = await ui.waitOsc(0, new RegExp(name));
		t.check(title.includes(name), "真实终端收到手动名称", title);
		t.equal(ui.osc(7501), []);
	}),
];
