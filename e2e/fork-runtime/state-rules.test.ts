import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { privacyFixture, systemText } from "./privacy-fixture";

export default [
	test("各模式的常驻规则紧随项目上下文文件", async (t: Context) => {
		const fixture = await privacyFixture(t);
		const user = "User instructions canary";
		const project = "Project instructions canary";
		const rule = "Persistent rule canary";
		await Bun.write(path.join(fixture.env().HOME, ".agents", "AGENTS.md"), user);
		await Bun.write(path.join(t.cwd, "AGENTS.md"), project);
		await Bun.write(path.join(t.cwd, ".omp", "RULES.md"), rule);
		const markers = [user, project, rule];
		const pattern = new RegExp(markers.join("|"), "g");
		for (const [args, expected] of [
			[[], markers],
			[["--pi"], markers],
			[["--system-prompt", "Custom base"], markers],
			[["--offline", "--no-context-files"], [rule]],
			[["--no-rules"], [user, project]],
		] satisfies [string[], string[]][]) {
			t.step(args.join(" ") || "普通启动");
			const result = await fixture.prompt("Reply OK.", {
				args: ["--no-session", ...args],
				env: args.includes("--offline") ? { OMP_OFFLINE: "1" } : undefined,
			});
			t.equal(result.code, 0);
			const system = systemText(fixture.chats.at(-1)!);
			const start = system.indexOf("</workstation>");
			const end = system.indexOf("</project-context>", start);
			t.check(start >= 0 && end > start && system.includes("<critical>", end), "项目上下文先于强制指令", system);
			t.equal(system.match(pattern), expected);
			t.equal(system.slice(start, end).match(pattern), expected);
		}
	}),
];
