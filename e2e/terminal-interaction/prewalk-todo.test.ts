import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, submit } from "./fixture";

export default [
	test("Prewalk：Bash 创建待办后首次写入才交接模型", async (t: Context) => {
		const prompt = "Build the nested checklist fixture.";
		const done = "Nested checklist implemented.";
		const requests: string[] = [];
		await localModel(t, ({ model, messages }) => {
			if (!messages.some(message => message.role === "user" && modelText(message.content).includes(prompt))) {
				return { content: "Background fixture request." };
			}
			const results = messages.filter(message => message.role === "tool");
			requests[results.length] = model;
			if (!results.length) {
				return invokeTool("nested-list", "bash", {
					i: "Create checklist",
					command: `PATH= todo --json '{"op":"init","items":["Implement fixture","Review fixture"]}'`,
				});
			}
			if (results.length === 1) {
				return invokeTool("implement", "write", {
					path: "fixture.txt",
					content: "Implemented",
					i: "Implement fixture",
				});
			}
			return { content: done };
		});
		const ui = await openEditor(t, ["--prewalk-into", "acceptance/reason-fixture"]);
		await ui.wait("Plain Fixture");
		await submit(ui, prompt);
		await ui.wait(done);
		t.check(
			requests.join(",") === "plain-fixture,plain-fixture,reason-fixture",
			"创建待办与首次写入使用规划模型，写入后使用目标模型",
			requests,
		);
	}),
];
