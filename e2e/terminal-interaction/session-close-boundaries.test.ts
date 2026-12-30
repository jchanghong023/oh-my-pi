import { type Context, test } from "../helpers/suite";
import { localModel, openEditor, submit } from "./fixture";

export default [
	test("退出时保存正在录制的会话", async (t: Context) => {
		await localModel(t, () => ({ content: "Recorded reply RC-301." }));
		const ui = await openEditor(t, ["--no-session"], { TMP: t.dir, TEMP: t.dir });
		await ui.wait("Plain Fixture");
		await submit(ui, "/record");
		await ui.wait("Recording to ");
		await submit(ui, "Summarize ticket RC-301");
		await ui.wait("Recorded reply RC-301.");
		await submit(ui, "/quit");
		await t.wait(async () => {
			for await (const file of new Bun.Glob("omp-recordings/*.ompcast").scan({ cwd: t.dir, absolute: true }))
				if ((await Bun.file(file).text()).includes("RC-301")) return true;
			return false;
		}, "退出时录制文件包含本轮回复");
		const files = await Array.fromAsync(
			new Bun.Glob("omp-recordings/*.ompcast").scan({ cwd: t.dir, absolute: true }),
		);
		t.equal(files.length, 1);
		t.check((await Bun.file(files[0]!).text()).includes("RC-301"), "录制文件包含本轮回复", files);
	}),
];
