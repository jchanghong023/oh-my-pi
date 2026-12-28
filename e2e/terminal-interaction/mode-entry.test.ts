import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, submit } from "./fixture";

export default [
	test("需求模式等待本轮工具收尾时执行 /new，新会话不继承正在进入的模式", async (t: Context) => {
		let started = false;
		let aborting = false;
		const release = Promise.withResolvers<void>();
		const gate = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 0,
			async fetch(request) {
				const name = new URL(request.url).pathname;
				if (name === "/waiting") {
					started = true;
					await release.promise;
					return new Response(null, { status: 204 });
				}
				if (name === "/abort") {
					aborting = true;
					return new Response(null, { status: 204 });
				}
				return new Response(null, { status: 404 });
			},
		});
		t.defer(() => {
			release.resolve();
			gate.stop(true);
		});
		await Bun.write(
			path.join(t.cwd, ".omp", "extensions", "mode-entry-gate.ts"),
			`
export default function(pi) {
  pi.registerTool({
    name: "acceptance_entry_gate", label: "Acceptance entry gate", description: "Wait at a disposable acceptance boundary.",
    parameters: { type: "object", properties: {} },
    async execute(_id, _input, signal) {
	      signal?.addEventListener("abort", () => { void fetch(${JSON.stringify(new URL("/abort", gate.url).href)}).catch(() => {}); }, { once: true });
	      await fetch(${JSON.stringify(new URL("/waiting", gate.url).href)});
      return { content: [{ type: "text", text: "Acceptance tool resumed." }], details: {} };
    },
  });
}`,
		);
		const initial = "Start the acceptance mode-entry fixture tool.";
		await localModel(t, ({ messages }) => {
			if (messages.some(message => message.role === "tool")) return { content: "Acceptance first turn ended." };
			if (messages.some(message => message.role === "user" && modelText(message.content).includes(initial))) {
				return invokeTool("hold-previous-turn", "acceptance_entry_gate", {});
			}
			return { content: "Mode-entry new session reply." };
		});
		const sessions = path.join(t.dir, "sessions");
		const ui = await openEditor(t, ["--session-dir", sessions]);
		await ui.wait("Plain Fixture");
		await submit(ui, initial);
		await t.wait(() => started, "普通会话的测试工具正在运行");
		await submit(ui, "/requirements");
		await t.wait(() => aborting, "模式进入已取消旧轮但工具仍在收尾", 5_000);
		const crossing = await ui.screen();
		t.check(!crossing.includes("/requirements mode enabled."), "工具收尾期间模式尚不能完成进入", crossing);
		const draft = /╰[^\n]* \/new\b/;
		await ui.type("/new");
		await ui.wait(draft);
		await ui.keys("enter");
		await t.wait(async () => !draft.test(await ui.screen()), "旧工具尚未释放时终端已经受理 /new");
		const pending = await ui.screen();
		t.check(
			pending.includes(initial) && !pending.includes("/requirements mode enabled."),
			"进入未完成前未提前切换会话",
			pending,
		);
		release.resolve();
		await t.wait(async () => !(await ui.screen()).includes(initial), "模式进入和退出完成后原对话才从屏幕移除");
		await submit(ui, "/requirements");
		const entered = await ui.wait("/requirements mode enabled.");
		t.check(entered.includes("/requirements mode enabled."), "新会话原本没有继承旧工作模式", entered);
		const history = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: sessions, absolute: true }));
		t.check(
			(await Promise.all(history.map(file => Bun.file(file).text()))).some(text => text.includes(initial)),
			"原会话仍保留在磁盘",
			history,
		);
	}),
];
