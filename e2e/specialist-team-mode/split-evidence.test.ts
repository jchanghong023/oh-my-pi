import * as nodePath from "node:path";
import { terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { call, provider, reply, text, tools } from "../fast-exploration/provider";

export default [
	test("Team 先后收到两项实际查证结果，较早的导入派工不被导出调查阻塞", async (t: Context) => {
		const early = `IMPORT-${crypto.randomUUID()}`;
		const late = `EXPORT-${crypto.randomUUID()}`;
		const holdEarly = Promise.withResolvers<void>();
		const holdLate = Promise.withResolvers<void>();
		t.defer(() => {
			holdEarly.resolve();
			holdLate.resolve();
		});
		await Bun.write(nodePath.join(t.cwd, "import-policy.txt"), early);
		await Bun.write(nodePath.join(t.cwd, "export-policy.txt"), late);
		const incoming = nodePath.join(t.cwd, "import-result.json");
		const outgoing = nodePath.join(t.cwd, "export-result.txt");
		const observed: string[] = [];
		let launched = false;
		let imported = false;
		let exported = false;
		let waiting = false;
		const fixture = await provider(t, async chat => {
			if (tools(chat).includes("vibe_spawn")) {
				const result = chat.messages
					.filter(message => message.role === "tool" || message.role === "user")
					.map(text)
					.join("\n");
				if (!launched) {
					launched = true;
					return reply("", [
						call("import-survey", "vibe_spawn", {
							cli: "scout",
							name: "survey-import",
							prompt: "Research the independently changing import policy.",
						}),
						call("export-survey", "vibe_spawn", {
							cli: "scout",
							name: "survey-export",
							prompt: "Research the independently changing export policy.",
						}),
					]);
				}
				if (!imported && result.includes(early)) {
					imported = true;
					return reply("", [
						call("launch-import", "vibe_spawn", {
							cli: "fast",
							name: "implement-import",
							prompt: `Implement import policy ${early}`,
						}),
					]);
				}
				if (!exported && result.includes(late)) {
					exported = true;
					return reply("", [
						call("launch-export", "vibe_spawn", {
							cli: "good",
							name: "implement-export",
							prompt: `Implement export policy ${late}`,
						}),
					]);
				}
				if (!waiting) {
					waiting = true;
					return reply("", [
						call("await-first-fact", "vibe_wait", { sessions: ["survey-import", "survey-export"], timeout: 8 }),
					]);
				}
				return reply("Coordinator waiting for reports or work completion.");
			}
			const first = chat.messages
				.filter(message => message.role === "user")
				.map(text)
				.join("\n");
			const mode = first.includes("changing import")
				? "survey-import"
				: first.includes("changing export")
					? "survey-export"
					: first.includes("Implement import")
						? "implement-import"
						: "implement-export";
			const prior = chat.messages.findLast(message => message.role === "tool");
			if (prior)
				return reply(
					mode === "survey-import" || mode === "survey-export" ? text(prior) : `${mode} saved its deliverable.`,
				);
			observed.push(mode);
			if (mode === "survey-import") await holdEarly.promise;
			if (mode === "survey-export") await holdLate.promise;
			switch (mode) {
				case "survey-import":
					return reply("", [call("read-import", "read", { path: "import-policy.txt" })]);
				case "survey-export":
					return reply("", [call("read-export", "read", { path: "export-policy.txt" })]);
				case "implement-import":
					return reply("", [
						call("save-import", "write", {
							path: "import-result.json",
							content: JSON.stringify({ policy: early }),
						}),
					]);
				case "implement-export":
					return reply("", [call("save-export", "write", { path: "export-result.txt", content: late })]);
			}
		});
		const ui = await terminal(t, fixture.args, { env: fixture.env, rows: 48 });
		await ui.wait(/⬢ fixture/);
		await ui.type("/team Resolve the independent import/export policy changes and deliver both files");
		await ui.keys("enter");
		await t.wait(
			() => observed.includes("survey-import") && observed.includes("survey-export"),
			"两项独立 scout 均已实际发出模型请求",
		);
		holdEarly.resolve();
		await t.wait(async () => await Bun.file(incoming).exists(), "在导出调查仍未释放时先完成可独立推进的导入派工");
		t.equal(JSON.parse(await Bun.file(incoming).text()), { policy: early });
		t.check(
			!observed.includes("implement-export") && !(await Bun.file(outgoing).exists()),
			"未得到导出事实前不误交付",
			observed,
		);
		holdLate.resolve();
		await t.wait(async () => await Bun.file(outgoing).exists(), "较迟调查回报后执行对应导出改动");
		t.equal(await Bun.file(outgoing).text(), late);
		t.equal(
			observed.filter(name => name.startsWith("implement-")),
			["implement-import", "implement-export"],
		);
	}),
];
