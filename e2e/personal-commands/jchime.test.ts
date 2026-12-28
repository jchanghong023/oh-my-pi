import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, submit } from "../terminal-interaction/fixture";

export default [
	test("Windows 输入法排查先确认目标，不执行恢复", async (t: Context) => {
		const symptoms = "中文候选框未显示，验收症状";
		const platform = "Acceptance IME platform: win32";
		const notice = "当前终端是 Windows，不尝试恢复。请先确认目标 Linux 终端和操作权限。";
		let instruction = "";
		let observedPlatform = "";
		let requestedProbe = false;
		await localModel(t, request => {
			const submitted = request.messages
				.filter(entry => entry.role === "user")
				.map(entry => modelText(entry.content))
				.find(text => text.includes(symptoms));
			if (submitted === undefined) return { content: "Background fixture request." };
			instruction = submitted;
			const result = request.messages.find(entry => entry.role === "tool");
			if (!result) {
				if (requestedProbe) return { content: "Background fixture request." };
				requestedProbe = true;
				return invokeTool("ime-platform", "bash", {
					intent: "Checking runtime platform without changing settings",
					command: "bun -e \"console.log('Acceptance IME platform: ' + process.platform)\"",
				});
			}
			observedPlatform = JSON.stringify(result.content) ?? "";
			return {
				content: observedPlatform.includes(platform) ? notice : "Could not confirm the diagnostic platform.",
			};
		});
		const ui = await openEditor(t, ["--no-session", "--tools", "bash"]);
		await ui.wait("Plain Fixture");
		await submit(ui, `/jchime ${symptoms}`);
		await ui.wait(notice);
		t.check(
			instruction.includes(symptoms) &&
				/确认前[^\n]*NEVER 修改配置/.test(instruction) &&
				instruction.includes("权限未确认时") &&
				instruction.includes("Windows 本机输入法或客户端故障不在此恢复范围内"),
			"实际模型请求保留症状、双重确认和 Windows 恢复边界",
			instruction,
		);
		t.check(observedPlatform.includes(platform), "真实只读工具返回 Windows 平台结果", observedPlatform);
	}),
];
