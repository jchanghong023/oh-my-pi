import { describe, expect, it, spyOn } from "bun:test";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { welcomeTip } from "../../../src/ui/welcome/tips";
import { interactiveFixture } from "../../helpers/ucodingagen25";

describe("welcome shortcuts", () => {
	const fixture = interactiveFixture("omp-welcome-bindings-", { columns: 120, rows: 32 });

	it.each([
		{ action: "app.model.selectTemporary", label: "为当前会话选择临时模型", binding: "f8", expected: "F8" },
		{ action: "app.thinking.cycle", label: "切换思考级别", binding: "f9", expected: "F9" },
		{ action: "app.thinking.toggle", label: "显示或隐藏思考正文", binding: "f10", expected: "F10" },
		{ action: "app.plan.toggle", label: "开关计划模式", binding: [], expected: undefined },
	])(
		"uses the configured binding for $action, or omits the tip when unbound",
		async ({ action, label, binding, expected }) => {
			const tipRoll = Array.from({ length: 100 }, (_, i) => i / 100).find(roll =>
				welcomeTip({ nagRoll: 1, tipRoll: roll, preset: "unicode", tern: false })?.includes(label),
			);
			expect(tipRoll).toBeDefined();
			{
				using _random = spyOn(Math, "random").mockReturnValue(tipRoll!);
				fixture.start();
			}
			await Bun.write(fixture.dir.join("keybindings.yml"), JSON.stringify({ [action]: binding }));
			const original = getKeybindings();
			const create = KeybindingsManager.create.bind(KeybindingsManager);
			using _keymap = spyOn(KeybindingsManager, "create").mockImplementation(() => create(fixture.dir.path()));
			try {
				await fixture.mode.init({ suppressWelcomeIntro: true });
				await fixture.term.waitFor(rows => rows.some(row => row.includes("vtest")));
				if (expected) {
					await fixture.term.waitFor(rows => rows.some(row => row.includes(expected) && row.includes(label)));
				} else {
					await fixture.term.settle();
					expect(fixture.term.text()).not.toContain(label);
					expect(fixture.term.text()).not.toContain("{action:");
				}
			} finally {
				setKeybindings(original);
			}
		},
	);
});
