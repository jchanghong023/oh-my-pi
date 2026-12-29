import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { runtimeProvider } from "./state-provider";

export default [
	test("Tern 浏览器设置按优先级说明无法打开新标签页时的回退选项", async (t: Context) => {
		const fixture = await runtimeProvider(t, () => {
			throw new Error("查看浏览器设置不应请求模型");
		});
		const ui = await terminal(t, [...fixture.args, "--offline", "--no-session"], {
			env: fixture.env,
			cols: 160,
			rows: 40,
		});
		await ui.wait("Runtime Fixture");
		await ui.type("/settings");
		await ui.keys("enter");
		await ui.wait(/Settings/i);
		await ui.type("Tern Browser");
		await ui.wait(/Tern Browser\s+\d+ match(?:es)?\b/i);
		// Search preserves the previous selection. Tab jumps to the first match on the only matching page.
		await ui.keys("tab");
		const screen = await ui.wait(/If Tern cannot host a new tab/i);
		t.check(
			/Browser Relay\b.{0,24}Browser CDP URL\b.{0,24}cmux\b.{0,48}WebKit\b.{0,24}Chromium/i.test(
				screen.replace(/\s+/g, " "),
			),
			"说明先按配置选择中继、CDP 或 cmux，最后才使用自带浏览器",
			screen,
		);
	}),
];
